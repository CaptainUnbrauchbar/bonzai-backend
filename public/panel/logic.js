// The pure part of the touch panel (/panel): texts (en + de), language selection, formatting, live WebSocket
// message parsing, mode derivation, queue/job selectors and pre-flight check summaries. No DOM and no network, so
// Vitest can import and test every rule directly (test/panel-logic.test.ts). Keep logic.d.ts in sync.

/** The major version of the printer snapshot this page reads (`schema_version` of `GET /api/printer`). */
export const SNAPSHOT_VERSION = 1;

/** Without any message for this long, the live WebSocket counts as dead (the bridge sends a heartbeat every 30 s). */
export const SILENCE_MS = 60_000;

/** How long a person has to hold the Cancel button before the stop/cancel request is sent. */
export const HOLD_CANCEL_MS = 1_500;

/** Bed temperature at or above which the plate confirmation warns that the bed is still warm. */
export const WARM_BED_C = 45;

/**
 * Canonical build plate types (matching `src/shared/plate.ts`), ordered with the plates most commonly used on a
 * Bambu Lab P2S first so they sit at the top of the touch picker.
 */
export const PLATE_TYPES = [
  'textured_plate',
  'hot_plate',
  'supertack_plate',
  'cool_plate',
  'textured_cool_plate',
  'eng_plate',
];

const ACTIVE_JOB_STATUSES = new Set(['UPLOADING', 'STARTING', 'PRINTING', 'PAUSED']);

/**
 * Short texts in the voice of docs/DESIGN.md ("Konsole"): calm, factual, sentence case labels, lowercase `[state]`
 * words, units with a space, no greetings or exclamation marks.
 */
export const TEXTS = {
  en: {
    title: 'Panel',
    plateButtonLabel: 'Plate',
    plateUnset: 'Not set',
    lightLabel: 'Chamber light',
    close: 'Close',
    cancelAction: 'Cancel',
    dismiss: 'Dismiss',
    states: {
      idle: 'idle',
      preparing: 'preparing',
      printing: 'printing',
      paused: 'paused',
      finished: 'done',
      failed: 'failed',
      unknown: 'unknown',
    },
    feed: {
      connecting: 'connecting',
      live: 'live',
      polling: 'polling',
      offline: 'offline',
    },
    source: {
      printer: 'printer',
      simulation: 'sim',
      replay: 'replay',
    },
    plates: {
      clear: 'plate clear',
      occupied: 'plate occupied',
      unknown: 'plate unknown',
    },
    plateTypes: {
      textured_plate: 'Textured PEI Plate',
      hot_plate: 'High Temp / Smooth PEI',
      supertack_plate: 'Cool Plate SuperTack',
      cool_plate: 'Cool Plate',
      textured_cool_plate: 'Textured Cool Plate',
      eng_plate: 'Engineering Plate',
    },
    plateTypesShort: {
      textured_plate: 'Textured PEI',
      hot_plate: 'Smooth PEI',
      supertack_plate: 'SuperTack',
      cool_plate: 'Cool Plate',
      textured_cool_plate: 'Textured Cool',
      eng_plate: 'Engineering',
    },
    jobStatus: {
      QUEUED: 'queued',
      UPLOADING: 'uploading',
      STARTING: 'starting',
      PRINTING: 'printing',
      PAUSED: 'paused',
      COMPLETED: 'done',
      FAILED: 'failed',
      CANCELLED: 'cancelled',
    },
    holdReasons: {
      upload_failed: 'upload failed',
      preflight_blocked: 'pre-flight blocked',
      mapping_changed: 'mapping changed',
      start_refused: 'start refused',
    },
    waitReasons: {
      job_active: 'A job is active.',
      printer_offline: 'Printer is offline.',
      printer_busy: 'Printer is busy.',
      plate_unknown: 'Plate state is unknown.',
      plate_occupied: 'Plate is occupied.',
      queue_empty: 'Queue is empty.',
      nothing_released: 'Jobs wait for release in the app.',
    },
    loadingTitle: 'Connecting to bridge',
    loadingHint: 'Waiting for printer status.',
    offlineTitle: 'Printer unreachable',
    offlineSince: (clock) => `Unreachable since ${clock}.`,
    offlineNoSince: 'No connection to the printer.',
    offlineHint: 'Controls and plate clearance stay locked until the printer reports again.',
    idleTitle: 'Ready',
    idleStartsSoon: (name) => `Starting next: ${name}`,
    doorOpen: 'door open',
    usbMissing: 'no usb stick',
    startedAt: (clock) => `Running since ${clock}`,
    preparingLabel: 'Preparing print',
    uploadingLabel: 'Uploading file to printer',
    startingLabel: 'Starting print',
    pausedLabel: 'Print paused',
    cancellingLabel: 'Stopping print',
    unnamedPrint: 'Active print',
    plateNumber: (n) => `plate ${n}`,
    remaining: 'Left',
    finishAt: 'Done at',
    approxClock: (clock) => `~${clock}`,
    layer: 'Layer',
    nozzle: 'Nozzle',
    bed: 'Bed',
    chamber: 'Chamber',
    pause: 'Pause',
    resume: 'Resume',
    stop: 'Cancel',
    holdHint: 'hold',
    stopping: 'Stopping',
    pausing: 'Pausing',
    resuming: 'Resuming',
    plateClearTitle: 'Clear build plate',
    plateFinishedAt: (clock) => `done ${clock}`,
    plateFailedAt: (clock) => `failed ${clock}`,
    plateCancelledAt: (clock) => `cancelled ${clock}`,
    plateGuideFinished: (name) => `${name}: remove part. Plate empty and clean?`,
    plateGuideFailed: (name) => `${name}: remove debris. Plate empty and clean?`,
    plateGuideOccupied: 'Remove the print. Plate empty and clean?',
    plateGuideUnknown: 'Plate state unknown after bridge restart. Check the bed.',
    plateClearBtn: 'Plate is clear',
    plateFailedBtn: 'Print failed',
    plateConfirmTitle: 'Confirm plate is empty',
    plateConfirmBody: 'Only confirm after checking that the build plate is empty and clean.',
    plateConfirmBedWarm: (temp) => `Bed is still ${temp} °C.`,
    plateConfirmOutcomeLabel: 'Print outcome',
    plateConfirmOutcomeGood: 'Good',
    plateConfirmOutcomeBad: 'Failed',
    plateConfirmOutcomeNone: 'Skip',
    plateConfirmStartsNext: (name) => `Starts right away: ${name}`,
    plateConfirmSubmit: 'Yes, plate is clear',
    plateConfirmBusy: 'Confirming',
    platePickerTitle: 'Plate on the bed',
    platePickerHint: 'Only records the plate type. Never confirms the plate clear.',
    platePickerClear: 'Clear selection',
    ams: 'AMS',
    amsUnit: (n) => `AMS ${n}`,
    amsHt: (n) => `HT ${n}`,
    humidity: (value) => `RH ${value}`,
    active: 'active',
    empty: 'Empty',
    noAms: 'No AMS reported.',
    externalShort: 'Ext',
    externalLabel: 'External spool',
    upNext: 'Up next',
    queueCount: (total) => `${total} queued`,
    noNextJob: 'No queued jobs.',
    startsAfterClear: 'starts after clearance',
    startsNow: 'starts next',
    waitingRelease: 'release in app',
    preflightBlocked: 'blocked',
    preflightPending: 'pre-flight pending',
    recheck: 'Re-check',
    rechecking: 'Checking',
    checkPrinterNozzle: 'Printer and nozzle match',
    checkPlate: (label) => `Plate: ${label}`,
    checkFilament: (material, slot) => `${material} in ${slot}`,
    moreItems: (n) => `+${n} more`,
    thisPrint: 'Last print',
    durationLabel: 'Duration',
    filamentLabel: 'Filament',
    resultLabel: 'Status',
    plateTypeLabel: 'Plate',
    unknownValue: '–',
    noKey: 'No panel token. Open this page through the server kiosk proxy.',
    refused: (origin) => `Request refused (${origin}).`,
    unsupported: (version) => `Snapshot version ${version} is not supported.`,
    actionFailed: 'Action failed.',
  },
  de: {
    title: 'Panel',
    plateButtonLabel: 'Platte',
    plateUnset: 'Nicht gewählt',
    lightLabel: 'Kammerlicht',
    close: 'Schließen',
    cancelAction: 'Abbrechen',
    dismiss: 'Schließen',
    states: {
      idle: 'frei',
      preparing: 'bereitet vor',
      printing: 'druckt',
      paused: 'pausiert',
      finished: 'fertig',
      failed: 'fehlgeschlagen',
      unknown: 'unbekannt',
    },
    feed: {
      connecting: 'verbinde',
      live: 'live',
      polling: 'abfrage',
      offline: 'offline',
    },
    source: {
      printer: 'drucker',
      simulation: 'sim',
      replay: 'replay',
    },
    plates: {
      clear: 'platte frei',
      occupied: 'platte belegt',
      unknown: 'platte unbekannt',
    },
    plateTypes: {
      textured_plate: 'Strukturierte PEI-Platte',
      hot_plate: 'Glatte PEI-Platte (High Temp)',
      supertack_plate: 'Cool Plate SuperTack',
      cool_plate: 'Cool Plate',
      textured_cool_plate: 'Strukturierte Cool Plate',
      eng_plate: 'Engineering Plate',
    },
    plateTypesShort: {
      textured_plate: 'Texturiertes PEI',
      hot_plate: 'Glattes PEI',
      supertack_plate: 'SuperTack',
      cool_plate: 'Cool Plate',
      textured_cool_plate: 'Strukt. Cool',
      eng_plate: 'Engineering',
    },
    jobStatus: {
      QUEUED: 'wartet',
      UPLOADING: 'lädt hoch',
      STARTING: 'startet',
      PRINTING: 'druckt',
      PAUSED: 'pausiert',
      COMPLETED: 'fertig',
      FAILED: 'fehlgeschlagen',
      CANCELLED: 'abgebrochen',
    },
    holdReasons: {
      upload_failed: 'upload fehlgeschlagen',
      preflight_blocked: 'vorabprüfung blockiert',
      mapping_changed: 'zuordnung geändert',
      start_refused: 'start abgelehnt',
    },
    waitReasons: {
      job_active: 'Ein Auftrag ist aktiv.',
      printer_offline: 'Drucker offline.',
      printer_busy: 'Drucker beschäftigt.',
      plate_unknown: 'Plattenstatus unbekannt.',
      plate_occupied: 'Platte belegt.',
      queue_empty: 'Warteschlange leer.',
      nothing_released: 'Aufträge warten in der App auf Freigabe.',
    },
    loadingTitle: 'Verbinde mit Bridge',
    loadingHint: 'Warte auf Druckerstatus.',
    offlineTitle: 'Drucker nicht erreichbar',
    offlineSince: (clock) => `Nicht erreichbar seit ${clock}.`,
    offlineNoSince: 'Keine Verbindung zum Drucker.',
    offlineHint: 'Steuerung und Plattenfreigabe bleiben gesperrt, bis der Drucker sich meldet.',
    idleTitle: 'Bereit',
    idleStartsSoon: (name) => `Startet gleich: ${name}`,
    doorOpen: 'tür offen',
    usbMissing: 'kein usb-stick',
    startedAt: (clock) => `Läuft seit ${clock}`,
    preparingLabel: 'Bereitet Druck vor',
    uploadingLabel: 'Lädt Datei auf Drucker',
    startingLabel: 'Startet Druck',
    pausedLabel: 'Druck pausiert',
    cancellingLabel: 'Bricht Druck ab',
    unnamedPrint: 'Aktiver Druck',
    plateNumber: (n) => `Platte ${n}`,
    remaining: 'Rest',
    finishAt: 'Fertig um',
    approxClock: (clock) => `ca. ${clock}`,
    layer: 'Schicht',
    nozzle: 'Düse',
    bed: 'Bett',
    chamber: 'Kammer',
    pause: 'Pausieren',
    resume: 'Fortsetzen',
    stop: 'Abbrechen',
    holdHint: 'gedrückt halten',
    stopping: 'Bricht ab',
    pausing: 'Pausiert',
    resuming: 'Setzt fort',
    plateClearTitle: 'Platte freigeben',
    plateFinishedAt: (clock) => `fertig ${clock}`,
    plateFailedAt: (clock) => `fehlgeschlagen ${clock}`,
    plateCancelledAt: (clock) => `abgebrochen ${clock}`,
    plateGuideFinished: (name) => `${name} abnehmen. Platte leer und sauber?`,
    plateGuideFailed: (name) => `${name}: Reste entfernen. Platte leer und sauber?`,
    plateGuideOccupied: 'Druck abnehmen. Platte leer und sauber?',
    plateGuideUnknown: 'Plattenstatus nach Bridge-Neustart unbekannt. Bett prüfen.',
    plateClearBtn: 'Platte ist frei',
    plateFailedBtn: 'Druck misslungen',
    plateConfirmTitle: 'Platte wirklich leer?',
    plateConfirmBody: 'Erst bestätigen, wenn das Druckbett leer und sauber ist.',
    plateConfirmBedWarm: (temp) => `Bett noch ${temp} °C.`,
    plateConfirmOutcomeLabel: 'Ergebnis',
    plateConfirmOutcomeGood: 'Gelungen',
    plateConfirmOutcomeBad: 'Misslungen',
    plateConfirmOutcomeNone: 'Ohne',
    plateConfirmStartsNext: (name) => `Startet sofort danach: ${name}`,
    plateConfirmSubmit: 'Ja, Platte ist frei',
    plateConfirmBusy: 'Bestätige',
    platePickerTitle: 'Platte auf dem Bett',
    platePickerHint: 'Ändert nur den Plattentyp. Bestätigt die Platte nicht als frei.',
    platePickerClear: 'Auswahl löschen',
    ams: 'AMS',
    amsUnit: (n) => `AMS ${n}`,
    amsHt: (n) => `HT ${n}`,
    humidity: (value) => `Feuchte ${value}`,
    active: 'aktiv',
    empty: 'Leer',
    noAms: 'Kein AMS gemeldet.',
    externalShort: 'Ext',
    externalLabel: 'Externe Spule',
    upNext: 'Als Nächstes',
    queueCount: (total) => `${total} in Warteschlange`,
    noNextJob: 'Keine weiteren Aufträge.',
    startsAfterClear: 'startet nach freigabe',
    startsNow: 'startet gleich',
    waitingRelease: 'in app freigeben',
    preflightBlocked: 'blockiert',
    preflightPending: 'prüfung ausstehend',
    recheck: 'Prüfen',
    rechecking: 'Prüfe',
    checkPrinterNozzle: 'Drucker und Düse passen',
    checkPlate: (label) => `Platte: ${label}`,
    checkFilament: (material, slot) => `${material} in ${slot}`,
    moreItems: (n) => `+${n} weitere`,
    thisPrint: 'Dieser Druck',
    durationLabel: 'Dauer',
    filamentLabel: 'Filament',
    resultLabel: 'Status',
    plateTypeLabel: 'Platte',
    unknownValue: '–',
    noKey: 'Kein Panel-Token. Diese Seite läuft über den Kiosk-Proxy auf dem Server.',
    refused: (origin) => `Anfrage abgelehnt (${origin}).`,
    unsupported: (version) => `Snapshot-Version ${version} wird nicht unterstützt.`,
    actionFailed: 'Aktion fehlgeschlagen.',
  },
};

/**
 * The language of the page: `?lang=en|de` if given, otherwise the first of the browser's languages that is English
 * or German, otherwise English.
 */
export function pickLanguage(search, languages) {
  const asked = new URLSearchParams(search).get('lang');
  if (asked === 'en' || asked === 'de') return asked;
  for (const language of languages ?? []) {
    const base = String(language).toLowerCase().split('-')[0];
    if (base === 'en' || base === 'de') return base;
  }
  return 'en';
}

/**
 * One message of the live WebSocket: `snapshot`, `heartbeat`, `ignored` for an unknown type, `invalid` otherwise.
 */
export function parseLiveMessage(text) {
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return { type: 'invalid' };
  }
  if (message === null || typeof message !== 'object' || typeof message.type !== 'string') {
    return { type: 'invalid' };
  }
  if (message.type === 'snapshot') {
    const snapshot = message.snapshot;
    return snapshot !== null && typeof snapshot === 'object'
      ? { type: 'snapshot', snapshot }
      : { type: 'invalid' };
  }
  if (message.type === 'heartbeat') return { type: 'heartbeat' };
  return { type: 'ignored' };
}

/** `ok` for a snapshot this page can read, `newer` for a later major version, `invalid` otherwise. */
export function checkVersion(snapshot) {
  const version = snapshot?.schema_version;
  if (!Number.isInteger(version)) return 'invalid';
  if (version === SNAPSHOT_VERSION) return 'ok';
  return version > SNAPSHOT_VERSION ? 'newer' : 'invalid';
}

/** Wait before reconnect attempt `attempt` (0 for the first): 1 s, 2 s, 4 s … at most 30 s. */
export function reconnectDelay(attempt) {
  const steps = Math.max(0, Math.min(Math.floor(attempt), 10));
  return Math.min(1000 * 2 ** steps, 30_000);
}

/** Minutes as `1 h 20 min`, `45 min`, `2 h`. */
export function formatDuration(minutes) {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** Seconds formatted as `1 h 20 min`, `12 min`, `< 1 min`. */
export function formatSeconds(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds > 0 && seconds < 60) return '< 1 min';
  return formatDuration(seconds / 60);
}

/** Grams formatted as `38 g` (whole grams above 10, 1 decimal below 10). */
export function formatGrams(grams, lang) {
  if (typeof grams !== 'number' || !Number.isFinite(grams) || grams < 0) return null;
  const digits = grams > 0 && grams < 10 ? 1 : 0;
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(grams)} g`;
}

/** A temperature as `219 / 220 °C`, or `25 °C` while heating is off; `null` for an unknown value. */
export function formatTemperature(temperature) {
  if (!temperature || typeof temperature.current !== 'number') return null;
  const current = Math.round(temperature.current);
  const target = typeof temperature.target === 'number' ? Math.round(temperature.target) : 0;
  return target > 0 ? `${current} / ${target} °C` : `${current} °C`;
}

/** A percentage as `64 %`. */
export function formatPercent(value, lang) {
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: 0 }).format(value)} %`;
}

/**
 * A point in time as a clock, `14:35`, with the date in front when it is not on the day of `now`: `20.12. 14:35`
 * (de), `12/20 14:35` (en). `null` for a missing or unreadable time.
 */
export function formatClock(value, now, lang, timeZone) {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  const options = { timeZone };
  const clock = new Intl.DateTimeFormat(lang, {
    ...options,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const day = new Intl.DateTimeFormat(lang, { ...options, day: '2-digit', month: '2-digit' });
  const sameDay =
    day.format(date) === day.format(now) && Math.abs(date.getTime() - now.getTime()) < 86_400_000;
  if (sameDay) return clock.format(date);
  const datePart = lang === 'de' ? `${day.format(date).replace(/\.$/, '')}.` : day.format(date);
  return `${datePart} ${clock.format(date)}`;
}

/** When the print is expected to end: the snapshot's time plus the printer's estimate. */
export function expectedEnd(generatedAt, remainingMinutes) {
  const at = Date.parse(generatedAt);
  if (Number.isNaN(at) || typeof remainingMinutes !== 'number') return null;
  return new Date(at + remainingMinutes * 60_000);
}

/**
 * The printer's name for a slot: A1 … A4 for the first AMS, B1 … for the second, HT1 … for AMS HT (`unitId >= 128`).
 */
export function slotLabel(unitId, slot) {
  if (unitId >= 128) return `HT${unitId - 127}`;
  const letter = unitId >= 0 && unitId < 26 ? String.fromCharCode(65 + unitId) : `${unitId + 1}-`;
  return `${letter}${slot + 1}`;
}

/** Label of an AMS unit header (`AMS 1`, `HT 1`, or just `AMS` when there is a single standard unit). */
export function unitLabel(unitId, totalUnits, t) {
  if (unitId >= 128) return t.amsHt(unitId - 127);
  if (totalUnits <= 1 && unitId === 0) return t.ams;
  return t.amsUnit(unitId + 1);
}

/** Maps an `ams_mapping2` entry `{ ams_id, slot_id }` to a slot label (`A1`, `HT1`, `Ext`) or `null` when unused. */
export function formatMappingTarget(entry, t) {
  if (!entry || typeof entry.ams_id !== 'number' || typeof entry.slot_id !== 'number') return null;
  if (entry.ams_id === 255 && entry.slot_id === 255) return null;
  if (entry.ams_id === 255) return t.externalShort;
  return slotLabel(entry.ams_id, entry.slot_id);
}

/** A colour of the snapshot (`#RRGGBB` or `#RRGGBBAA`) as CSS, or `null`; nothing else reaches a style. */
export function cssColor(hex) {
  return typeof hex === 'string' && /^#[0-9A-F]{6}([0-9A-F]{2})?$/i.test(hex) ? hex : null;
}

/** True when a valid `#RRGGBB[AA]` hex colour is very dark and needs a subtle light rim on dark surfaces. */
export function isDarkColor(hex) {
  const valid = cssColor(hex);
  if (!valid) return false;
  const r = parseInt(valid.slice(1, 3), 16);
  const g = parseInt(valid.slice(3, 5), 16);
  const b = parseInt(valid.slice(5, 7), 16);
  // Relative sRGB luminance proxy (0..255); below 58 blends into #1F2725 without a rim.
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 58;
}

/** Short printer display name from `firmware.modules` `ota.product` (e.g. `Bambu Lab P2S` -> `P2S`), fallback `bonzai`. */
export function printerDisplayName(snapshot) {
  const modules = snapshot?.firmware?.modules;
  if (Array.isArray(modules)) {
    const ota = modules.find(
      (m) => m && m.name === 'ota' && typeof m.product === 'string' && m.product.trim(),
    );
    if (ota) {
      const stripped = ota.product.trim().replace(/^Bambu\s+Lab\s+/i, '');
      return stripped || ota.product.trim();
    }
  }
  return 'bonzai';
}

/** Human-readable job title without the `.gcode.3mf` / `.3mf` suffix; adds plate number if `plate > 1`. */
export function jobDisplayName(job, t) {
  if (!job || typeof job.filename !== 'string') return t.unknownValue;
  const base =
    job.filename
      .replace(/\.gcode\.3mf$/i, '')
      .replace(/\.3mf$/i, '')
      .trim() || job.filename;
  if (typeof job.plate === 'number' && job.plate > 1) return `${base} · ${t.plateNumber(job.plate)}`;
  return base;
}

/** Active queue job (`UPLOADING`, `STARTING`, `PRINTING`, `PAUSED`), if any. */
export function selectActiveJob(queue) {
  const jobs = queue?.jobs;
  if (!Array.isArray(jobs)) return null;
  return jobs.find((job) => job && ACTIVE_JOB_STATUSES.has(job.status)) ?? null;
}

/** All `QUEUED` jobs sorted by `queue_position` ascending. */
export function selectQueuedJobs(queue) {
  const jobs = queue?.jobs;
  if (!Array.isArray(jobs)) return [];
  return jobs
    .filter((job) => job && job.status === 'QUEUED')
    .sort(
      (a, b) => (a.queue_position ?? Number.MAX_SAFE_INTEGER) - (b.queue_position ?? Number.MAX_SAFE_INTEGER),
    );
}

/**
 * The next job to surface on the panel: the first released job whose pre-flight passed (the one `decide()` will
 * start next), otherwise the first queued job in queue order, otherwise `null`.
 */
export function selectNextJob(queue) {
  const queued = selectQueuedJobs(queue);
  if (queued.length === 0) return null;
  return queued.find((job) => !job.on_hold && job.preflight === 'passed') ?? queued[0];
}

/** The queued job that will start immediately once the plate is confirmed clear, or `null`. */
export function willStartAfterConfirm(queue) {
  const queued = selectQueuedJobs(queue);
  return queued.find((job) => !job.on_hold && job.preflight === 'passed') ?? null;
}

/** The ended job referenced by `queue.plate.last_job_id`, or `null`. */
export function selectLastJob(queue) {
  const lastId = queue?.plate?.last_job_id;
  if (typeof lastId !== 'number' || !Array.isArray(queue?.jobs)) return null;
  return queue.jobs.find((job) => job && job.id === lastId) ?? null;
}

/**
 * Derives which primary screen the touch panel shows on the left card:
 * - `loading`: no snapshot received yet
 * - `offline`: printer unreachable or state `unknown`
 * - `printing`: printer is preparing/printing/paused, or a queue job is active (`UPLOADING`/`STARTING`/`PRINTING`/`PAUSED`)
 * - `plate_clearance`: printer is reachable and ready, no active job, and plate is `occupied` or `unknown`
 * - `idle`: printer is reachable and ready, no active job, and plate is `clear`
 */
export function derivePanelMode(snapshot, queue) {
  if (!snapshot) return 'loading';
  if (!snapshot.connection?.reachable || snapshot.state === 'unknown') return 'offline';
  const activeJob = selectActiveJob(queue);
  if (
    activeJob ||
    snapshot.state === 'preparing' ||
    snapshot.state === 'printing' ||
    snapshot.state === 'paused'
  ) {
    return 'printing';
  }
  const plateState = queue?.plate?.state ?? snapshot.plate?.state ?? 'unknown';
  return plateState === 'clear' ? 'idle' : 'plate_clearance';
}

/** Finds the currently active filament (AMS tray or external spool with `in_use === true`), or `null`. */
export function activeFilamentInfo(snapshot, t) {
  for (const unit of snapshot?.ams ?? []) {
    for (const tray of unit.trays ?? []) {
      if (tray.in_use) {
        return {
          slot: slotLabel(unit.id, tray.slot),
          material: tray.material ?? tray.name ?? null,
          colorHex: cssColor(tray.color_hex),
        };
      }
    }
  }
  if (snapshot?.external_spool?.in_use) {
    return {
      slot: t.externalShort,
      material: snapshot.external_spool.material ?? snapshot.external_spool.name ?? null,
      colorHex: cssColor(snapshot.external_spool.color_hex),
    };
  }
  return null;
}

/** Actual duration of an ended job in seconds (`finished_at - started_at`), falling back to `estimated_time_s`. */
export function actualPrintDurationSeconds(job) {
  if (!job) return null;
  if (typeof job.started_at === 'string' && typeof job.finished_at === 'string') {
    const start = Date.parse(job.started_at);
    const end = Date.parse(job.finished_at);
    if (!Number.isNaN(start) && !Number.isNaN(end) && end > start) {
      return Math.round((end - start) / 1000);
    }
  }
  return typeof job.estimated_time_s === 'number' ? job.estimated_time_s : null;
}

/**
 * Primary and secondary text lines for an occupied AMS slot tile so long filament names never clip the remaining
 * percentage.
 */
export function slotDisplayLines(tray, t, lang) {
  const title = tray?.name || tray?.material || t.unknownValue;
  const subParts = [];
  if (typeof tray?.remain_percent === 'number') {
    subParts.push(formatPercent(tray.remain_percent, lang));
  }
  if (tray?.material && tray?.name && !tray.name.toLowerCase().includes(tray.material.toLowerCase())) {
    subParts.push(tray.material);
  }
  return {
    title,
    sub: subParts.length > 0 ? subParts.join(' · ') : null,
    low: typeof tray?.remain_percent === 'number' && tray.remain_percent <= 20,
  };
}

/** Readable name for a canonical plate type (or raw string if unknown, or fallback if null). */
export function plateTypeName(type, t, short = false) {
  if (!type) return null;
  const map = short ? t.plateTypesShort : t.plateTypes;
  return Object.hasOwn(map, type) ? map[type] : type;
}

/**
 * Compact checklist items for the Next Job card in plate-clearance mode:
 * each item is `{ tone: 'pass' | 'warn' | 'fail', text: string, colorHex?: string | null }`.
 */
export function summarizePreflightChecks(job, plateType, t) {
  if (!job) return [];
  const result = job.preflight_result;
  if (!result) return [];

  if (result.status === 'blocked') {
    const blockers = Array.isArray(result.blockers) ? result.blockers : [];
    const items = blockers.slice(0, 3).map((b) => ({
      tone: 'fail',
      text: b.message || b.code,
      colorHex: null,
    }));
    if (blockers.length > 3) {
      items.push({ tone: 'fail', text: t.moreItems(blockers.length - 3), colorHex: null });
    }
    return items;
  }

  const items = [{ tone: 'pass', text: t.checkPrinterNozzle, colorHex: null }];
  const resolvedPlate = plateTypeName(job.plate_type ?? plateType, t, true);
  if (resolvedPlate) {
    items.push({ tone: 'pass', text: t.checkPlate(resolvedPlate), colorHex: null });
  }

  const mapping = result.print_mapping?.ams_mapping2;
  const filaments = Array.isArray(job.filaments) ? job.filaments : [];
  if (Array.isArray(mapping) && filaments.length > 0) {
    const mapped = [];
    for (let i = 0; i < filaments.length; i += 1) {
      const f = filaments[i];
      const slot = formatMappingTarget(mapping[i], t);
      if (!f || !slot) continue;
      mapped.push({
        tone: 'pass',
        text: t.checkFilament(f.type || t.unknownValue, slot),
        colorHex: cssColor(f.color_hex),
      });
    }
    if (mapped.length > 0) {
      items.push(...mapped.slice(0, 2));
      if (mapped.length > 2)
        items.push({ tone: 'pass', text: t.moreItems(mapped.length - 2), colorHex: null });
    }
  }

  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  if (warnings.length > 0) {
    items.push({ tone: 'warn', text: warnings[0].message || warnings[0].code, colorHex: null });
  }
  return items;
}
