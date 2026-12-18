// The notices for push messages (AP-40, contract 1 of the bridge → app channel, `docs/BRIDGE_APP_CHANNEL.md` of the
// main repository, section 4.3): what a person wants to hear about at the printer, written into the outbox with a
// time to live, for the admins' devices. They change no request; the app turns them into pushes. No Hono.
// docs/ARCHITECTURE.md, "Notices".
//
// | Notice           | Fires                                                                          | Lives |
// | ---------------- | ------------------------------------------------------------------------------ | ----- |
// | `print_finished` | once per print: `FINISH` of a print the bridge saw running or paused           | 6 h   |
// | `print_paused`   | once per pause: `PAUSE`, again after a resume; with its cause and code         | 1 h   |
// | `hms_error`      | once per code (`fatal`, `serious`) while active; again after a clear of ≥1 min | 1 h   |
//
// The detectors are pure functions over one look at the printer (its state, how it names the print, its error code
// and HMS list) and what they remember of the looks before. The watch runs them after every change of the queue,
// which hears of every fresh printer report: never while the printer is out of sight or before the first report of
// a new connection that names its state, so a reconnect never "discovers" a pause it reported already. What they
// remember is kept in `notice_memory` (migration 0011), written in the same transaction as the notices it led to,
// so a restart in the middle of a pause or an error does not report it again – and a notice that could not be
// written is tried again at the next look.
//
// - A print is named by the printer's `task_id` (the queue's `printRef`), a print from the printer's screen by its
//   name. A `FINISH` the bridge never saw running is no news (the first look after a start of the bridge, or a print
//   from the screen that came and went while the printer was out of sight) – unless the queue completed the print's
//   job just now, so that every `job_completed` has its notice. One whose print it saw running before a restart or an
//   outage is reported when it sees it, as is a pause that began meanwhile: `occurred_at` is the moment the bridge
//   saw it.
// - The queue's own filament changes during a print are no pause: the printer stays `RUNNING` while the AMS changes
//   (`ams_status`, recordings `print-ams`, `pause-resume-stop`). Only `PAUSE` is.
// - The cause of a pause: a runout by the printer's code (`print_error`, or an HMS runout entry); a code of the AMS or
//   the external spool otherwise is a filament change that waits; any other code an error (the plate warnings among
//   them); without a code a person when the printer confirmed a `pause` command shortly before (the panel, the app
//   or the slicer in the network), a filament change while the AMS is in one, else `unknown`. The app picks the words.
// - An HMS entry of severity `common` or `info` (the open door) is no error and sends nothing.
// - `print_finished` goes for every print, of a job with or without a request or from the printer's screen. For a job
//   with a request the job event `job_completed` of the same job is written before it (inside the queue's
//   transaction): the app tells the request's owner from that and the admins from this, and an admin who owns the
//   request hears it once (the app's rule).
//
// Off without app access and in the replay of a recording (its prints are no printer's now); behind the outbox's gate
// like every entry. Writing a notice never stands in the way of anything: it runs in a savepoint of its own, and one
// that fails is undone and logged once for a run of failures.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../../db/database.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import {
  EVENTS_PATH,
  NOTICE_TTL_MS,
  type EventsBody,
  type Notice,
  type NoticeJob,
  type PauseCause,
} from '../../shared/channel.ts';
import type { HmsCode, PrinterReading, PrinterStateName } from '../../shared/printer.ts';
import type { HmsCatalogue } from '../hms/catalogue.ts';
import type { Outbox } from '../outbox/service.ts';
import type { PrinterStateStore } from '../printer/state.ts';
import type { QueueService } from '../queue/service.ts';
import type { JobRecord } from '../queue/store.ts';

// ---------------------------------------------------------------------------------------------------------
// The detectors (pure)
// ---------------------------------------------------------------------------------------------------------

/** One look at the printer, as the detectors take it. */
export type NoticeLook = {
  /** When the bridge looked, ISO 8601 to the second. */
  at: string;
  state: PrinterStateName;
  /** How the printer names its current or last print (`task_id`); `null` for a print from its screen. */
  printRef: string | null;
  /** The printer's name of the print (`subtask_name`), if it gives one. */
  name: string | null;
  /** `print_error`; `null` or 0 when there is none. */
  printError: number | null;
  hms: readonly HmsCode[];
  /** The AMS is in a filament change (`ams_status`), where the bridge can see it. */
  filamentChanging: boolean;
  /** When the printer last confirmed a `pause` command, from any client in the network; `null` if never. */
  pauseAskedAt: string | null;
  /**
   * When the queue completed the job that printed this print, if it did; the watch looks it up only for a `FINISH`
   * not told yet.
   */
  jobCompletedAt: string | null;
};

/** How far a print was reported: running (nothing to tell), its pause told, its end seen. */
export const PRINT_PHASES = ['active', 'paused', 'ended'] as const;
export type PrintPhase = (typeof PRINT_PHASES)[number];

export type NoticeMemory = {
  /** The print last seen, by its key, and how far it was reported. */
  print: { key: string; phase: PrintPhase } | null;
  /** The HMS errors reported that are active, or gone for less than `HMS_CLEAR_MS`: since when they are gone. */
  hms: Record<string, { gone_since: string | null }>;
};

export const EMPTY_MEMORY: NoticeMemory = { print: null, hms: {} };

/** What a detector found; the watch makes a notice of it. */
export type NoticeDraft =
  | { type: 'print_finished'; at: string }
  | { type: 'print_paused'; at: string; cause: PauseCause; printError: number | null }
  | { type: 'hms_error'; at: string; code: string };

/** An HMS code gone at least this long and back is a new error; a shorter gap is the same one flickering. */
export const HMS_CLEAR_MS = 60_000;
/** A `pause` the printer confirmed at most this long before the pause began counts as its cause. */
export const PAUSE_ASKED_WINDOW_MS = 30_000;
/** A job the queue completed at most this long before the look ended now: the bridge saw its finish happen. */
export const JOB_COMPLETED_WINDOW_MS = 60_000;
/** The severities that are an error worth a push; `common` and `info` (the open door) are not. */
const HMS_ERROR_SEVERITIES: ReadonlySet<string> = new Set(['fatal', 'serious']);

/** The key of a print: the printer's `task_id`, else its name (a print from the screen). */
export function printKey(look: Pick<NoticeLook, 'printRef' | 'name'>): string {
  return look.printRef !== null ? `ref:${look.printRef}` : `name:${look.name ?? ''}`;
}

/** The upper byte of a code's module: the AMS (07, the external spool 07FF too), AMS Lite (12), AMS HT (18), 3H (2A). */
const FILAMENT_MODULES: ReadonlySet<number> = new Set([0x07, 0x12, 0x18, 0x2a]);
const isFilamentModule = (code: number): boolean => FILAMENT_MODULES.has((code >>> 24) & 0xff);

/**
 * A `print_error` whose text says that the filament ran out: `xxxx-8011` and `xxxx-801A` of the filament modules,
 * `0300-8004` and `0300-8015`. From Bambu Lab's HMS lists as ha-bambulab keeps them (2026-11); every code of that
 * shape there says so. Not seen at the printer yet.
 */
export function isRunoutError(code: number): boolean {
  const low = code & 0xffff;
  if (code === 0x0300_8004 || code === 0x0300_8015) return true;
  return isFilamentModule(code) && (low === 0x8011 || low === 0x801a);
}

/** An HMS entry of a runout: `07xx-2s00-0002-0001` (slot s of an AMS, or the external spool), the same for 12 and 18. */
const RUNOUT_HMS = /^(?:07|12|18)[0-9A-F]{2}-2[0-3]00-0002-0001$/;
export const isRunoutHms = (code: string): boolean => RUNOUT_HMS.test(code);

/** The cause of a pause and the printer's code with it (section 4.3). */
export function pauseCause(look: NoticeLook): { cause: PauseCause; printError: number | null } {
  const code = look.printError !== null && look.printError > 0 ? look.printError : null;
  if (code !== null) {
    if (isRunoutError(code)) return { cause: 'filament_runout', printError: code };
    if (isFilamentModule(code)) return { cause: 'filament_change', printError: code };
    return { cause: 'error', printError: code };
  }
  if (look.hms.some((entry) => isRunoutHms(entry.code)))
    return { cause: 'filament_runout', printError: null };
  if (look.pauseAskedAt !== null) {
    const gap = Date.parse(look.at) - Date.parse(look.pauseAskedAt);
    // The look is cut to the second, the reply is not: a reply up to a second "after" it is the same moment.
    if (gap >= -1000 && gap <= PAUSE_ASKED_WINDOW_MS) return { cause: 'user', printError: null };
  }
  if (look.filamentChanging) return { cause: 'filament_change', printError: null };
  return { cause: 'unknown', printError: null };
}

/** The print detector: a finished print once, a pause once per pause. */
export function detectPrint(
  memory: NoticeMemory['print'],
  look: NoticeLook,
): { print: NoticeMemory['print']; drafts: NoticeDraft[] } {
  const key = printKey(look);
  const same = memory !== null && memory.key === key;
  switch (look.state) {
    case 'preparing':
    case 'printing':
      // Running: a new print, or the same one going on – after a resume the next pause is a new one.
      return { print: same && memory.phase === 'active' ? memory : { key, phase: 'active' }, drafts: [] };
    case 'paused':
      if (same && memory.phase === 'paused') return { print: memory, drafts: [] };
      return {
        print: { key, phase: 'paused' },
        drafts: [{ type: 'print_paused', at: look.at, ...pauseCause(look) }],
      };
    case 'finished': {
      const ended = same && memory.phase === 'ended';
      // Seen running, or – a print that ran while the printer was out of sight – its job completed just now: then
      // the job event `job_completed` has just been written, and its notice belongs with it.
      const completed =
        look.jobCompletedAt !== null &&
        Math.abs(Date.parse(look.at) - Date.parse(look.jobCompletedAt)) <= JOB_COMPLETED_WINDOW_MS;
      const told = !ended && (same || completed);
      return {
        print: ended ? memory : { key, phase: 'ended' },
        drafts: told ? [{ type: 'print_finished', at: look.at }] : [],
      };
    }
    case 'failed':
    case 'idle':
      // Failed or cancelled (a notice of its own comes later, contract 4.3), or nothing on the printer.
      return { print: same && memory.phase === 'ended' ? memory : { key, phase: 'ended' }, drafts: [] };
    case 'unknown':
      return { print: memory, drafts: [] };
  }
}

/** The HMS detector: an error once per code while it is active, again when it returns after a clear. */
export function detectHms(
  memory: NoticeMemory['hms'],
  look: NoticeLook,
): { hms: NoticeMemory['hms']; drafts: NoticeDraft[] } {
  const at = Date.parse(look.at);
  const active = [
    ...new Set(
      look.hms
        .filter((entry) => entry.severity !== null && HMS_ERROR_SEVERITIES.has(entry.severity))
        .map((entry) => entry.code),
    ),
  ];
  const drafts: NoticeDraft[] = [];
  const next: NoticeMemory['hms'] = {};
  for (const code of active) {
    const known = Object.hasOwn(memory, code) ? memory[code] : undefined;
    const back = known?.gone_since != null && at - Date.parse(known.gone_since) >= HMS_CLEAR_MS;
    if (!known || back) drafts.push({ type: 'hms_error', at: look.at, code });
    next[code] = { gone_since: null };
  }
  for (const [code, known] of Object.entries(memory)) {
    if (active.includes(code)) continue;
    const since = known.gone_since ?? look.at;
    // Gone long enough: cleared, and forgotten.
    if (at - Date.parse(since) >= HMS_CLEAR_MS) continue;
    next[code] = { gone_since: since };
  }
  return { hms: sortedKeys(next), drafts };
}

function sortedKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Both detectors over one look. */
export function detectNotices(
  memory: NoticeMemory,
  look: NoticeLook,
): { memory: NoticeMemory; drafts: NoticeDraft[] } {
  const print = detectPrint(memory.print, look);
  const hms = detectHms(memory.hms, look);
  return { memory: { print: print.print, hms: hms.hms }, drafts: [...print.drafts, ...hms.drafts] };
}

// ---------------------------------------------------------------------------------------------------------
// The watch
// ---------------------------------------------------------------------------------------------------------

/** What only the printer's state store tells, where there is one (not in the simulation). */
export type NoticeHints = {
  filamentChanging(): boolean;
  pauseAskedAt(): string | null;
};

export type NoticeWatchDeps = {
  db: Database;
  log: Logger;
  outbox: Pick<Outbox, 'enqueue'>;
  queue: Pick<QueueService, 'subscribe' | 'printerView' | 'activeJob' | 'jobs'>;
  /** The printer as it reads now. */
  reading: () => PrinterReading;
  /** The texts of the HMS codes in both languages. */
  hms: Pick<HmsCatalogue, 'hms'>;
  hints?: NoticeHints;
  now?: () => string;
};

export type NoticeWatch = {
  /** Loads what was remembered and looks after every change of the queue; looks once at once. */
  start(): void;
  stop(): void;
};

const MemorySchema = {
  print: z.object({ key: z.string(), phase: z.enum(PRINT_PHASES) }).nullable(),
  hms: z.record(z.string(), z.object({ gone_since: z.string().nullable() })),
};

/** The longest file name and print name the app takes (contract, section 4). */
const MAX_NAME = 255;
/** The longest HMS text the app takes. */
const MAX_MESSAGE = 500;

const clip = (text: string, max: number): string => Array.from(text).slice(0, max).join('');

/** The job of a notice: the queue job that printed it, with or without a request. */
function noticeJob(job: JobRecord): NoticeJob {
  return {
    id: job.id,
    request_id: job.requestId,
    filename: clip(job.filename, MAX_NAME) || `job-${job.id}`,
    plate: job.plate,
  };
}

/** The states in which the printer works on a print: an HMS error then is about it. */
const WORKING: ReadonlySet<PrinterStateName> = new Set(['preparing', 'printing', 'paused']);

export function createNoticeWatch({
  db,
  log,
  outbox,
  queue,
  reading,
  hms,
  hints,
  now = isoNow,
}: NoticeWatchDeps): NoticeWatch {
  let memory: NoticeMemory = EMPTY_MEMORY;
  let unsubscribe: (() => void) | null = null;
  /** The last write failed: the next failure of the run is not logged again. */
  let failing = false;

  function load(): NoticeMemory {
    const rows = db.all<{ detector: string; memory_json: string }>(
      'SELECT detector, memory_json FROM notice_memory',
    );
    const loaded: NoticeMemory = { ...EMPTY_MEMORY };
    for (const row of rows) {
      try {
        const value: unknown = JSON.parse(row.memory_json);
        if (row.detector === 'print') loaded.print = MemorySchema.print.parse(value);
        if (row.detector === 'hms') loaded.hms = MemorySchema.hms.parse(value);
      } catch {
        log.warn('What the notices remembered could not be read; it starts empty', {
          detector: row.detector,
        });
      }
    }
    return loaded;
  }

  /** The printer now, or `null` while it is out of sight or its state is not known (yet). */
  function lookNow(): NoticeLook | null {
    const view = queue.printerView();
    if (!view?.connected) return null;
    const printer = reading();
    if (!printer.connection.reachable || printer.state === 'unknown') return null;
    return {
      at: now(),
      state: printer.state,
      printRef: view.printRef,
      name: printer.job?.name ?? null,
      printError: printer.print_error ?? null,
      hms: printer.hms ?? [],
      filamentChanging: hints?.filamentChanging() ?? false,
      pauseAskedAt: hints?.pauseAskedAt() ?? null,
      jobCompletedAt: null,
    };
  }

  /** The queue job that printed the print the printer names, if a job did. */
  function jobOf(printRef: string | null): JobRecord | null {
    if (printRef === null) return null;
    const active = queue.activeJob();
    if (active?.printRef === printRef) return active;
    let found: JobRecord | null = null;
    for (const job of queue.jobs())
      if (job.printRef === printRef && (!found || job.id > found.id)) found = job;
    return found;
  }

  function messageOf(code: string): { en: string; de: string } | null {
    const en = hms.hms(code, 'en');
    const de = hms.hms(code, 'de') ?? en;
    return en && de ? { en: clip(en, MAX_MESSAGE), de: clip(de, MAX_MESSAGE) } : null;
  }

  function noticeOf(draft: NoticeDraft, id: string, look: NoticeLook): Notice {
    const printJob = jobOf(look.printRef);
    const job = printJob ? noticeJob(printJob) : null;
    const base = {
      id,
      occurred_at: draft.at,
      expires_at: isoNow(new Date(Date.parse(draft.at) + NOTICE_TTL_MS[draft.type])),
    };
    switch (draft.type) {
      case 'print_finished': {
        const name = look.name === null ? '' : clip(look.name, MAX_NAME);
        return { ...base, job, type: 'print_finished', data: { name: job || name === '' ? null : name } };
      }
      case 'print_paused':
        return {
          ...base,
          job,
          type: 'print_paused',
          data: { cause: draft.cause, print_error: draft.printError },
        };
      case 'hms_error':
        return {
          ...base,
          job: WORKING.has(look.state) ? job : null,
          type: 'hms_error',
          data: { code: draft.code, message: messageOf(draft.code) },
        };
    }
  }

  /** Keeps the memory and writes the notices, in one savepoint; `false` when it failed and was undone. */
  function write(next: NoticeMemory, drafts: NoticeDraft[], look: NoticeLook): boolean {
    db.exec('SAVEPOINT notice');
    try {
      for (const detector of ['print', 'hms'] as const) {
        const json = JSON.stringify(next[detector]);
        if (json === JSON.stringify(memory[detector])) continue;
        db.run(
          `INSERT INTO notice_memory (detector, memory_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (detector) DO UPDATE SET memory_json = excluded.memory_json, updated_at = excluded.updated_at`,
          detector,
          json,
          look.at,
        );
      }
      const written: { type: string; job: number | null }[] = [];
      for (const draft of drafts) {
        const id = randomUUID();
        const notice = noticeOf(draft, id, look);
        const ttlMs = Date.parse(notice.expires_at) - Date.parse(now());
        if (ttlMs <= 0) continue;
        const body: EventsBody = { events: [notice] };
        outbox.enqueue({ kind: notice.type, path: EVENTS_PATH, payload: body, ttlMs, id });
        written.push({ type: notice.type, job: notice.job?.id ?? null });
      }
      db.exec('RELEASE notice');
      failing = false;
      for (const entry of written) log.info('A notice for the app was written', entry);
      return true;
    } catch (error) {
      try {
        db.exec('ROLLBACK TO notice');
        db.exec('RELEASE notice');
      } catch {
        // Nothing more to undo.
      }
      if (!failing) log.error('A notice for the app could not be written', { err: error });
      failing = true;
      return false;
    }
  }

  function look(): void {
    const seen = lookNow();
    if (!seen) return;
    // Only a FINISH not told yet asks the queue for the print's job (not every report of a finished printer).
    const told = memory.print?.key === printKey(seen) && memory.print.phase === 'ended';
    if (seen.state === 'finished' && !told) {
      const job = jobOf(seen.printRef);
      seen.jobCompletedAt = job?.status === 'COMPLETED' ? job.finishedAt : null;
    }
    const { memory: next, drafts } = detectNotices(memory, seen);
    if (drafts.length === 0 && JSON.stringify(next) === JSON.stringify(memory)) return;
    if (write(next, drafts, seen)) memory = next;
  }

  /** A listener of the queue never throws: a failing look is logged with the write's failures. */
  function guardedLook(): void {
    try {
      look();
    } catch (error) {
      if (!failing) log.error('A notice for the app could not be written', { err: error });
      failing = true;
    }
  }

  return {
    start() {
      if (unsubscribe) return;
      memory = load();
      unsubscribe = queue.subscribe(guardedLook);
      guardedLook();
    },
    stop() {
      unsubscribe?.();
      unsubscribe = null;
    },
  };
}

/**
 * The hints from the printer's state store: whether the AMS is in a filament change, and when the printer last
 * confirmed a `pause` command. Subscribe before the queue hears of the report that shows the pause: the store tells
 * its listeners before the wiring tells the queue. Returns the unsubscribe with them.
 */
export function noticeHintsFrom(
  store: Pick<PrinterStateStore, 'state' | 'subscribe'>,
): NoticeHints & { stop(): void } {
  let pauseAskedAt: string | null = null;
  const stop = store.subscribe((update) => {
    if (update.reply?.command === 'pause' && update.reply.ok) pauseAskedAt = update.event.at;
  });
  return {
    filamentChanging: () => store.state().status?.filament_changing ?? false,
    pauseAskedAt: () => pauseAskedAt,
    stop,
  };
}
