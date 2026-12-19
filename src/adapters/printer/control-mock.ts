// Controllable mock wrapper around `PrinterStateSource` for `MOCK_HARDWARE=true` (`MOCK_PRINTER=simulation`).
// Enforces the same rules as the real `PrinterControlService` – reachability, valid state transitions, and for the
// start the same gate (`prepareStart`: the pre-flight of phase `start` and the released mapping) – and reflects
// confirmed changes in the simulated snapshot so the app and touch panel can exercise control actions without
// hardware. The simulation has no reports, so there is no report age to check, and no filament change but the one
// the mock's own load or unload runs.
//
// A print it starts runs a short timeline of its own (preparing, printing, finished) under the `task_id` it was
// sent with, as the P2S does: `printRefOf` names it to the queue's watcher by that `task_id`, so that the queue
// runner's job walks STARTING → PRINTING → COMPLETED with mock hardware.
//
// Slots (AP-33): the mock derives slot details from the simulated reading – AMS slot 0 holds the original Bambu spool
// the fake app knows by its spool ID, slot 2 one it does not know – and a slot it writes keeps the written values
// and the chosen K profile (from a small fixed list of profiles) in every reading afterwards. The feed check and the
// re-read of an AMS slot take a short while (`MOCK_SLOT_TIMELINE`): the slot shows `state` 27 with its hall bit, or
// `state` 5 with its read bit, so that the slot assignment's watcher sees the read; meanwhile the mock is busy.
//
// Extended control (AP-42): ./control-mock-extended.ts – heaters that follow their targets and fall back to 0 after
// the bridge's limit, the part cooling fan, the air duct mode, a G-code line answered `sent`, and a filament change
// that walks through the recorded AMS states and nozzle targets.
//
// Spools in and out (AP-33, step 2; `slotControls`): a spool can be taken out of a simulated AMS slot and one pushed
// in – a third-party spool, which the AMS cannot read, or an original Bambu spool with its spool ID and tag UID. The
// slot then shows what the real AMS shows (HARDWARE.md): empty (`state` 10), a read (`state` 5 with its read bit, the
// values gone) for `insertReadMs`, then ready – a Bambu spool with its IDs, a third-party spool with the slot's old
// manual values. During a print or with filament loaded the AMS reads no tag: the slot is back at once with the
// values of before, as recorded. So the load window after an NFC scan can be tried without hardware.

import { conflict, notFound, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { ExternalSpool, PrinterReading, PrinterStateName, SpeedLevel } from '../../shared/printer.ts';
import type { KProfileResult } from '../../shared/slots.ts';
import {
  buildAmsFilamentSettingCommand,
  validateAmsSlotAddress,
  validateSlotAddress,
  type SlotAddress,
  type SlotSetting,
} from '../../services/printer/commands.ts';
import {
  findSlot,
  prepareStart,
  requireFeederSlot,
  requireWritableSlot,
  type FeederPrinter,
  type PlateView,
  type PrinterControlService,
} from '../../services/printer/control.ts';
import { spoolIdsOfSlots } from '../../services/preflight/check.ts';
import { DEFAULT_CALI_IDX, kProfileTarget, type KProfile } from '../../services/printer/kprofile.ts';
import {
  EXTERNAL_AMS_ID,
  EXTERNAL_TRAY_ID,
  TRAY_READY,
  type SlotDetail,
} from '../../services/printer/model.ts';
import type { SlotObservation } from '../../services/slots/source.ts';
import type { PrinterStateSource } from '../../services/printer/source.ts';
import { simulatedPrintRef } from '../../services/queue/wiring.ts';
import { createSimulatedExtendedControl, type SimulatedExtendedControl } from './control-mock-extended.ts';

const ACTIVE_STATES = new Set<PrinterStateName>(['preparing', 'printing', 'paused']);

/** How long a print started by the mock prepares and prints. */
export const MOCK_PRINT_TIMELINE = { prepareMs: 5_000, printMs: 60_000 } as const;

/**
 * How long the mock's feed check and re-read of a slot take (the real ones: about 3.6 s and 21–37 s), and the read
 * of a spool pushed in (about 21 s and 37 s).
 */
export const MOCK_SLOT_TIMELINE = { checkMs: 2_000, rereadMs: 5_000, insertReadMs: 5_000 } as const;

/**
 * Spool IDs of the simulated Bambu spools, by `<ams_id>/<tray_id>`: slot 0 is the fake app's PLA Basic White, slot
 * 2 a spool the fake app does not know.
 */
export const MOCK_TRAY_UUIDS: Readonly<Record<string, string>> = {
  '0/0': '0123456789ABCDEF0123456789ABCDEF',
  '0/2': 'F0E1D2C3B4A5968778695A4B3C2D1E0F',
};

/** The K profiles the mock printer keeps: the one recorded in spike B and one for the fake app's PETG Black. */
export const MOCK_K_PROFILES: readonly KProfile[] = [
  {
    cali_idx: 0,
    filament_id: 'GFG00',
    name: 'Bambu PETG Basic',
    k_value: '0.029000',
    nozzle_diameter: 0.4,
    extruder_id: 0,
  },
  {
    cali_idx: 1,
    filament_id: 'GFG99',
    name: 'Generic PETG',
    k_value: '0.040000',
    nozzle_diameter: 0.4,
    extruder_id: 0,
  },
];

/** What the mock wrote into a slot. */
type SlotOverride = { setting: SlotSetting; caliIdx: number };

/** The spool ID of an original Bambu spool pushed into the mock's AMS without one: no spool of the fake app has it. */
export const MOCK_INSERTED_TRAY_UUID = 'AB12CD34EF56AB12CD34EF56AB12CD34';

/** A spool pushed into a slot of the mock's AMS. */
export type MockSpoolInsert = {
  /** An original Bambu spool, which the AMS reads; otherwise a third-party spool, which it cannot read. */
  bambu?: boolean;
  /** Bambu only: the spool ID (`tray_uuid`), 32 hex digits. Default `MOCK_INSERTED_TRAY_UUID`. */
  trayUuid?: string;
  /** Bambu only: the UID of the tag facing the AMS's reader, 8 hex digits; reported with `00000100` appended. */
  tagUid?: string;
  /** Bambu only: what its tag says. Defaults: PLA, green, `GFA00`, full. */
  material?: string;
  colorHex?: string;
  filamentId?: string;
  remainPercent?: number;
};

/** Taking spools out of the mock's AMS and pushing them in (`MOCK_HARDWARE=true`, for development and tests). */
export interface MockSlotControls {
  /** Takes the spool out of an AMS slot; an empty slot stays empty. Refuses the slot that feeds the extruder. */
  remove(address: SlotAddress): void;
  /** Pushes a spool into an empty AMS slot. */
  insert(address: SlotAddress, spool?: MockSpoolInsert): void;
  /** Fake drying runs of the simulated AMS. */
  drying: MockDryingControls;
}

/** A drying run to start in the simulated AMS (`MOCK_HARDWARE=true`); the unit then reports it as the real one does. */
export type MockDryingRun = {
  filament: string;
  temperature_c: number;
  duration_hours: number;
};

/** Starting and stopping a fake drying run in the simulated AMS, for development and tests. No printer command. */
export interface MockDryingControls {
  /** The unit starts drying; a run in progress is replaced. Throws for a unit the simulated AMS does not have. */
  start(amsId: number, run: MockDryingRun): void;
  /** The unit stops drying; a unit that does not dry stays as it is. */
  stop(amsId: number): void;
}

/** What a slot of the mock's AMS holds instead of the simulation's tray, once a spool was taken out or pushed in. */
type SlotContent =
  | { kind: 'empty' }
  /** `readMs` 0: pushed in while the AMS reads no tag (a print, filament loaded). */
  | { kind: 'spool'; spool: MockSpoolInsert; insertedAtMs: number; readMs: number };

/** `reading`: the AMS reads the tag; `read`: it has; `unread`: back at once with the values of before. */
type ContentPhase = 'empty' | 'reading' | 'read' | 'unread';

function phaseOf(content: SlotContent, nowMs: number): ContentPhase {
  if (content.kind === 'empty') return 'empty';
  if (content.readMs === 0) return 'unread';
  return nowMs < content.insertedAtMs + content.readMs ? 'reading' : 'read';
}

const NOTHING = {
  material: null,
  name: null,
  color_hex: null,
  remain_percent: null,
  nominal_weight_g: null,
  bambu_spool: null,
  filament_id: null,
} as const;

/** A position of the reading with what was taken out of it or pushed into it. */
function withContent<T extends ExternalSpool>(
  position: T,
  content: SlotContent | undefined,
  nowMs: number,
): T {
  if (!content) return position;
  const phase = phaseOf(content, nowMs);
  if (phase === 'empty') return { ...position, ...NOTHING, present: false, in_use: false };
  // While the AMS reads, the slot reports the spool without its values (recording `slot-insert`).
  if (phase === 'reading') return { ...position, ...NOTHING, present: true, in_use: false };
  const spool = content.kind === 'spool' ? content.spool : {};
  if (phase === 'read' && spool.bambu) {
    const material = spool.material ?? 'PLA';
    return {
      ...position,
      present: true,
      in_use: false,
      material,
      name: `${material} Basic`,
      color_hex: spool.colorHex ?? '#00AE42',
      remain_percent: spool.remainPercent ?? 100,
      nominal_weight_g: 1000,
      bambu_spool: true,
      filament_id: spool.filamentId ?? 'GFA00',
    };
  }
  // Not read: the values of before, whatever they were. Read as third-party: the slot's old manual values.
  const stale = phase === 'unread' ? position.bambu_spool === true : false;
  const keeps = position.material !== null && (stale || position.bambu_spool === false);
  return keeps
    ? { ...position, present: true, in_use: false }
    : { ...position, ...NOTHING, present: true, in_use: false, bambu_spool: false };
}

/** The slot the mock's AMS is checking or reading right now. */
type AmsWork = { amsId: number; trayId: number; kind: 'check' | 'reread' };

const slotKey = (amsId: number, trayId: number) => `${amsId}/${trayId}`;

/** A filament position of the reading as slot details, with what the mock wrote into it. */
function slotOf(
  position: ExternalSpool,
  address: { ams_id: number; tray_id: number },
  written: SlotOverride | undefined,
  work: AmsWork['kind'] | null = null,
  content: { phase: ContentPhase; spool: MockSpoolInsert } | null = null,
): SlotDetail {
  const external = address.ams_id === EXTERNAL_AMS_ID;
  // An empty slot and one being read show nothing; an original Bambu spool pushed in shows its own values.
  const fromTag = content?.phase === 'read' && content.spool.bambu === true;
  const override =
    content && (content.phase === 'empty' || content.phase === 'reading' || fromTag) ? undefined : written;
  const reading = work === 'reread' || content?.phase === 'reading';
  const readyState =
    position.present === true ? TRAY_READY : position.present === false ? TRAY_EMPTY_STATE : null;
  // A loaded slot sits at 27 with its hall bit (spike B); a feed check shows the same for a moment, a read state 5.
  const state = external
    ? null
    : reading
      ? TRAY_READING_STATE
      : work === 'check' || position.in_use
        ? TRAY_MOVING_STATE
        : readyState;
  const color = position.color_hex?.slice(1) ?? null;
  const uuid = !position.bambu_spool
    ? null
    : fromTag
      ? (content.spool.trayUuid ?? MOCK_INSERTED_TRAY_UUID).toUpperCase()
      : (MOCK_TRAY_UUIDS[slotKey(address.ams_id, address.tray_id)] ?? null);
  const tagUid =
    fromTag && content.spool.tagUid !== undefined ? `${content.spool.tagUid.toUpperCase()}00000100` : null;
  return {
    ...address,
    state,
    present: external ? (position.in_use ? true : null) : position.present,
    tray_type: override?.setting.tray_type ?? position.material,
    tray_info_idx: override?.setting.tray_info_idx ?? position.filament_id ?? null,
    tray_color: override?.setting.tray_color ?? (color && color.length === 6 ? `${color}FF` : color),
    nozzle_temp_min: override?.setting.nozzle_temp_min ?? null,
    nozzle_temp_max: override?.setting.nozzle_temp_max ?? null,
    tray_uuid: uuid,
    tag_uid: tagUid,
    cali_idx: override?.caliIdx ?? (position.material === null ? null : DEFAULT_CALI_IDX),
    remain: position.remain_percent,
    bambu: position.bambu_spool,
    in_use: position.in_use,
    reading: external ? null : reading,
    hall_out: external ? null : work === 'check' || position.in_use,
  };
}

const TRAY_EMPTY_STATE = 10;
const TRAY_READING_STATE = 5;
const TRAY_MOVING_STATE = 27;

/** Every slot of a reading as slot details: the AMS trays by unit and slot, then the external holder. */
export function slotsOfReading(
  reading: PrinterReading,
  overrides: ReadonlyMap<string, SlotOverride> = new Map(),
  work: AmsWork | null = null,
  contents: ReadonlyMap<string, SlotContent> = new Map(),
  nowMs = 0,
): SlotDetail[] {
  const slots: SlotDetail[] = [];
  for (const unit of reading.ams) {
    for (const tray of unit.trays) {
      const busyHere = work !== null && work.amsId === unit.id && work.trayId === tray.slot;
      const content = contents.get(slotKey(unit.id, tray.slot));
      slots.push(
        slotOf(
          tray,
          { ams_id: unit.id, tray_id: tray.slot },
          overrides.get(slotKey(unit.id, tray.slot)),
          busyHere ? work.kind : null,
          content
            ? { phase: phaseOf(content, nowMs), spool: content.kind === 'spool' ? content.spool : {} }
            : null,
        ),
      );
    }
  }
  if (reading.external_spool) {
    slots.push(
      slotOf(
        reading.external_spool,
        { ams_id: EXTERNAL_AMS_ID, tray_id: EXTERNAL_TRAY_ID },
        overrides.get(slotKey(EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID)),
      ),
    );
  }
  return slots;
}

/** A position of the reading with what the mock wrote into it. */
function withOverride<T extends ExternalSpool>(position: T, override: SlotOverride | undefined): T {
  if (!override) return position;
  return {
    ...position,
    material: override.setting.tray_type,
    name: override.setting.tray_type,
    color_hex: `#${override.setting.tray_color}`,
    filament_id: override.setting.tray_info_idx,
  };
}

export type SimulatedControlOptions = {
  source: PrinterStateSource;
  plate: () => PlateView;
  log: Logger;
  now?: () => string;
  /** The clock of the mock's own print, in milliseconds. */
  nowMs?: () => number;
  timeline?: { prepareMs: number; printMs: number };
  slotTimeline?: { checkMs: number; rereadMs: number; insertReadMs?: number };
  /** Waits; the tests pass their own. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Whether the queue has an active job: the extended commands that heat or feed refuse then. Without it they
   * always refuse, as the real control does.
   */
  queueActive?: () => boolean;
  /** How long the mock's filament change takes. */
  filamentTimeline?: { loadMs: number; unloadMs: number };
  /** Every how many confirmed extended commands one comes too late (504); 0 never. */
  controlLateEvery?: number;
};

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** A print the mock started: kept fixed, so that the job looks the same in every reading. */
type MockPrint = {
  name: string;
  plate: number;
  startedAt: string;
  taskId: string;
  startMs: number;
  /** Milliseconds spent paused before the current pause. */
  pausedMs: number;
  pausedAt: number | null;
  stopped: boolean;
};

export function createSimulatedPrinterControl({
  source,
  plate,
  log,
  now = () => isoNow(),
  nowMs = () => Date.now(),
  timeline = MOCK_PRINT_TIMELINE,
  slotTimeline = MOCK_SLOT_TIMELINE,
  sleep = realSleep,
  queueActive = () => true,
  filamentTimeline,
  controlLateEvery,
}: SimulatedControlOptions): {
  source: PrinterStateSource;
  control: PrinterControlService;
  /** How the queue's watcher names the print of a reading: the mock's own by its `task_id`. */
  printRefOf: (reading: PrinterReading) => string | null;
  /** The slot details of the reading now, for the slot assignment; `null` while nothing is known. */
  slots: () => SlotObservation | null;
  /** The extended control's own state: the AMS status of a change, the air duct's mode id. */
  extended: Pick<SimulatedExtendedControl, 'amsStatus' | 'airduct'>;
  /** Spools out of the simulated AMS and into it. */
  slotControls: MockSlotControls;
  /**
   * The printer lost its power (./power-mock.ts): the mock's print, the commands' overrides, a running slot read and
   * the extended control's heaters are gone. The spools in the slots and their written values stay.
   */
  powerCut(): void;
} {
  /** For the simulation's own print, which the mock does not run: what a command made of it. */
  let stateOverride: PrinterStateName | null = null;
  let speedOverride: SpeedLevel | null = null;
  let lightOverride: boolean | null = null;
  let detectedPlateOverride: { id: string; type: PlateView['type'] } | null = null;
  let print: MockPrint | null = null;
  const slotOverrides = new Map<string, SlotOverride>();
  /** The fake drying runs by AMS unit, with the time they started (milliseconds of `nowMs`). */
  const dryingRuns = new Map<number, MockDryingRun & { startedMs: number }>();
  /** The units as they dry now: the setting and the countdown of the real one (recording of a PETG run). */
  const withDrying = (reading: PrinterReading, at: number): PrinterReading => {
    if (dryingRuns.size === 0) return reading;
    return {
      ...reading,
      ams: reading.ams.map((unit) => {
        const run = dryingRuns.get(unit.id);
        if (!run) return unit;
        const left = Math.ceil(run.duration_hours * 60 - (at - run.startedMs) / 60_000);
        if (left <= 0) {
          dryingRuns.delete(unit.id);
          return unit;
        }
        return {
          ...unit,
          // Inside the unit it runs a few degrees below the setting and reads wet by its own level.
          temperature: Math.round((run.temperature_c - 6) * 10) / 10,
          humidity_level: 2,
          drying: {
            active: true,
            filament: run.filament,
            temperature_c: run.temperature_c,
            duration_hours: run.duration_hours,
            remaining_minutes: left,
            reason_codes: [6],
          },
        };
      }),
    };
  };
  /** Slots a spool was taken out of or pushed into: what they hold instead of the simulation's tray. */
  const slotContents = new Map<string, SlotContent>();
  let amsWork: AmsWork | null = null;
  const insertReadMs = slotTimeline.insertReadMs ?? MOCK_SLOT_TIMELINE.insertReadMs;
  /** The slot details of a reading of `wrappedSource`, with everything the mock keeps. */
  const detailsOf = (reading: PrinterReading) =>
    slotsOfReading(reading, slotOverrides, amsWork, slotContents, nowMs());

  /** Milliseconds the mock's print has been running, pauses left out. */
  const runMs = (p: MockPrint): number => (p.pausedAt ?? nowMs()) - p.startMs - p.pausedMs;

  const printState = (p: MockPrint): PrinterStateName => {
    if (p.stopped) return 'failed';
    if (p.pausedAt !== null) return 'paused';
    const ms = runMs(p);
    if (ms < timeline.prepareMs) return 'preparing';
    return ms < timeline.prepareMs + timeline.printMs ? 'printing' : 'finished';
  };

  const baseSource: PrinterStateSource = {
    kind: source.kind,
    current(): PrinterReading {
      const at = nowMs();
      const raw = withDrying(source.current(), at);
      const reading: PrinterReading =
        slotOverrides.size === 0 && slotContents.size === 0
          ? raw
          : {
              ...raw,
              ams: raw.ams.map((unit) => ({
                ...unit,
                trays: unit.trays.map((tray) => {
                  const key = slotKey(unit.id, tray.slot);
                  const content = slotContents.get(key);
                  const held = withContent(tray, content, at);
                  // What the mock wrote stays with the slot, but shows only while a spool sits in it that the AMS
                  // did not read as an original Bambu spool.
                  const shows =
                    held.present === true && held.bambu_spool !== true && held.bambu_spool !== null;
                  return content && !shows ? held : withOverride(held, slotOverrides.get(key));
                }),
              })),
              external_spool: raw.external_spool
                ? withOverride(
                    raw.external_spool,
                    slotOverrides.get(slotKey(EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID)),
                  )
                : null,
            };
      if (!reading.connection.reachable) return reading;
      const base = {
        ...reading,
        speed_level: speedOverride ?? reading.speed_level ?? 'standard',
        chamber_light: lightOverride ?? reading.chamber_light ?? true,
        ...(detectedPlateOverride
          ? {
              detected_plate_id: detectedPlateOverride.id,
              detected_plate_type: detectedPlateOverride.type,
            }
          : {}),
      };
      if (print === null) return { ...base, state: stateOverride ?? reading.state };

      const state = printState(print);
      const printedMs = Math.min(Math.max(0, runMs(print) - timeline.prepareMs), timeline.printMs);
      const progress = Math.floor((printedMs / timeline.printMs) * 100);
      const layers = reading.job?.layer_total ?? 120;
      return {
        ...base,
        state,
        job: {
          name: print.name,
          plate: print.plate,
          progress_percent: progress,
          layer_current: Math.floor((progress / 100) * layers),
          layer_total: layers,
          remaining_minutes: ACTIVE_STATES.has(state)
            ? Math.ceil((timeline.printMs - printedMs) / 60_000)
            : 0,
          started_at: print.startedAt,
        },
      };
    },
  };

  const extended = createSimulatedExtendedControl({
    reading: () => wrappedSource.current(),
    slots: (reading) => detailsOf(reading),
    plate,
    queueActive,
    otherBusy: () => amsWork !== null,
    log,
    now,
    nowMs,
    sleep,
    timeline: filamentTimeline,
    lateEvery: controlLateEvery,
  });
  // The extended control's effect last: heaters, and the feed during and after a filament change.
  const wrappedSource: PrinterStateSource = {
    kind: source.kind,
    current: () => extended.overlay(baseSource.current()),
  };

  const printRefOf = (reading: PrinterReading): string | null =>
    print !== null && reading.job?.started_at === print.startedAt && reading.job.name === print.name
      ? print.taskId
      : simulatedPrintRef(reading);

  function requireReachable(): PrinterReading {
    const reading = wrappedSource.current();
    if (!reading.connection.reachable) {
      throw unavailable((m) => m.control.printerUnreachable);
    }
    return reading;
  }

  const extruderEmpty = (reading: PrinterReading): boolean =>
    !(
      reading.ams.some((unit) => unit.trays.some((tray) => tray.in_use)) ||
      reading.external_spool?.in_use === true
    );

  /** The mock's commands that wait: a feed check, a re-read, a filament change; meanwhile the others refuse. */
  function requireIdle(): void {
    if (amsWork !== null || extended.busy()) throw conflict((m) => m.control.commandInProgress);
  }

  const feederPrinter = (reading: PrinterReading): FeederPrinter => ({
    state: reading.state,
    filamentChanging: extended.filamentChanging(),
    extruderEmpty: extruderEmpty(reading),
    slots: detailsOf(reading),
  });

  /** Lets the mock's AMS check or read a slot for a while. */
  async function runAmsWork(address: SlotAddress, kind: AmsWork['kind']): Promise<void> {
    amsWork = { amsId: address.amsId, trayId: address.trayId, kind };
    log.info('Simulated printer confirmed command', {
      command: kind === 'check' ? 'ams_select_slot' : 'ams_get_rfid',
      ams_id: address.amsId,
      tray_id: address.trayId,
    });
    try {
      await sleep(kind === 'check' ? slotTimeline.checkMs : slotTimeline.rereadMs);
    } finally {
      amsWork = null;
    }
  }

  const control: PrinterControlService = {
    async pause() {
      const reading = requireReachable();
      if (reading.state === 'paused') throw conflict((m) => m.control.alreadyPaused);
      if (reading.state !== 'printing' && reading.state !== 'preparing') {
        throw conflict((m) => m.control.notPrinting);
      }
      if (print) print.pausedAt = nowMs();
      else stateOverride = 'paused';
      log.info('Simulated printer confirmed command', { command: 'pause' });
      return { state: 'paused', confirmed_at: now() };
    },

    async resume() {
      const reading = requireReachable();
      if (reading.state !== 'paused') throw conflict((m) => m.control.notPaused);
      if (print && print.pausedAt !== null) {
        print.pausedMs += nowMs() - print.pausedAt;
        print.pausedAt = null;
      } else {
        stateOverride = 'printing';
      }
      log.info('Simulated printer confirmed command', { command: 'resume' });
      return { state: 'printing', confirmed_at: now() };
    },

    async ignore() {
      const reading = requireReachable();
      if (reading.state !== 'paused') throw conflict((m) => m.control.notPaused);
      if (print && print.pausedAt !== null) {
        print.pausedMs += nowMs() - print.pausedAt;
        print.pausedAt = null;
      } else {
        stateOverride = 'printing';
      }
      log.info('Simulated printer confirmed command', { command: 'ignore' });
      return { state: 'printing', confirmed_at: now() };
    },

    async stop() {
      const reading = requireReachable();
      if (!ACTIVE_STATES.has(reading.state)) throw conflict((m) => m.control.nothingToStop);
      // The P2S reports a stopped print as FAILED under its task_id (spike B).
      if (print) print.stopped = true;
      else stateOverride = 'failed';
      log.info('Simulated printer confirmed command', { command: 'stop' });
      return { state: 'failed', confirmed_at: now() };
    },

    async setSpeed(level) {
      const reading = requireReachable();
      if (!ACTIVE_STATES.has(reading.state)) throw conflict((m) => m.control.notPrinting);
      speedOverride = level;
      log.info('Simulated printer confirmed command', { command: 'print_speed', level });
      return { speed_level: level, confirmed_at: now() };
    },

    async setLight(on) {
      requireReachable();
      lightOverride = on;
      log.info('Simulated printer confirmed command', { command: 'ledctrl', on });
      return { chamber_light: on, confirmed_at: now() };
    },

    async detectPlate() {
      const reading = requireReachable();
      requireIdle();
      if (ACTIVE_STATES.has(reading.state)) throw conflict((m) => m.control.printerBusyForDetect);
      if (plate().state !== 'clear') throw conflict((m) => m.control.plateNotClearForDetect);
      const detectedType = plate().type ?? 'textured_plate';
      const detectedId =
        detectedType === 'eng_plate' ? 'P0501' : detectedType === 'textured_plate' ? 'P0101' : '00000';
      const resolvedType = detectedId === '00000' ? null : detectedType;
      lightOverride = true;
      detectedPlateOverride = { id: detectedId, type: resolvedType };
      log.info('Simulated printer confirmed command', {
        command: 'gcode_line',
        detected_plate_id: detectedId,
      });
      return {
        detected_plate_id: detectedId,
        detected_plate_type: resolvedType,
        plate_type: resolvedType ?? plate().type,
        confirmed_at: now(),
      };
    },

    async startPrint(input, beforeSend) {
      const reading = requireReachable();
      requireIdle();
      // The same gate as the real printer; the command it builds is what the real one would send.
      const command = prepareStart(input, 'mock', {
        reading,
        plate: plate(),
        filamentChanging: extended.filamentChanging(),
        spoolIds: spoolIdsOfSlots(slotsOfReading(reading)),
      });
      // The simulated printer keeps the K profiles the mock selected: none to select again, nothing to warn of.
      beforeSend({ warnings: [] });
      const subtask = command.payload.print?.subtask_name;
      print = {
        name: typeof subtask === 'string' ? subtask : input.fileName,
        plate: input.plate,
        startedAt: now(),
        taskId: input.taskId,
        startMs: nowMs(),
        pausedMs: 0,
        pausedAt: null,
        stopped: false,
      };
      log.info('Simulated printer confirmed command', { command: 'project_file' });
      return { state: 'preparing', task_id: input.taskId, confirmed_at: now() };
    },

    async writeSlot({ amsId, trayId, setting }) {
      const address = { amsId, trayId };
      validateSlotAddress(address);
      const reading = requireReachable();
      requireIdle();
      // During the mock's filament change `requireIdle` has refused already, as the real service's lock does.
      const slot = requireWritableSlot(detailsOf(reading), address);
      // The same checks of the values as for the real printer.
      buildAmsFilamentSettingCommand('mock', address, setting);
      const written = {
        ...setting,
        tray_type: setting.tray_type.trim(),
        tray_color: setting.tray_color.toUpperCase(),
      };
      // The one rule of the real control (`kProfileTarget`).
      const choice = kProfileTarget(
        MOCK_K_PROFILES,
        written.tray_info_idx,
        reading.nozzle_diameter ?? null,
        slot.cali_idx,
      );
      const matched = choice.reason === 'matched';
      const unchanged = slot.cali_idx === choice.cali_idx;
      slotOverrides.set(slotKey(amsId, trayId), { setting: written, caliIdx: choice.cali_idx });
      const kProfile: KProfileResult = {
        status: choice.kept ? 'unchanged' : matched ? (unchanged ? 'unchanged' : 'set') : 'default',
        cali_idx: choice.cali_idx,
        name: choice.name,
        reason: choice.reason,
      };
      log.info('Simulated printer confirmed command', {
        command: 'ams_filament_setting',
        ams_id: amsId,
        tray_id: trayId,
        cali_idx: choice.cali_idx,
      });
      return { confirmed_at: now(), k_profile: kProfile, nozzle_diameter: reading.nozzle_diameter ?? null };
    },

    async checkSlotFeed(address) {
      validateAmsSlotAddress(address);
      const reading = requireReachable();
      requireIdle();
      requireFeederSlot(feederPrinter(reading), address, 'check');
      const movedAt = now();
      await runAmsWork(address, 'check');
      return { moved_at: movedAt, finished_at: now() };
    },

    async rereadSlot(address) {
      validateAmsSlotAddress(address);
      const reading = requireReachable();
      requireIdle();
      requireFeederSlot(feederPrinter(reading), address, 'reread');
      const startedAt = now();
      await runAmsWork(address, 'reread');
      const slot = findSlot(detailsOf(wrappedSource.current()), address);
      if (!slot) throw unavailable((m) => m.control.printerUnreachable);
      return { started_at: startedAt, finished_at: now(), slot };
    },

    ...extended.control,

    // A feed check, a re-read and a filament change take a while; every other simulated command is confirmed at once.
    busy: () => amsWork !== null || extended.busy(),
    // The simulation's report is whole from the start: nothing of it is of before an outage.
    startAwaitsReports: () => false,
    awaitsPrintState: () => false,
  };

  const slots = (): SlotObservation | null => {
    const reading = wrappedSource.current();
    if (reading.connection.last_report_at === null) return null;
    return {
      slots: detailsOf(reading),
      fresh: reading.connection.reachable,
      filamentChanging: extended.filamentChanging(),
    };
  };

  /** The AMS slot of the simulation a spool is taken out of or pushed into; throws for any other address. */
  function simulatedSlot(address: SlotAddress): { reading: PrinterReading; slot: SlotDetail } {
    validateAmsSlotAddress(address);
    const reading = wrappedSource.current();
    const slot = findSlot(detailsOf(reading), address);
    if (!slot) throw notFound((m) => m.slots.unknownSlot(address.amsId, address.trayId));
    return { reading, slot };
  }

  const dryingControls: MockDryingControls = {
    start(amsId, run) {
      if (!source.current().ams.some((unit) => unit.id === amsId)) {
        throw notFound((m) => m.slots.unknownSlot(amsId, 0));
      }
      dryingRuns.set(amsId, { ...run, startedMs: nowMs() });
      log.info('Simulated AMS: drying started', {
        ams_id: amsId,
        filament: run.filament,
        temperature_c: run.temperature_c,
        duration_hours: run.duration_hours,
      });
    },
    stop(amsId) {
      if (dryingRuns.delete(amsId)) log.info('Simulated AMS: drying stopped', { ams_id: amsId });
    },
  };

  const slotControls: MockSlotControls = {
    drying: dryingControls,
    remove(address) {
      const { slot } = simulatedSlot(address);
      if (slot.in_use) throw conflict((m) => m.slots.slotInUse);
      slotContents.set(slotKey(address.amsId, address.trayId), { kind: 'empty' });
      log.info('Simulated AMS: spool taken out', { ams_id: address.amsId, tray_id: address.trayId });
    },

    insert(address, spool = {}) {
      const { reading, slot } = simulatedSlot(address);
      if (slot.present !== false) throw conflict((m) => m.slots.mockSlotOccupied);
      // During a print or with filament loaded the AMS reads no tag (spike B).
      const reads = !ACTIVE_STATES.has(reading.state) && extruderEmpty(reading);
      const key = slotKey(address.amsId, address.trayId);
      // An original Bambu spool brings its own values; what the mock wrote for the spool before is gone.
      if (spool.bambu && reads) slotOverrides.delete(key);
      slotContents.set(key, {
        kind: 'spool',
        spool,
        insertedAtMs: nowMs(),
        readMs: reads ? Math.max(1, insertReadMs) : 0,
      });
      log.info('Simulated AMS: spool pushed in', {
        ams_id: address.amsId,
        tray_id: address.trayId,
        bambu: spool.bambu === true,
        read: reads,
      });
    },
  };

  function powerCut(): void {
    print = null;
    stateOverride = null;
    speedOverride = null;
    lightOverride = null;
    detectedPlateOverride = null;
    amsWork = null;
    extended.powerCut();
  }

  return {
    source: wrappedSource,
    control,
    printRefOf,
    slots,
    slotControls,
    extended,
    powerCut,
  };
}
