// The print records (AP-27): one record per print, kept in SQLite so that it survives a restart of the bridge. No
// Hono. docs/ARCHITECTURE.md, "Print records".
//
// A queue job's record follows the job's transitions through the queue's hook `onJobSaved`, inside the queue's own
// transaction: it begins when the start command is sent (with the file's grams per filament and the spools in the
// slots of the job's mapping at that moment), takes the moment the printer shows the print, and ends with the job –
// for every way a job can end, also a cancelled upload, which never reached the printer (`sent_at` stays empty). The
// outcome a person gives with the plate confirmation arrives the same way, later.
//
// What the hook cannot tell comes from the queue's subscription, after each change: how far a running print got
// (the highest progress and layer reported, so that a cancelled print can be booked proportionally), the prints
// started at the printer's screen, which no job knows (`job_id` NULL, no file data), and a job's print that the
// printer shows after the queue gave up on its start (`start_timeout`): its record goes on, with the file's
// filaments and the spools at the start, and ends with the printer's state like a print from the screen. The job
// stays FAILED, as the queue's rules say; the history never writes a job.
//
// Writing a record never stands in the way of the queue: every write runs in a savepoint of its own, and one that
// fails is undone and logged (once for a run of failures), while the queue's change goes through.
//
// When a record ends – with its job, by the printer's state, or unseen – `onRecordEnded` hears of it inside the same
// savepoint, so that what the print took (AP-34) is booked in the transaction of the end, or not at all.

import type { Database } from '../../db/database.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { HistoryPage, PrintRecord, RecordFilament } from '../../shared/history.ts';
import type { PrintAmsMapping } from '../../shared/preflight.ts';
import { PRINT_ERROR_CODES, type PrinterJob, type PrinterReading } from '../../shared/printer.ts';
import { EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID } from '../printer/model.ts';
import { isFinal, type PrinterView } from '../queue/machine.ts';
import type { JobSavedHook, QueueService } from '../queue/service.ts';
import type { JobRecord } from '../queue/store.ts';
import { createSlotAssignmentStore } from '../slots/store.ts';
import { createSpoolCopyStore } from '../spools/copy.ts';
import { createRecordStore, recordOf, type RecordChange, type RecordRow } from './store.ts';

/** The spool of the app in a slot right now, as far as the bridge knows. */
export type SpoolInSlot = (amsId: number, trayId: number) => { id: number; name: string | null } | null;

export type PrintHistoryDeps = {
  db: Database;
  log: Logger;
  now?: () => string;
  /** Default: the slot assignment and the spool copy in the same database. */
  spoolInSlot?: SpoolInSlot;
  /**
   * Told inside the savepoint of a record's end, with the record as it ended (the usage bookings). A record that
   * ends before anything was sent is not told. It must not throw for a failure of its own: one that does undoes the
   * end with it.
   */
  onRecordEnded?: (record: PrintRecord) => void;
  /**
   * Told inside the savepoint of a record's beginning – a job's start command, a print from the printer's screen, a
   * timed-out start that the printer shows after all – with the record's id (the energy of the print, AP-44). It must
   * not throw for a failure of its own: one that does undoes the beginning with it.
   */
  onRecordBegun?: (recordId: number, at: string) => void;
};

export type HistoryWatchOptions = {
  queue: Pick<QueueService, 'subscribe' | 'activeJob' | 'printerView'>;
  /** The printer as it reads now: progress and layer, and the name of a print started at its screen. */
  reading: () => PrinterReading;
  /**
   * Whether prints that no job started get a record. Off for the replay of a recording: its prints are no
   * printer's now.
   */
  foreignPrints: boolean;
};

export type PrintHistory = {
  /** The queue's hook (`QueueDeps.onJobSaved`): inside the queue's transaction. Never throws. */
  jobSaved: JobSavedHook;
  /** Follows running prints and prints from the printer's screen through the queue's subscription; the unsubscribe. */
  watch(options: HistoryWatchOptions): () => void;
  /** The records, newest first; `before`: only those older than this record. */
  page(limit: number, before?: number): HistoryPage;
  /** The record of a queue job, if it has one. */
  byJob(jobId: number): PrintRecord | null;
};

/** The slot a filament of the file is fed from, by the mapping the start sent; `null` when it is not mapped. */
function slotOf(mapping: PrintAmsMapping | null, filamentId: number): RecordFilament['slot'] {
  if (!mapping) return null;
  // Without the AMS the one filament comes from the external holder (`ams_mapping2` names it 255/0).
  if (!mapping.use_ams) return { ams_id: EXTERNAL_AMS_ID, tray_id: EXTERNAL_TRAY_ID };
  const entry = mapping.ams_mapping2[filamentId - 1];
  if (!entry || entry.ams_id === 255 || entry.slot_id === 255) return null;
  return { ams_id: entry.ams_id, tray_id: entry.slot_id };
}

/** The printer names another print than the record: both names known and different. */
const otherPrint = (recorded: string | null, shown: string | null) =>
  recorded !== null && shown !== null && recorded !== shown;

export function createPrintHistory({
  db,
  log,
  now = isoNow,
  spoolInSlot,
  onRecordEnded,
  onRecordBegun,
}: PrintHistoryDeps): PrintHistory {
  const store = createRecordStore(db);
  const slots = createSlotAssignmentStore(db);
  const copy = createSpoolCopyStore(db);
  const spoolAt: SpoolInSlot =
    spoolInSlot ??
    ((amsId, trayId) => {
      const row = slots.get(amsId, trayId);
      return row ? { id: row.spool_id, name: copy.byId(row.spool_id)?.name ?? null } : null;
    });

  /** The kinds of write (`job`, `watch`) whose last attempt failed: the next failure of a run is not logged again. */
  const failing = new Set<string>();
  /** Kinds of writes whose savepoint was left open and rolled back, logged once for a run of them. */
  const leftOpen = new Set<string>();

  /**
   * Runs `work` in a savepoint: a failure undoes its writes only, never reaches the caller, and is logged once for a
   * run of failures of its kind (the watch runs at every printer report).
   */
  function guarded(what: string, fields: Record<string, unknown>, work: () => void): void {
    const failed = (error: unknown) => {
      if (!failing.has(what))
        log.error('A print record could not be written', { what, ...fields, err: error });
      failing.add(what);
    };
    // Outside any transaction (the printer watch, after the queue's change) the savepoint opens one itself: then this
    // is the code that must end it, whatever fails.
    const outermost = !db.inTransaction();
    try {
      db.exec('SAVEPOINT print_record');
    } catch (error) {
      failed(error);
      return;
    }
    try {
      work();
      db.exec('RELEASE print_record');
      failing.delete(what);
      leftOpen.delete(what);
    } catch (error) {
      try {
        db.exec('ROLLBACK TO print_record');
        db.exec('RELEASE print_record');
      } catch {
        // The transaction around it is gone already; nothing more to undo here.
      }
      if (outermost && db.inTransaction()) {
        // Neither the release nor the undo went through, and no transaction of the queue owns this one: left open,
        // it would refuse every later transaction of the bridge. Undo it here, where it was opened.
        try {
          db.exec('ROLLBACK');
        } catch {
          // Only an error of the disk makes a ROLLBACK fail, and then SQLite has undone the transaction itself.
        }
        if (!leftOpen.has(what))
          log.error('A print record left its transaction open; it was rolled back', {
            what,
            ...fields,
            err: error,
          });
        leftOpen.add(what);
      }
      failed(error);
    }
  }

  /** Tells `onRecordEnded` of a record that has just ended, as it is now. */
  function ended(id: number): void {
    if (!onRecordEnded) return;
    const row = store.byId(id);
    if (row) onRecordEnded(recordOf(row));
  }

  /** Ends a record that is still open although another print begins: the bridge did not see how it ended. */
  function endLost(record: RecordRow, at: string): void {
    store.update(record.id, { finished_at: at, result: 'failed', failure_reason: 'printer_lost_print' }, at);
    log.warn('A print record ended unseen', { record: record.id, job: record.job_id });
    ended(record.id);
  }

  function filamentsAtStart(job: JobRecord): RecordFilament[] {
    return job.filaments.map((filament) => {
      const slot = slotOf(job.printMapping, filament.id);
      const spool = slot ? spoolAt(slot.ams_id, slot.tray_id) : null;
      return {
        filament_id: filament.id,
        type: filament.type,
        color_hex: filament.color_hex,
        grams: filament.used_grams,
        meters: filament.used_meters,
        slot,
        spool_id: spool?.id ?? null,
        spool_name: spool?.name ?? null,
      };
    });
  }

  /** The start command of a job goes out: its record begins, with the spools as they are in the slots now. */
  function begin(job: JobRecord, at: string): void {
    if (store.byJob(job.id)) return;
    const open = store.open();
    if (open) endLost(open, at);
    const record = store.insert(
      {
        job_id: job.id,
        request_id: job.requestId,
        file_name: job.filename,
        plate: job.plate,
        print_ref: job.printRef,
        sent_at: at,
        started_at: null,
        finished_at: null,
        result: null,
        failure_reason: null,
        estimated_time_s: job.estimatedTimeSeconds,
        weight_grams: job.weightGrams,
        filaments: filamentsAtStart(job),
      },
      at,
    );
    onRecordBegun?.(record.id, at);
    log.info('Print record begun', { record: record.id, job: job.id });
  }

  function end(job: JobRecord, at: string): void {
    const result =
      job.status === 'COMPLETED' ? 'completed' : job.status === 'CANCELLED' ? 'cancelled' : 'failed';
    const finishedAt = job.finishedAt ?? at;
    const record = store.byJob(job.id);
    if (!record) {
      // It ended before its start command went out (a cancelled upload, a restart during one): nothing was printed.
      const inserted = store.insert(
        {
          job_id: job.id,
          request_id: job.requestId,
          file_name: job.filename,
          plate: job.plate,
          print_ref: null,
          sent_at: null,
          started_at: null,
          finished_at: finishedAt,
          result,
          failure_reason: result === 'failed' ? job.failureReason : null,
          estimated_time_s: job.estimatedTimeSeconds,
          weight_grams: job.weightGrams,
          filaments: filamentsAtStart(job).map((filament) => ({
            ...filament,
            spool_id: null,
            spool_name: null,
          })),
        },
        at,
      );
      log.info('Print record ended', { record: inserted.id, job: job.id, result, reason: job.failureReason });
      return;
    }
    const change: RecordChange = {
      started_at: record.started_at ?? job.startedAt,
      finished_at: finishedAt,
      result,
      failure_reason: result === 'failed' ? job.failureReason : null,
    };
    // The printer may still show the print afterwards: `follow` then carries on in this record.
    if (job.failureReason === 'start_timeout') change.start_timed_out_at = finishedAt;
    if (result === 'completed') {
      change.progress_percent = 100;
      if (record.layer_total !== null) change.layer_current = record.layer_total;
    }
    store.update(record.id, change, at);
    log.info('Print record ended', { record: record.id, job: job.id, result, reason: job.failureReason });
    ended(record.id);
  }

  /**
   * Keeps how far a running print got: the highest progress and layer reported, since a stop may report lower
   * values before the end.
   */
  function progress(record: RecordRow, job: PrinterJob | null, at: string): void {
    if (!job) return;
    const change: RecordChange = {};
    const higher = (value: number | null, kept: number | null) =>
      value !== null && (kept === null || value > kept);
    if (higher(job.progress_percent, record.progress_percent)) change.progress_percent = job.progress_percent;
    if (higher(job.layer_current, record.layer_current)) change.layer_current = job.layer_current;
    if (job.layer_total !== null && job.layer_total !== record.layer_total)
      change.layer_total = job.layer_total;
    if (Object.keys(change).length > 0) store.update(record.id, change, at);
  }

  /**
   * A print the printer's state ends, not the queue – one from the screen, or a job's whose start had timed out –
   * has ended; the printer's state says how.
   */
  function endByPrinter(record: RecordRow, view: PrinterView, reading: PrinterReading, at: string): void {
    if (otherPrint(record.print_ref, view.printRef) || view.gcodeState === 'IDLE') {
      endLost(record, at);
      return;
    }
    const change: RecordChange = { finished_at: at };
    if (view.gcodeState === 'FINISH') {
      Object.assign(change, { result: 'completed', progress_percent: 100 });
      if (record.layer_total !== null) change.layer_current = record.layer_total;
    } else if (reading.print_error === PRINT_ERROR_CODES.STOPPED) {
      change.result = 'cancelled';
    } else {
      Object.assign(change, { result: 'failed', failure_reason: 'print_failed' });
    }
    store.update(record.id, change, at);
    log.info('Print record ended', { record: record.id, job: record.job_id, result: change.result });
    ended(record.id);
  }

  /**
   * The printer shows the print of a job whose start the queue gave up on: its record goes on (the job stays
   * FAILED), so that the print keeps the file's filaments and the spools at the start.
   */
  function reopen(record: RecordRow, reading: PrinterReading, at: string): void {
    const change: RecordChange = {
      finished_at: null,
      result: null,
      failure_reason: null,
      started_at: reading.job?.started_at ?? at,
    };
    store.update(record.id, change, at);
    progress({ ...record, ...change }, reading.job, at);
    onRecordBegun?.(record.id, at);
    log.info('Print record goes on: the printer shows the print whose start timed out', {
      record: record.id,
      job: record.job_id,
    });
  }

  function follow(options: HistoryWatchOptions): void {
    const at = now();
    const active = options.queue.activeJob();
    let open = store.open();
    if (active && (active.status === 'PRINTING' || active.status === 'PAUSED')) {
      if (open?.job_id === active.id) progress(open, options.reading().job, at);
      return;
    }

    const view = options.queue.printerView();
    if (!options.foreignPrints || !view?.connected) return;
    // An open record that no active job follows ends with the printer's state: a print from the screen, or a job's
    // print that began after the queue had given up on its start.
    let followed = open && (open.job_id === null || open.job_id !== active?.id) ? open : null;
    // The queue's own rule: a print with no job on its way to the printer is no job's (docs/QUEUE.md).
    const printing = view.activity === 'printing' || view.activity === 'paused';
    const foreign = printing && (!active || active.status === 'UPLOADING');
    const reading = options.reading();

    if (foreign) {
      if (followed && otherPrint(followed.print_ref, view.printRef)) {
        endLost(followed, at);
        followed = null;
        open = null;
      }
      if (followed) {
        progress(followed, reading.job, at);
        return;
      }
      // A job's record that is still open is the job's to end.
      if (open) return;
      // The bridge's own print after all: the printer names the print of a job whose start timed out.
      const timedOut = view.printRef === null ? null : store.timedOutStart(view.printRef);
      if (timedOut) {
        reopen(timedOut, reading, at);
        return;
      }
      const record = store.insert(
        {
          job_id: null,
          request_id: null,
          file_name: reading.job?.name ?? null,
          plate: reading.job?.plate ?? null,
          print_ref: view.printRef,
          sent_at: null,
          started_at: reading.job?.started_at ?? at,
          finished_at: null,
          result: null,
          failure_reason: null,
          estimated_time_s: null,
          weight_grams: null,
          filaments: [],
        },
        at,
      );
      progress(record, reading.job, at);
      onRecordBegun?.(record.id, at);
      log.info('Print record begun for a print from the printer', { record: record.id });
      return;
    }
    if (followed && view.activity === 'ready') endByPrinter(followed, view, reading, at);
  }

  return {
    jobSaved(before, after) {
      const statusChanged = before.status !== after.status;
      const outcomeGiven = after.outcome !== null && after.outcome !== before.outcome;
      if (!statusChanged && !outcomeGiven) return;
      guarded('job', { job: after.id, from: before.status, to: after.status }, () => {
        const at = now();
        if (before.status === 'UPLOADING' && after.status === 'STARTING') begin(after, at);
        if (statusChanged && (after.status === 'PRINTING' || after.status === 'PAUSED')) {
          const record = store.byJob(after.id);
          if (record && record.started_at === null)
            store.update(record.id, { started_at: after.startedAt ?? at }, at);
        }
        if (!isFinal(before.status) && isFinal(after.status)) end(after, at);
        if (outcomeGiven) {
          const record = store.byJob(after.id);
          if (record) store.update(record.id, { outcome: after.outcome, outcome_at: at }, at);
        }
      });
    },

    watch(options) {
      const listener = () => guarded('watch', {}, () => follow(options));
      const unsubscribe = options.queue.subscribe(listener);
      // What the queue already knows: a print that ran on through a restart of the bridge.
      listener();
      return unsubscribe;
    },

    page(limit, before) {
      const rows = store.page(limit + 1, before);
      const records = rows.slice(0, limit).map(recordOf);
      return { records, next_before: rows.length > limit ? (records.at(-1)?.id ?? null) : null };
    },

    byJob(jobId) {
      const row = store.byJob(jobId);
      return row ? recordOf(row) : null;
    },
  };
}
