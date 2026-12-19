// The pure part of the device page (/device): texts, language, formatting, the messages of the live API, the
// reconnect delay and the decisions of the camera's recovery. No DOM and no network, so that Vitest can import it (test/device-logic.test.ts). Types for the
// tests in logic.d.ts next to it; keep the two together.

/** The major version of the printer snapshot this page reads (`schema_version` of `GET /api/printer`). */
export const SNAPSHOT_VERSION = 1;

/** Without any message for this long, the live WebSocket counts as dead (the bridge sends a heartbeat every 30 s). */
export const SILENCE_MS = 60_000;

/** No new camera frame for this long while it plays: the stream is dead, whatever the socket says. */
export const CAMERA_STALL_MS = 10_000;

/** No first frame this long after a start (ticket, socket, negotiation, decoder): the start failed. */
export const CAMERA_START_MS = 20_000;

/**
 * Short texts: titles and labels in sentence case (design variant A, docs/DESIGN.md), states and facts as lowercase
 * fragments, facts separated by " · ".
 */
export const TEXTS = {
  en: {
    title: 'Printer',
    camera: 'Camera',
    status: 'Status',
    temperatures: 'Temperatures',
    printer: 'Printer',
    ams: 'AMS',
    external: 'External spool',
    states: {
      idle: 'idle',
      preparing: 'preparing',
      printing: 'printing',
      paused: 'paused',
      finished: 'done',
      failed: 'failed',
      unknown: 'unknown',
    },
    feed: { connecting: 'connecting', live: 'live', polling: 'polling', offline: 'offline' },
    cam: {
      connecting: 'connecting',
      live: 'live',
      off: 'camera off',
      away: 'camera unreachable',
      busy: 'too many viewers',
      offline: 'offline',
    },
    noJob: 'no print',
    layer: (current, total) => `layer ${current}/${total}`,
    left: (duration) => `${duration} left`,
    end: (clock) => `end ${clock}`,
    nozzle: 'Nozzle',
    bed: 'Bed',
    chamber: 'Chamber',
    connection: 'Connection',
    reachableSince: (clock) => `reachable since ${clock}`,
    unreachableSince: (clock) => `unreachable since ${clock}`,
    reachable: 'reachable',
    unreachable: 'unreachable',
    door: 'Door',
    doorOpen: 'open',
    doorClosed: 'closed',
    usb: 'USB stick',
    usbIn: 'in',
    usbFree: (free) => `${free} free`,
    usbNone: 'none',
    plate: 'Plate',
    plates: { clear: 'clear', occupied: 'occupied', unknown: 'unknown' },
    firmware: 'Firmware',
    humidity: (value) => `${value} rh`,
    empty: 'empty',
    inUse: 'in use',
    remain: (value) => `${value} left`,
    noAms: 'no AMS',
    source: { printer: 'printer', simulation: 'simulation', replay: 'replay' },
    updated: (clock) => `Updated ${clock}`,
    unknownValue: '–',
    noKey:
      "No key. This page belongs in OrcaSlicer's Device tab, with the bridge's slicer key as the API key of the printer preset.",
    refused: (origin) => `Refused. Add ${origin} to APP_ORIGINS of the bridge.`,
    unsupported: (version) => `Snapshot version ${version} is not supported. Reload the page.`,
  },
  de: {
    title: 'Drucker',
    camera: 'Kamera',
    status: 'Status',
    temperatures: 'Temperaturen',
    printer: 'Drucker',
    ams: 'AMS',
    external: 'Externe Spule',
    states: {
      idle: 'frei',
      preparing: 'bereitet vor',
      printing: 'druckt',
      paused: 'pausiert',
      finished: 'fertig',
      failed: 'fehlgeschlagen',
      unknown: 'unbekannt',
    },
    feed: { connecting: 'verbinde', live: 'live', polling: 'abfrage', offline: 'offline' },
    cam: {
      connecting: 'verbinde',
      live: 'live',
      off: 'kamera aus',
      away: 'kamera nicht erreichbar',
      busy: 'zu viele zuschauer',
      offline: 'offline',
    },
    noJob: 'kein druck',
    layer: (current, total) => `schicht ${current}/${total}`,
    left: (duration) => `noch ${duration}`,
    end: (clock) => `ende ${clock}`,
    nozzle: 'Düse',
    bed: 'Bett',
    chamber: 'Kammer',
    connection: 'Verbindung',
    reachableSince: (clock) => `erreichbar seit ${clock}`,
    unreachableSince: (clock) => `nicht erreichbar seit ${clock}`,
    reachable: 'erreichbar',
    unreachable: 'nicht erreichbar',
    door: 'Tür',
    doorOpen: 'offen',
    doorClosed: 'zu',
    usb: 'USB-Stick',
    usbIn: 'steckt',
    usbFree: (free) => `${free} frei`,
    usbNone: 'keiner',
    plate: 'Platte',
    plates: { clear: 'frei', occupied: 'belegt', unknown: 'unbekannt' },
    firmware: 'Firmware',
    humidity: (value) => `${value} rF`,
    empty: 'leer',
    inUse: 'aktiv',
    remain: (value) => `${value} übrig`,
    noAms: 'kein AMS',
    source: { printer: 'drucker', simulation: 'simulation', replay: 'aufzeichnung' },
    updated: (clock) => `Stand ${clock}`,
    unknownValue: '–',
    noKey:
      'Kein Schlüssel. Diese Seite gehört in den Geräte-Tab von OrcaSlicer, mit dem Slicer-Schlüssel der Bridge als API-Schlüssel im Druckerprofil.',
    refused: (origin) => `Abgelehnt. ${origin} in APP_ORIGINS der Bridge eintragen.`,
    unsupported: (version) => `Snapshot-Version ${version} wird nicht unterstützt. Seite neu laden.`,
  },
};

/**
 * The language of the page: `?lang=en|de` if given, otherwise the first of the browser's languages that is English
 * or German (WebView2 sends the system's), otherwise English.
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
 * The colour theme of the page, `light` or `dark`: `?theme=light|dark` in the URL wins (the owner sets it in
 * OrcaSlicer's printer connection to match OrcaSlicer's own theme); next the `data-orca-theme` attribute of the
 * root element, should OrcaSlicer ever set it for a remote page (it does so only on its own `file:` pages today);
 * otherwise the system setting (`prefers-color-scheme`), which WebView2 takes from Windows. A value that is
 * neither `light` nor `dark` counts as not given.
 */
export function pickTheme(search, orcaTheme, prefersDark) {
  const asked = new URLSearchParams(search).get('theme');
  if (asked === 'light' || asked === 'dark') return asked;
  if (orcaTheme === 'light' || orcaTheme === 'dark') return orcaTheme;
  return prefersDark ? 'dark' : 'light';
}

/**
 * One message of the live WebSocket: `snapshot` with its snapshot, `heartbeat`, `ignored` for a type this page does
 * not know (the API may add types), `invalid` for anything that is not such a message.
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

/** Bytes as `12.3 GB` (en) or `12,3 GB` (de), decimal units as a stick's label has them. */
export function formatBytes(bytes, lang) {
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value)} ${units[unit]}`;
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

/** The printer's name for a slot: A1 … A4 for the first AMS, B1 … for the second. */
export function slotLabel(unitId, slot) {
  const letter = unitId >= 0 && unitId < 26 ? String.fromCharCode(65 + unitId) : `${unitId + 1}-`;
  return `${letter}${slot + 1}`;
}

/** A colour of the snapshot (`#RRGGBB` or `#RRGGBBAA`) as CSS, or `null`; nothing else reaches a style. */
export function cssColor(hex) {
  return typeof hex === 'string' && /^#[0-9A-F]{6}([0-9A-F]{2})?$/i.test(hex) ? hex : null;
}

/**
 * Wait before the next look at the camera after `failures` failed ones in a row (none since the last frame): 15 s,
 * then 22.5 s, then 30 s at most, with up to 2 s of jitter either way so that several pages do not knock together;
 * never below 15 s or above 30 s. `random` is a number in [0, 1).
 */
export function cameraRetryDelay(failures, random = Math.random) {
  const steps = Math.max(0, Math.min(Math.floor(failures) || 0, 10));
  const base = Math.min(15_000 * 1.5 ** steps, 30_000);
  const jitter = (Math.min(1, Math.max(0, random())) * 2 - 1) * 2_000;
  return Math.round(Math.min(30_000, Math.max(15_000, base + jitter)));
}

/** Whether the printer answers, from a snapshot's `connection`: `true`, `false`, or `null` when it does not say. */
export function printerReachability(snapshot) {
  const reachable = snapshot?.connection?.reachable;
  return typeof reachable === 'boolean' ? reachable : null;
}

/**
 * Whether the camera has stalled: `phase` `starting` (no frame yet) allows `CAMERA_START_MS` from `progressAt`,
 * `playing` allows `CAMERA_STALL_MS` since the last new frame. Times in ms; any other phase never stalls.
 */
export function cameraStalled(phase, now, progressAt) {
  if (phase === 'starting') return now - progressAt > CAMERA_START_MS;
  if (phase === 'playing') return now - progressAt > CAMERA_STALL_MS;
  return false;
}

/**
 * What to do with the camera. `playing`: a player is meant to run; `available`: what `GET /api/camera` said last
 * (`null` not asked yet); `printerReachable`: `true`, `false` or `null` (unknown, which never blocks); `stalled`:
 * `cameraStalled()`.
 * - `keep`: let it play.
 * - `teardown`: close the player (socket, decoder) and look again later: the printer is gone or the stream stalled.
 * - `start`: open the player now.
 * - `wait`: nothing to open yet; look again later, or at once when the printer feed sees the printer come back.
 */
export function cameraAction({ playing, available, printerReachable, stalled }) {
  if (playing) return printerReachable === false || stalled ? 'teardown' : 'keep';
  if (available !== true || printerReachable === false) return 'wait';
  return 'start';
}

/**
 * The state word of a camera that is not playing, a key of `TEXTS[lang].cam`: `offline` when the bridge did not
 * answer, `off` when there is no camera or the printer is off, otherwise `away` (the printer is there, the picture
 * is not).
 */
export function cameraIdleWord({ requestFailed, available, printerReachable }) {
  if (requestFailed) return 'offline';
  if (available === false || printerReachable === false) return 'off';
  return 'away';
}
