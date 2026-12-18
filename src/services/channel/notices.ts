// The notices for push messages (AP-40, contract 1 of the bridge → app channel, `docs/BRIDGE_APP_CHANNEL.md` of the
// main repository, section 4.3): what a person wants to hear about at the printer, written into the outbox with a
// time to live, for the admins' devices. They change no request; the app turns them into pushes. No Hono.
// docs/ARCHITECTURE.md, "Notices".
//
// | Notice           | Fires                                                                                 | Lives |
// | ---------------- | ------------------------------------------------------------------------------------- | ----- |
// | `print_finished` | once per print: `FINISH` of a print the bridge saw running or paused                  | 6 h   |
// | `print_failed`   | once per print: `FAILED` of a print the bridge saw running or paused, not a stop      | 6 h   |
// | `print_paused`   | once per pause the printer made (never one a person made); again after a resume       | 1 h   |
// | `hms_error`      | once per code (`fatal`, `serious`) while the printer works on a print; again after    | 1 h   |
// |                  | a clear of ≥1 min; never for the code that explains the pause just told               |       |
//
// The detectors are pure functions over one look at the printer (its state, how it names the print, its error code
// and HMS list) and what they remember of the looks before. The watch runs them after every change of the queue,
// which hears of every fresh printer report, and once more when a wait ends: never while the printer is out of sight
// or before the first report of a new connection that names its state, so a reconnect never "discovers" a pause it
// reported already. What they remember is kept in `notice_memory` (migration 0012), written in the same transaction
// as the notices it led to, so a restart in the middle of a pause or an error does not report it again – and a
// notice that could not be written is tried again at the next look. Waits count on the monotonic clock; after a
// restart a wait or a gap goes on from the wall-clock time it began.
//
// - A print is named by the printer's `task_id` (the queue's `printRef`), a print from the printer's screen by its
//   name. A `FINISH` the bridge never saw running is no news (the first look after a start of the bridge, or a print
//   from the screen that came and went while the printer was out of sight) – unless the queue completed the print's
//   job just now, so that every `job_completed` has its notice. One whose print it saw running before a restart or an
//   outage is reported when it sees it, as is a pause that began meanwhile: `occurred_at` is the moment the bridge
//   first saw it.
// - The queue's own filament changes during a print are no pause: the printer stays `RUNNING` while the AMS changes
//   (`ams_status`, recordings `print-ams`, `pause-resume-stop`). Only `PAUSE` is.
// - A pause waits for its code: the printer names it a few seconds after the state (the recordings: `print_error`
//   2 s after its HMS entry, the stop's `0300-400C` 6 and 16 s after `FAILED`). It goes the moment `print_error`
//   names one, or `PAUSE_CODE_WAIT_MS` after the pause began with what is known then; a pause a person made (the
//   printer confirmed a `pause` command shortly before) sends nothing, and one that ends before its wait does
//   neither.
// - The cause of a pause, and of a failure: a runout by the printer's code (`print_error`, or an HMS runout entry); a
//   prompt of the AMS or the external spool to load or unload (`xxxx-C0xx`) a filament change; any other code an
//   error (a jam, the plate warnings); without a code an active HMS error, else a filament change while the AMS is in
//   one, else `unknown`. The app picks the words; the notice carries the catalogue's text of the code.
// - A failure waits as well, for the signs of a stop: the stop's code `0300-400C`, a `stop` the printer confirmed
//   shortly before (the panel, the app or the slicer in the network), or the queue's cancel of the job – then it
//   sends nothing (a person did it). Another code sends it at once, none `FAIL_CODE_WAIT_MS` after the failure.
// - A print of a queue job is told only once the queue has ended the job, so that the job events go first (or
//   `JOB_END_WAIT_MS` after the end, for a queue that cannot end it).
// - An HMS entry of severity `common` or `info` (the open door) is no error and sends nothing; neither does an error
//   while the printer does not work on a print (`idle`, `finished`, `failed`: a person at the printer, loading a
//   spool by hand, sees it on the panel), nor the HMS entries that explain the pause told (its runout entry, the
//   entries of the module its `print_error` names, or the errors that paused it without a code) while that pause
//   lasts. An error seen while nothing printed is not news when a print starts with it still there.
// - `print_finished` goes for every print, of a job with or without a request or from the printer's screen. For a job
//   with a request the job event `job_completed` of the same job is written before it: the app tells the request's
//   owner from that and the admins from this, and an admin who owns the request hears it once (the app's rule).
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
  type FailureCause,
  type Notice,
  type NoticeJob,
  type PauseCause,
} from '../../shared/channel.ts';
import type { HmsCode, PrinterReading, PrinterStateName } from '../../shared/printer.ts';
import type { HmsCatalogue } from '../hms/catalogue.ts';
import type { Outbox } from '../outbox/service.ts';
import type { PrinterStateStore } from '../printer/state.ts';
import { isFinal, type JobStatus } from '../queue/machine.ts';
import type { QueueService } from '../queue/service.ts';
import type { JobRecord } from '../queue/store.ts';

// ---------------------------------------------------------------------------------------------------------
// The detectors (pure)
// ---------------------------------------------------------------------------------------------------------

/** One look at the printer, as the detectors take it. */
export type NoticeLook = {
  /** When the bridge looked, ISO 8601 to the second. */
  at: string;
  /** The same moment on the monotonic clock, in milliseconds: what the waits count on. */
  mono: number;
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
  /** When the printer last confirmed a `stop` command, from any client in the network; `null` if never. */
  stopAskedAt: string | null;
  /**
   * The queue job that printed this print, if one did: the watch looks it up only while a finish or a failure is not
   * told yet.
   */
  job: { status: JobStatus; finishedAt: string | null } | null;
};

/**
 * How far a print was reported: running (nothing to tell), a pause waiting for its code, its pause told (or a
 * person's), a finish or failure waiting for the queue or for the signs of a stop, its end told or seen.
 */
export const PRINT_PHASES = ['active', 'pausing', 'paused', 'finishing', 'failing', 'ended'] as const;
export type PrintPhase = (typeof PRINT_PHASES)[number];

export type PrintMemory = {
  key: string;
  /** The printer's name of the print, for a notice without a job. */
  name: string | null;
  phase: PrintPhase;
  /** A phase that waits (`pausing`, `finishing`, `failing`): since when, on both clocks. */
  since?: string;
  since_mono?: number;
  /** `paused`: the HMS codes that explain the pause told; none of them is an `hms_error` while it lasts. */
  explained?: string[];
  /**
   * The printer's `print_error` at the last look while the print ran or paused (absent: none). At `FAILED` the code
   * of before stays a while (6 and 16 s in the recordings): only another one is a sign of the failure's cause.
   */
  code?: number;
};

export type NoticeMemory = {
  /** The print last seen, by its key, and how far it was reported. */
  print: PrintMemory | null;
  /**
   * The HMS errors reported (or seen while nothing printed) that are active, or gone for less than `HMS_CLEAR_MS`:
   * since when they are gone, on both clocks.
   */
  hms: Record<string, { gone_since: string | null; gone_mono: number | null }>;
};

export const EMPTY_MEMORY: NoticeMemory = { print: null, hms: {} };

/** Which print a notice is about: the key's `task_id` or name, and the printer's name of it. */
type DraftPrint = { printRef: string | null; name: string | null };

/** What a detector found; the watch makes a notice of it. */
export type NoticeDraft =
  | ({ type: 'print_finished'; at: string } & DraftPrint)
  | ({
      type: 'print_failed';
      at: string;
      reason: FailureCause;
      printError: number | null;
      explained: string[];
    } & DraftPrint)
  | ({
      type: 'print_paused';
      at: string;
      cause: PauseCause;
      printError: number | null;
      explained: string[];
    } & DraftPrint)
  | { type: 'hms_error'; at: string; code: string; printRef: string | null };

/** An HMS code gone at least this long and back is a new error; a shorter gap is the same one flickering. */
export const HMS_CLEAR_MS = 60_000;
/** A `pause` or `stop` the printer confirmed at most this long before the pause or failure began was a person's. */
export const ASKED_WINDOW_MS = 30_000;
/** A job the queue completed at most this long before the look ended now: the bridge saw its finish happen. */
export const JOB_COMPLETED_WINDOW_MS = 60_000;
/** A pause without a code goes this long after it began, with the cause known then. */
export const PAUSE_CODE_WAIT_MS = 20_000;
/** A failure without a code goes this long after it began, unless a sign of a stop came (the stop's code: 16 s). */
export const FAIL_CODE_WAIT_MS = 30_000;
/** The finish or failure of a job's print goes this long after it was seen even when the queue has not ended it. */
export const JOB_END_WAIT_MS = 60_000;
/** The printer's code of a stop: "the task was cancelled" (recordings `pause-resume-stop`, `plate-check`). */
export const STOP_CODE = 0x0300_400c;
/** The severities that are an error worth a push; `common` and `info` (the open door) are not. */
const HMS_ERROR_SEVERITIES: ReadonlySet<string> = new Set(['fatal', 'serious']);
/** The states in which the printer works on a print: an HMS error then is about it. */
const WORKING: ReadonlySet<PrinterStateName> = new Set(['preparing', 'printing', 'paused']);

/** The key of a print: the printer's `task_id`, else its name (a print from the screen). */
export function printKey(look: Pick<NoticeLook, 'printRef' | 'name'>): string {
  return look.printRef !== null ? `ref:${look.printRef}` : `name:${look.name ?? ''}`;
}

const printOf = (memory: PrintMemory): DraftPrint => ({
  printRef: memory.key.startsWith('ref:') ? memory.key.slice(4) : null,
  name: memory.name,
});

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

/**
 * A `print_error` of a filament module that asks a person to load or unload (`xxxx-C0xx`: the external spool's
 * `07FF-C006` while a spool was fed by hand, recording `print-external`): a filament change that waits. Every other
 * code of those modules is a fault – a cut that failed, a jam, a clog – and so an error.
 */
export const isFilamentPrompt = (code: number): boolean =>
  isFilamentModule(code) && (code & 0xff00) === 0xc000;

/** An HMS entry of a runout: `07xx-2s00-0002-0001` (slot s of an AMS, or the external spool), the same for 12 and 18. */
const RUNOUT_HMS = /^(?:07|12|18)[0-9A-F]{2}-2[0-3]00-0002-0001$/;
export const isRunoutHms = (code: string): boolean => RUNOUT_HMS.test(code);

/** The HMS errors of a look (`fatal`, `serious`), each code once. */
const hmsErrors = (look: Pick<NoticeLook, 'hms'>): string[] => [
  ...new Set(
    look.hms
      .filter((entry) => entry.severity !== null && HMS_ERROR_SEVERITIES.has(entry.severity))
      .map((entry) => entry.code),
  ),
];

const codeOf = (look: Pick<NoticeLook, 'printError'>): number | null =>
  look.printError !== null && look.printError > 0 ? look.printError : null;

/** Whether the printer confirmed a command at most `ASKED_WINDOW_MS` before `since` (or up to a second after it). */
function askedNear(askedAt: string | null, since: string): boolean {
  if (askedAt === null) return false;
  const gap = Date.parse(since) - Date.parse(askedAt);
  // The look is cut to the second, the reply is not: a reply up to a second "after" it is the same moment.
  return gap >= -1000 && gap <= ASKED_WINDOW_MS;
}

/** The cause a code gives. */
function causeOfCode(code: number): 'filament_runout' | 'filament_change' | 'error' {
  if (isRunoutError(code)) return 'filament_runout';
  return isFilamentPrompt(code) ? 'filament_change' : 'error';
}

/**
 * The HMS errors that explain a pause or failure: its runout entry, the entries of the module its `print_error`
 * names (the first four digits), or – without a code – the errors that stopped it.
 */
function explainedBy(look: NoticeLook, cause: PauseCause | FailureCause, code: number | null): string[] {
  const errors = hmsErrors(look);
  if (cause === 'user' || cause === 'unknown') return [];
  if (code === null) return cause === 'filament_runout' ? errors.filter(isRunoutHms) : errors;
  const module = ((code >>> 16) & 0xffff).toString(16).toUpperCase().padStart(4, '0');
  return errors.filter(
    (entry) => entry.startsWith(`${module}-`) || (cause === 'filament_runout' && isRunoutHms(entry)),
  );
}

/** The cause of a pause that began at `since`, and the printer's code with it (section 4.3). */
export function pauseCause(
  look: NoticeLook,
  since: string = look.at,
): { cause: PauseCause; printError: number | null } {
  const code = codeOf(look);
  if (code !== null) return { cause: causeOfCode(code), printError: code };
  if (look.hms.some((entry) => isRunoutHms(entry.code)))
    return { cause: 'filament_runout', printError: null };
  if (askedNear(look.pauseAskedAt, since)) return { cause: 'user', printError: null };
  if (hmsErrors(look).length > 0) return { cause: 'error', printError: null };
  if (look.filamentChanging) return { cause: 'filament_change', printError: null };
  return { cause: 'unknown', printError: null };
}

/** The cause of a failure, as far as the printer named one. */
export function failureCause(look: NoticeLook): { reason: FailureCause; printError: number | null } {
  const code = codeOf(look);
  if (code !== null) return { reason: isRunoutError(code) ? 'filament_runout' : 'error', printError: code };
  if (look.hms.some((entry) => isRunoutHms(entry.code)))
    return { reason: 'filament_runout', printError: null };
  if (hmsErrors(look).length > 0) return { reason: 'error', printError: null };
  return { reason: 'unknown', printError: null };
}

type Found = { print: PrintMemory | null; drafts: NoticeDraft[] };

const waiting = (
  memory: PrintMemory,
  phase: 'pausing' | 'finishing' | 'failing',
  look: NoticeLook,
): PrintMemory => ({
  key: memory.key,
  name: memory.name,
  phase,
  since: look.at,
  since_mono: look.mono,
  ...(memory.code !== undefined ? { code: memory.code } : {}),
});
const settled = (
  memory: PrintMemory,
  phase: 'active' | 'paused' | 'ended',
  explained?: string[],
): PrintMemory => ({
  key: memory.key,
  name: memory.name,
  phase,
  ...(explained && explained.length > 0 ? { explained } : {}),
  ...(memory.code !== undefined ? { code: memory.code } : {}),
});
/** The memory with the code of a look while the print runs or pauses. */
function withCode(memory: PrintMemory | null, look: NoticeLook): PrintMemory | null {
  if (!memory) return memory;
  const code = codeOf(look) ?? undefined;
  if (memory.code === code) return memory;
  const { code: _old, ...rest } = memory;
  return code === undefined ? rest : { ...rest, code };
}
const waited = (memory: PrintMemory, look: NoticeLook): number =>
  look.mono - (memory.since_mono ?? look.mono);
const sinceOf = (memory: PrintMemory, look: NoticeLook): string => memory.since ?? look.at;
/** The queue has not ended the print's job yet, and the bound has not passed. */
const jobPending = (memory: PrintMemory, look: NoticeLook): boolean =>
  look.job !== null && !isFinal(look.job.status) && waited(memory, look) < JOB_END_WAIT_MS;

/** A pause waiting for its code: told, a person's, or still waiting (`null`). */
function settlePause(memory: PrintMemory, look: NoticeLook, force: boolean): Found | null {
  const since = sinceOf(memory, look);
  if (
    codeOf(look) === null &&
    !force &&
    !askedNear(look.pauseAskedAt, since) &&
    waited(memory, look) < PAUSE_CODE_WAIT_MS
  )
    return null;
  const { cause, printError } = pauseCause(look, since);
  // A person paused it: nothing to tell (the bridge's rule, contract additions).
  if (cause === 'user') return { print: settled(memory, 'paused'), drafts: [] };
  const explained = explainedBy(look, cause, printError);
  return {
    print: settled(memory, 'paused', explained),
    drafts: [{ type: 'print_paused', at: since, cause, printError, explained, ...printOf(memory) }],
  };
}

/** A finish waiting for the queue to end its job. */
function settleFinish(memory: PrintMemory, look: NoticeLook, force: boolean): Found | null {
  if (!force && jobPending(memory, look)) return null;
  return {
    print: settled(memory, 'ended'),
    drafts: [{ type: 'print_finished', at: sinceOf(memory, look), ...printOf(memory) }],
  };
}

/**
 * A failure waiting for the signs of a stop (and for the queue to end its job). `force`: the print moved on, and the
 * look is about another one – only the printer's confirmed `stop` still counts.
 */
function settleFailure(memory: PrintMemory, look: NoticeLook, force: boolean): Found | null {
  const since = sinceOf(memory, look);
  const code = force ? null : codeOf(look);
  // The code of before the failure (the told pause's, or the last look's) still stands at FAILED for a while: no sign.
  const fresh = code !== null && code !== memory.code ? code : null;
  const stopped =
    fresh === STOP_CODE || askedNear(look.stopAskedAt, since) || (!force && look.job?.status === 'CANCELLED');
  // A person stopped it: nothing to tell.
  if (stopped) return { print: settled(memory, 'ended'), drafts: [] };
  if (!force && (jobPending(memory, look) || (fresh === null && waited(memory, look) < FAIL_CODE_WAIT_MS)))
    return null;
  const { reason, printError } = force
    ? { reason: 'unknown' as const, printError: null }
    : failureCause(look);
  const explained = force ? [] : explainedBy(look, reason, printError);
  return {
    print: settled(memory, 'ended'),
    drafts: [{ type: 'print_failed', at: since, reason, printError, explained, ...printOf(memory) }],
  };
}

const SETTLE = { pausing: settlePause, finishing: settleFinish, failing: settleFailure } as const;
const WAITS_IN: Record<'pausing' | 'finishing' | 'failing', PrinterStateName> = {
  pausing: 'paused',
  finishing: 'finished',
  failing: 'failed',
};
const isWaiting = (phase: PrintPhase): phase is 'pausing' | 'finishing' | 'failing' =>
  phase === 'pausing' || phase === 'finishing' || phase === 'failing';

/**
 * When the next look is due for the phase that waits, on the monotonic clock: the end of the next wait after `mono`;
 * `null` when nothing waits (or every wait has ended, so that the next look settles it).
 */
export function waitEnds(memory: NoticeMemory, mono: number): number | null {
  const print = memory.print;
  if (!print || !isWaiting(print.phase) || print.since_mono === undefined) return null;
  const waits =
    print.phase === 'pausing'
      ? [PAUSE_CODE_WAIT_MS]
      : print.phase === 'failing'
        ? [FAIL_CODE_WAIT_MS, JOB_END_WAIT_MS]
        : [JOB_END_WAIT_MS];
  const ends = waits.map((wait) => (print.since_mono ?? mono) + wait).filter((end) => end > mono);
  return ends.length > 0 ? Math.min(...ends) : null;
}

/** The print detector: a finished or failed print once, a pause once per pause, each once its cause is known. */
export function detectPrint(memory: NoticeMemory['print'], look: NoticeLook): Found {
  const key = printKey(look);
  const drafts: NoticeDraft[] = [];
  let current = memory;
  if (current && isWaiting(current.phase)) {
    const same = current.key === key && look.state === WAITS_IN[current.phase];
    if (same) {
      const found = SETTLE[current.phase](current, look, false) ?? { print: current, drafts: [] };
      // A pause keeps the code it shows; a finish or failure the one of before it.
      return current.phase === 'pausing' ? { ...found, print: withCode(found.print, look) } : found;
    }
    // The print moved on before the wait ended: a pause without its code is dropped (it ended or the print did), a
    // finish goes as it is, a failure as one of unknown cause.
    if (current.phase === 'pausing') current = settled(current, 'paused');
    else {
      const found = SETTLE[current.phase](current, look, true);
      current = found?.print ?? null;
      drafts.push(...(found?.drafts ?? []));
    }
  }
  const same = current !== null && current.key === key;
  const fresh: PrintMemory = { key, name: look.name, phase: 'active' };
  const result = (print: PrintMemory | null, more: NoticeDraft[] = []): Found => ({
    print,
    drafts: [...drafts, ...more],
  });
  switch (look.state) {
    case 'preparing':
    case 'printing':
      // Running: a new print, or the same one going on – after a resume the next pause is a new one.
      return result(
        withCode(
          same && current?.phase === 'active'
            ? current
            : same && current
              ? settled(current, 'active')
              : fresh,
          look,
        ),
      );
    case 'paused': {
      if (same && current?.phase === 'paused') return result(withCode(current, look));
      const pausing = waiting(same && current ? current : fresh, 'pausing', look);
      const found = settlePause(pausing, look, false);
      return result(withCode(found?.print ?? pausing, look), found?.drafts);
    }
    case 'finished': {
      if (same && current?.phase === 'ended') return result(current);
      if (same && current) {
        const finishing = waiting(current, 'finishing', look);
        const found = settleFinish(finishing, look, false);
        return result(found?.print ?? finishing, found?.drafts);
      }
      // Not seen running – a print that ran while the printer was out of sight – but its job completed just now:
      // then the job event `job_completed` has just been written, and its notice belongs with it.
      const completedAt = look.job?.status === 'COMPLETED' ? look.job.finishedAt : null;
      const completed =
        completedAt !== null &&
        Math.abs(Date.parse(look.at) - Date.parse(completedAt)) <= JOB_COMPLETED_WINDOW_MS;
      const ended = settled(fresh, 'ended');
      return result(ended, completed ? [{ type: 'print_finished', at: look.at, ...printOf(ended) }] : []);
    }
    case 'failed': {
      if (same && current?.phase === 'ended') return result(current);
      if (same && current) {
        const failing = waiting(current, 'failing', look);
        const found = settleFailure(failing, look, false);
        return result(found?.print ?? failing, found?.drafts);
      }
      // A failure or stop the bridge never saw running: no news.
      return result(settled(fresh, 'ended'));
    }
    case 'idle':
      return result(same && current?.phase === 'ended' ? current : settled(fresh, 'ended'));
    case 'unknown':
      return result(current);
  }
}

/**
 * The HMS detector: an error once per code while the printer works on a print, again when it returns after a clear.
 * `quiet.hold`: a pause waits for its code – a new error is neither told nor kept until it is settled. `quiet.explained`:
 * the codes that explain the pause told – kept, never told.
 */
export function detectHms(
  memory: NoticeMemory['hms'],
  look: NoticeLook,
  quiet: { hold?: boolean; explained?: readonly string[] } = {},
): { hms: NoticeMemory['hms']; drafts: NoticeDraft[] } {
  const active = hmsErrors(look);
  const working = WORKING.has(look.state);
  const drafts: NoticeDraft[] = [];
  const next: NoticeMemory['hms'] = {};
  for (const code of active) {
    const known = Object.hasOwn(memory, code) ? memory[code] : undefined;
    const back = known?.gone_mono != null && look.mono - known.gone_mono >= HMS_CLEAR_MS;
    if (known && !back) {
      next[code] = { gone_since: null, gone_mono: null };
      continue;
    }
    if (quiet.hold) {
      // Not settled yet: looked at again once the pause is.
      if (known) next[code] = known;
      continue;
    }
    if (working && !quiet.explained?.includes(code))
      drafts.push({ type: 'hms_error', at: look.at, code, printRef: look.printRef });
    next[code] = { gone_since: null, gone_mono: null };
  }
  for (const [code, known] of Object.entries(memory)) {
    if (Object.hasOwn(next, code)) continue;
    const since = known.gone_mono ?? look.mono;
    // Gone long enough: cleared, and forgotten.
    if (look.mono - since >= HMS_CLEAR_MS) continue;
    next[code] = { gone_since: known.gone_since ?? look.at, gone_mono: since };
  }
  return { hms: sortedKeys(next), drafts };
}

function sortedKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Both detectors over one look: the print's first, whose pause decides what the HMS detector keeps quiet. */
export function detectNotices(
  memory: NoticeMemory,
  look: NoticeLook,
): { memory: NoticeMemory; drafts: NoticeDraft[] } {
  const print = detectPrint(memory.print, look);
  const hold = print.print?.phase === 'pausing';
  const explained = print.print?.phase === 'paused' ? (print.print.explained ?? []) : [];
  const hms = detectHms(memory.hms, look, { hold, explained });
  return { memory: { print: print.print, hms: hms.hms }, drafts: [...print.drafts, ...hms.drafts] };
}

// ---------------------------------------------------------------------------------------------------------
// The watch
// ---------------------------------------------------------------------------------------------------------

/** What only the printer's state store tells, where there is one (not in the simulation). */
export type NoticeHints = {
  filamentChanging(): boolean;
  pauseAskedAt(): string | null;
  stopAskedAt(): string | null;
};

export type NoticeWatchDeps = {
  db: Database;
  log: Logger;
  outbox: Pick<Outbox, 'enqueue'>;
  queue: Pick<QueueService, 'subscribe' | 'printerView' | 'activeJob' | 'jobs'>;
  /** The printer as it reads now. */
  reading: () => PrinterReading;
  /** The texts of the HMS codes in both languages. */
  hms: Pick<HmsCatalogue, 'hms' | 'printError'>;
  hints?: NoticeHints;
  now?: () => string;
  /** The monotonic clock in milliseconds, for the waits. Default `performance.now()`. */
  monotonicMs?: () => number;
};

export type NoticeWatch = {
  /** Loads what was remembered and looks after every change of the queue; looks once at once. */
  start(): void;
  stop(): void;
};

const MemorySchema = {
  print: z
    .object({
      key: z.string(),
      name: z.string().nullable(),
      phase: z.enum(PRINT_PHASES),
      since: z.string().optional(),
      since_mono: z.number().optional(),
      explained: z.array(z.string()).optional(),
      code: z.number().optional(),
    })
    .nullable(),
  hms: z.record(
    z.string(),
    z.object({ gone_since: z.string().nullable(), gone_mono: z.number().nullable() }),
  ),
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

export function createNoticeWatch({
  db,
  log,
  outbox,
  queue,
  reading,
  hms,
  hints,
  now = isoNow,
  monotonicMs = () => performance.now(),
}: NoticeWatchDeps): NoticeWatch {
  let memory: NoticeMemory = EMPTY_MEMORY;
  let unsubscribe: (() => void) | null = null;
  /** The look at the end of a wait, when no report comes before it. */
  let timer: NodeJS.Timeout | null = null;
  /** The last write failed: the next failure of the run is not logged again. */
  let failing = false;

  function load(): NoticeMemory {
    const rows = db.all<{ detector: string; memory_json: string }>(
      'SELECT detector, memory_json FROM notice_memory',
    );
    const loaded: NoticeMemory = { ...EMPTY_MEMORY };
    // The monotonic clock of the process before means nothing now: a wait or a gap goes on from the wall-clock time
    // it began (never from the future).
    const mono = monotonicMs();
    const wall = Date.parse(now());
    const monoOf = (since: string): number => mono - Math.max(0, wall - Date.parse(since) || 0);
    for (const row of rows) {
      try {
        const value: unknown = JSON.parse(row.memory_json);
        if (row.detector === 'print') {
          const print = MemorySchema.print.parse(value);
          loaded.print = print?.since === undefined ? print : { ...print, since_mono: monoOf(print.since) };
        }
        if (row.detector === 'hms') {
          const hms = MemorySchema.hms.parse(value);
          loaded.hms = Object.fromEntries(
            Object.entries(hms).map(([code, known]) => [
              code,
              {
                gone_since: known.gone_since,
                gone_mono: known.gone_since === null ? null : monoOf(known.gone_since),
              },
            ]),
          );
        }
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
      mono: monotonicMs(),
      state: printer.state,
      printRef: view.printRef,
      name: printer.job?.name ?? null,
      printError: printer.print_error ?? null,
      hms: printer.hms ?? [],
      filamentChanging: hints?.filamentChanging() ?? false,
      pauseAskedAt: hints?.pauseAskedAt() ?? null,
      stopAskedAt: hints?.stopAskedAt() ?? null,
      job: null,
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

  /** The catalogue's text of a pause's or failure's code: its `print_error`, else the first HMS error it explains. */
  function causeMessage(
    printError: number | null,
    explained: readonly string[],
  ): { en: string; de: string } | null {
    if (printError !== null) {
      const en = hms.printError(printError, 'en');
      const de = hms.printError(printError, 'de') ?? en;
      if (en && de) return { en: clip(en, MAX_MESSAGE), de: clip(de, MAX_MESSAGE) };
    }
    const first = explained[0];
    return first === undefined ? null : messageOf(first);
  }

  function noticeOf(draft: NoticeDraft, id: string): Notice {
    const printJob = jobOf(draft.printRef);
    const job = printJob ? noticeJob(printJob) : null;
    const base = {
      id,
      occurred_at: draft.at,
      expires_at: isoNow(new Date(Date.parse(draft.at) + NOTICE_TTL_MS[draft.type])),
    };
    switch (draft.type) {
      case 'print_finished':
      case 'print_failed': {
        const name = draft.name === null ? '' : clip(draft.name, MAX_NAME);
        const named = job || name === '' ? null : name;
        if (draft.type === 'print_finished')
          return { ...base, job, type: 'print_finished', data: { name: named } };
        return {
          ...base,
          job,
          type: 'print_failed',
          data: {
            reason: draft.reason,
            print_error: draft.printError,
            message: causeMessage(draft.printError, draft.explained),
            name: named,
          },
        };
      }
      case 'print_paused':
        return {
          ...base,
          job,
          type: 'print_paused',
          data: {
            cause: draft.cause,
            print_error: draft.printError,
            message: causeMessage(draft.printError, draft.explained),
          },
        };
      case 'hms_error':
        // Only while the printer works on a print: about that print.
        return {
          ...base,
          job,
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
        const notice = noticeOf(draft, id);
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
    try {
      lookAt(seen);
    } finally {
      // Also after a look that threw: a wait keeps its timer.
      schedule(seen.mono);
    }
  }

  function lookAt(seen: NoticeLook): void {
    // Only a finish or failure not told yet asks the queue for the print's job (not every report after it).
    const told = memory.print?.key === printKey(seen) && memory.print.phase === 'ended';
    if ((seen.state === 'finished' || seen.state === 'failed') && !told) {
      const job = jobOf(seen.printRef);
      seen.job = job ? { status: job.status, finishedAt: job.finishedAt } : null;
    }
    const { memory: next, drafts } = detectNotices(memory, seen);
    if (drafts.length > 0 || JSON.stringify(next) !== JSON.stringify(memory)) {
      if (write(next, drafts, seen)) memory = next;
    }
  }

  /** A look at the end of the next wait, in case no report comes before it. */
  function schedule(mono: number): void {
    if (timer) clearTimeout(timer);
    timer = null;
    const end = unsubscribe ? waitEnds(memory, mono) : null;
    if (end === null) return;
    timer = setTimeout(guardedLook, Math.max(0, end - mono) + 1);
    timer.unref();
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
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

/**
 * The hints from the printer's state store: whether the AMS is in a filament change, and when the printer last
 * confirmed a `pause` or a `stop` command. The printer answers a command in a message of its own, before the report
 * that shows the pause or the failure; the store tells its listeners inside `handle`, and the wiring tells the queue
 * (whose change wakes the watch) only after `handle` – so the confirmation is known at that look whenever this
 * subscribed, as long as it was before the answer came. Returns the unsubscribe with them.
 */
export function noticeHintsFrom(
  store: Pick<PrinterStateStore, 'state' | 'subscribe'>,
): NoticeHints & { stop(): void } {
  let pauseAskedAt: string | null = null;
  let stopAskedAt: string | null = null;
  const stop = store.subscribe((update) => {
    if (!update.reply?.ok) return;
    if (update.reply.command === 'pause') pauseAskedAt = update.event.at;
    if (update.reply.command === 'stop') stopAskedAt = update.event.at;
  });
  return {
    filamentChanging: () => store.state().status?.filament_changing ?? false,
    pauseAskedAt: () => pauseAskedAt,
    stopAskedAt: () => stopAskedAt,
    stop,
  };
}
