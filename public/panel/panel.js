// The touch panel (/panel) for the server's 8-inch display (AP-45, OrcaSlicer dark look).
//
// Loaded through the kiosk loopback proxy (deploy/ansible/roles/kiosk/files/proxy.mjs), which injects the panel
// token as X-API-Key on /api/* requests and rewrites Origin/Host to loopback. The page never sees or stores a token.
//
// Layout focus:
//   - Left column: AMS management (full-width slots with remaining fill bars, slot detail modal, external spool).
//     Spools in the slots (AP-33): each slot shows the assigned spool of the bridge's copy (`GET /api/slots`, live
//     `slots` messages); the slot details assign a spool through a touch picker (`PUT /api/slots/…`), link an
//     unknown Bambu spool (`POST /api/spools/{id}/link`) and remove an assignment after a confirm step (`DELETE`).
//   - Right column: Print queue & plate clearance gate (compact active-print bar when printing, prominent 2-step
//     plate clearance gate when needed, full list of queued jobs with thumbnails, badges, filament chips, blockers
//     and per-job pre-flight re-check). The panel runs the queue: a passed job on hold starts or is released from
//     its card (`POST /api/jobs/{id}/release`, the bridge's pre-flight decides), the job details hold, move,
//     re-check and delete it (after a confirm step), and the history of ended jobs queues one again
//     (`POST /api/jobs/{id}/requeue`). Releasing never confirms the plate: the bridge starts a released job only
//     once the plate is clear.
//   - The printer's smart plug (AP-44; `GET /api/plug`, live `plug` messages): while the plug is off the queue
//     column says "Printer is off" with "Switch the printer on" (a hold of 2 s, `POST /api/plug/switch`), then "starting"
//     until the printer's first report – no "unreachable" alarm meanwhile. The top bar's last button, at the very
//     right, shows the power; a tap opens the plug sheet, which switches the printer off on a hold of 2 s (10 s as
//     the emergency stop while it prints), disabled with the reason whenever the bridge would refuse the off.
//   - The top bar names the printer without its state (the queue column shows that) and carries the plate type,
//     the chamber light and the plug; the AMS card's head has a refresh button for the spool copy
//     (`POST /api/app-access/refresh`).
//
// Display idle standby & low-power sleep:
//   - Follows `bruno-kiosk-idle.service` via SSE (`GET /kiosk/events` on the kiosk loopback proxy):
//       * `standby` (printer reachable, idle past dim+off): shows the full-screen standby image (`/kiosk/standby`,
//         fallback black) while dimmed to ~10 %, pauses UI rendering and queue polling, and absorbs the wake tap.
//       * `off` (printer unreachable, idle past dim+off, or standby past its time limit): hides the panel UI and
//         standby overlay (pure black, no static image) and pauses polling so Chromium uses minimal CPU/GPU while
//         HDMI is disabled.
//     When opened directly without the kiosk proxy, falls back to the client-side timer (`?dim=&off=`).

import {
  absorbUntil,
  BUILD_CHECK_MS,
  actualPrintDurationSeconds,
  cardAction,
  checkVersion,
  createTapGuard,
  cssColor,
  derivePanelMode,
  describePrintWarning,
  expectedEnd,
  EXTERNAL_AMS_ID,
  extruderLoaded,
  EXTERNAL_TRAY_ID,
  failureReasonText,
  filterCandidates,
  findSlot,
  formatClock,
  formatDuration,
  formatElapsed,
  formatGrams,
  formatPercent,
  formatSeconds,
  HISTORY_LIMIT,
  HOLD_CANCEL_MS,
  holdProgress,
  holdReasonText,
  isDarkColor,
  JOB_ACTION_TIMEOUT_MS,
  jobActionFailure,
  jobAnswerTarget,
  jobDisplayName,
  jobFilamentChips,
  kProfileLabel,
  kProfileOutcome,
  layoutChanged,
  layoutKey,
  materialChips,
  moveOptions,
  pageBuildFromHtml,
  parseLiveMessage,
  pickIdleTimeouts,
  pickLanguage,
  PLATE_HOLD_MS,
  PLATE_TYPES,
  plateConfirmOutcome,
  plateHoldBlock,
  plugOffBlock,
  plugOffHold,
  plugOffHoldMs,
  plugSwitchFailure,
  plugReading,
  plugSheet,
  plugWentOn,
  PLUG_HOLD_MS,
  holdHintText,
  plugOnBlock,
  powerOffView,
  powerReasonText,
  printerPower,
  streamLossView,
  plateTypeName,
  preflightKey,
  preflightWarnings,
  printActive,
  printerDisplayName,
  recheckKey,
  reconnectDelay,
  releaseAction,
  releaseReasonText,
  releaseBody,
  powerOffAfterView,
  releaseRefusal,
  refusedReleaseJob,
  runoutRefusal,
  runoutLines,
  RELEASE_REFUSED_INERT_MS,
  releaseInert,
  jobRetry,
  canRequeue,
  stageWord,
  firmwareWord,
  slotFreshness,
  amsHeadWord,
  amsRefreshEnabled,
  isAwaitingSlots,
  withJob,
  RELOAD_RECHECK_MS,
  reloadDecision,
  reloadAsleepState,
  rereadOutcome,
  selectActiveJob,
  selectHistoryJobs,
  selectLastJob,
  selectQueuedJobs,
  SILENCE_MS,
  slotActions,
  slotDisplayLines,
  slotCode,
  slotFeederActions,
  slotLabel,
  slotReasonText,
  slotSpoolView,
  SPOOL_PAGE_LIMIT,
  spoolCandidates,
  spoolFill,
  SELF_WAKE_ABSORB_MS,
  startOutlook,
  summarizePreflightChecks,
  TAP_ABSORB_MS,
  TEXTS,
  unitLabel,
  validBuild,
  WARM_BED_C,
  willStartAfterConfirm,
  wokeByItself,
} from './logic.js';

const POLL_MS = 5_000;
const QUEUE_REFRESH_MS = 10_000;
const APP_ACCESS_REFRESH_MS = 60_000;
const BANNER_AUTO_MS = 8_000;
const WAKE_ABSORB_MS = 320;
/**
 * After the inputs of the bridge's automatic re-check changed (plate type, nozzle, trays), the queue is read once more
 * when the re-check has run (0.5 s debounce).
 */
const RECHECK_SETTLE_MS = 1_500;
/** The time limit of the queue read that follows a failed job action. */
const QUEUE_AFTER_FAILURE_MS = 5_000;
/** The least time the AMS head shows `[loading]` after a refresh tap, so that a quick answer is still seen. */
const AMS_REFRESH_MIN_MS = 600;

const lang = pickLanguage(location.search, navigator.languages);
const idleConfig = pickIdleTimeouts(location.search);
const t = TEXTS[lang];
document.documentElement.lang = lang;
document.title = `bruno · ${t.title}`;
for (const element of document.querySelectorAll('[data-t]')) {
  element.textContent = t[element.dataset.t];
}
for (const element of document.querySelectorAll('[data-t-power]')) {
  element.textContent = t.power[element.dataset.tPower];
}
for (const element of document.querySelectorAll('[data-t-plug]')) {
  element.textContent = t.plug[element.dataset.tPlug];
}

const $ = (id) => document.getElementById(id);
$('btn-light').setAttribute('aria-label', t.lightLabel);
$('btn-ams-refresh').setAttribute('aria-label', t.amsRefreshLabel);
$('wake-shield').setAttribute('aria-label', t.wakeShieldLabel);
$('plate-clear-label').textContent = t.plateClearBtn;
$('plate-failed-label').textContent = t.plateFailedBtn;
$('plate-clear-hint').textContent = holdHintText(PLATE_HOLD_MS, t, lang);
$('plate-failed-hint').textContent = holdHintText(PLATE_HOLD_MS, t, lang);
$('power-on-label').textContent = t.power.switchOn;
$('power-on-hint').textContent = holdHintText(PLUG_HOLD_MS, t, lang);
$('power-off-label').textContent = t.plug.switchOff;
$('power-off-hold-hint').textContent = holdHintText(PLUG_HOLD_MS, t, lang);

/**
 * A refused or failed HTTP request; `status` 0 when the bridge could not be reached. `details` are the error's
 * `details` (a refused release names its blockers there), or `null`.
 */
class RequestError extends Error {
  constructor(status, message = null, details = null, job = null, runout = null) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.apiMessage = message;
    this.details = details;
    /** The job a refused release carries as it is now (`ReleaseConflict.job`), or `null`. */
    this.job = job;
    /** The spools a release refused for the run-out prompt names (`ReleaseConflict.runout`), or `null`. */
    this.runout = runout;
  }
}

async function apiRequest(path, init = {}) {
  const headers = {
    Accept: 'application/json',
    'Accept-Language': lang,
    ...(init.headers ?? {}),
  };
  let res;
  try {
    res = await fetch(path, { ...init, cache: 'no-store', headers });
  } catch {
    throw new RequestError(0);
  }
  if (!res.ok) {
    let message = null;
    let details = null;
    let job = null;
    let runout = null;
    try {
      const body = await res.json();
      if (typeof body?.error?.message === 'string') message = body.error.message;
      if (Array.isArray(body?.error?.details)) details = body.error.details;
      if (body?.job !== null && typeof body?.job === 'object') job = body.job;
      if (Array.isArray(body?.runout)) runout = body.runout;
    } catch {
      // Non-JSON error body (e.g. proxy 502).
    }
    throw new RequestError(res.status, message, details, job, runout);
  }
  if (res.status === 204) return null;
  return res.json();
}

/** `extra` adds request options, e.g. `{ signal }` for a job action's time limit. */
async function apiPost(path, body = undefined, extra = {}) {
  const init = { ...extra, method: 'POST' };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  return apiRequest(path, init);
}

async function apiDelete(path, extra = {}) {
  return apiRequest(path, { ...extra, method: 'DELETE' });
}

/** A signal that aborts after `ms`, or `undefined` where the browser has no `AbortSignal.timeout`. */
function timeLimit(ms) {
  return typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

async function apiPut(path, body) {
  return apiRequest(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function fetchTicket(path) {
  const { ticket } = await apiPost(`${path}/ticket`);
  clearNotice('refused');
  return ticket;
}

function socketUrl(path, ticket) {
  const url = new URL(path, location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({ ticket }).toString();
  return url.href;
}

const own = (object, key) =>
  object && typeof key === 'string' && Object.hasOwn(object, key) ? object[key] : undefined;

const dash = (value) => value ?? t.unknownValue;
const clock = (value) => formatClock(value, new Date(), lang);

function setLed(element, text, tone, live = false) {
  element.textContent = text;
  element.className = text ? `led ${tone}${live ? ' live' : ''}` : 'led';
}

// --- state ----------------------------------------------------------------------------------------------------

let stopped = false;
let latestSnapshot = null;
let latestQueue = null;
let selectedAmsUnitId = null;
let lastQueueKey = '';
let lastRecheckKey = null;
let recheckReadTimer = 0;

const busy = {
  light: false,
  pauseResume: false,
  ignore: false,
  cancel: false,
  plateType: false,
  plateDetect: false,
  plateConfirm: false,
  /** Which gate button confirms: `clear` or `failed`. */
  plateConfirmKind: null,
  recheckJobId: null,
  slot: false,
  /** A refresh of the spool copy from the AMS card's head under way. */
  amsRefresh: false,
  /** A switch of the plug under way: `on` or `off`; `null` when none. */
  plug: null,
  /**
   * The job action under way: `{ id, action, controller, timedOut }` (`start`, `release`, `hold`, `up`, `down`,
   * `requeue`, `delete`); `null` again once it answered, timed out or was given up by closing its details.
   */
  job: null,
};

let platePickerOpen = false;
/** The job object the open details were drawn from: a release from there names what they showed. */
let shownDetailsJob = null;
/**
 * Until when (`performance.now()`) Start and Release are inert: a refused release brought the job as it is now, and
 * its new mapping or warning is read before a tap can release it (`RELEASE_REFUSED_INERT_MS`).
 */
let releaseInertUntil = 0;
const releaseHeldBack = () => releaseInert(releaseInertUntil, performance.now());
/** The printer's smart plug as `GET /api/plug` and the live `plug` message tell it (AP-44); `null` without one. */
let latestPlug = null;
/** Whether the plug's status was read once (until then an unreachable printer shows the loading view, no alarm). */
let plugLoaded = false;
/** When the panel saw the plug go on (`Date.now()`), for the "starting" view; `null` when it did not. */
let plugOnSinceMs = null;
let plugSheetOpen = false;
/** The bridge's text of the last switch that failed, shown in the plug sheet or the off view; `null` when none. */
let plugFailure = null;
/** The change of a job's "Power off after the print" under way: `{ jobId, value }`, or `null`. */
let powerOffWork = null;
/** The slot whose details are open: `{ amsId, trayId }` (the external holder 255/254), or `null`. */
let inspectedSlot = null;

// Spools in the slots (AP-33).
/** The list of `GET /api/slots` or the last live `slots` message; `null` until the first arrives. */
let latestSlots = null;
/** `false` once the bridge answered that it has no slot assignment (503). */
let slotsAvailable = true;
/** Whether the slot list is the printer's now (`slotFreshness`): a list that is not stays shown, marked, without the AMS actions. */
let slotsFreshness = slotFreshness(null);
/** `GET /api/app-access`; `null` while unknown. */
let appAccess = null;
/** The K profile the panel saw when it assigned a spool, by slot: `{ cali_idx, name }` (the list has no names). */
const knownKProfiles = new Map();
/**
 * What the slot details show instead of the facts: `null` (the facts), `{ kind: 'confirm-release' }`,
 * `{ kind: 'progress' | 'result' | 'error', action: 'assign' | 'link' | 'release' | 'check' | 'reread', spool,
 * kProfile?, message?, startedMs?, slot? }` (`startedMs` for the elapsed time of a re-read, `slot` its answer).
 */
let slotWork = null;
/** A line for the inspected slot after a change the panel did not ask for (a live `released` event). */
let slotNote = null;
/** The open spool picker: `{ mode, amsId, trayId, spools, loading, error, material, selectedId }`, or `null`. */
let picker = null;
const slotKey = (amsId, trayId) => `${amsId}/${trayId}`;
let inspectedJobId = null;
/** What the queue card shows: `queue` (the waiting jobs) or `history` (the ended ones). */
let queueView = 'queue';
/** The scroll position of each view, kept while the other one is shown. */
const viewScroll = { queue: 0, history: 0 };
/**
 * What the job details show instead of the details: `{ kind: 'confirm-delete' }`, the run-out prompt
 * `{ kind: 'confirm-runout', action, runout, shownJob }` (a release the bridge refused until the person confirms that a
 * spool will likely run out; "Release anyway" sends it again acknowledged) or
 * `{ kind: 'error', action, message, shownJob, acknowledgeRunout }` (`shownJob`: the job as it was shown when the
 * failed run started; "Try again" sends that, `jobRetry`).
 */
let jobWork = null;
/**
 * A refused release shown in the job details: `{ jobId, kind: 'blocked' | 'mapping_changed', message, blockers,
 * preflight }`; `preflight` is the job's `preflightKey` it was shown with: a re-check with another result clears it.
 */
let jobNotice = null;
/** A job queued again from the history, marked in the queue for a few seconds: `{ id, until }`, or `null`. */
let freshJob = null;
const FRESH_JOB_MS = 6_000;

// --- standby lockscreen & low-power sleep (synced with bruno-kiosk-idle via proxy SSE) -----------------------

let offTimer = 0;
let wakeReleaseTimer = 0;
let shieldActive = false;
let kioskIdleManaged = false;
/** The kiosk helper has reported the display's state at least once: the page runs at the kiosk, not on a desk. */
let kioskHelperSeen = false;
/** The kiosk display's power state from `bruno-kiosk-idle` (`active`, `dimmed`, `standby`, `off`). */
let kioskPowerState = 'active';
const isSleeping = () => document.body.classList.contains('is-sleeping');

// Preload optional standby image from the kiosk proxy (404 when not installed -> image stays hidden cleanly).
const standbyImg = $('standby-img');
standbyImg.addEventListener('load', () => {
  standbyImg.hidden = false;
});
standbyImg.addEventListener('error', () => {
  standbyImg.hidden = true;
});
standbyImg.src = '/kiosk/standby';

function wakeUiFromSleep(absorbMs = WAKE_ABSORB_MS) {
  const wasSleeping = isSleeping();
  if (!wasSleeping) return;
  document.body.classList.remove('is-sleeping');
  // A finger that is down while the page appears (the black screen woke under it) lifts onto the page: its click
  // goes nowhere, and taps are swallowed for a moment. From the standby image the shield has taken the touch already.
  tapGuard.layoutChanged();
  absorbTaps(absorbMs);
  renderAll();
  void refreshQueue();
}

/** Covers the page with the standby shield: the next touch only takes it away (`dismissWakeShield`). */
function coverWithShield() {
  // A window of swallowed taps that is still running must not take the standby shield away when it ends.
  clearTimeout(wakeReleaseTimer);
  shieldActive = true;
  const shield = $('wake-shield');
  shield.classList.remove('is-waking');
  shield.hidden = false;
  document.body.classList.add('is-sleeping');
}

function applyKioskPowerState(nextState) {
  if (nextState !== 'active' && nextState !== 'dimmed' && nextState !== 'standby' && nextState !== 'off') {
    return;
  }
  kioskIdleManaged = true;
  kioskHelperSeen = true;
  const previousPowerState = kioskPowerState;
  kioskPowerState = nextState;
  clearTimeout(offTimer);
  const shield = $('wake-shield');

  if (nextState === 'standby') {
    coverWithShield();
    return;
  }

  if (nextState === 'off') {
    clearTimeout(wakeReleaseTimer);
    shieldActive = false;
    shield.classList.remove('is-waking');
    shield.hidden = true;
    document.body.classList.add('is-sleeping');
    return;
  }

  // `active` or `dimmed`: restore the live UI immediately, but keep `.is-waking` running if a standby tap is
  // currently absorbing its synthetic click for WAKE_ABSORB_MS.
  if (shieldActive && !shield.classList.contains('is-waking')) {
    clearTimeout(wakeReleaseTimer);
    shieldActive = false;
    shield.hidden = true;
  }
  // Out of `standby` or `off` without a touch on this page's shield (a wake event, or a touch on the black screen):
  // the picture may follow the page a moment later, so taps are swallowed for longer (`wokeByItself`).
  wakeUiFromSleep(wokeByItself(previousPowerState) ? SELF_WAKE_ABSORB_MS : WAKE_ABSORB_MS);
}

function connectKioskEvents() {
  if (typeof EventSource !== 'function') return;
  const source = new EventSource('/kiosk/events');
  source.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data);
      applyKioskPowerState(payload?.state);
    } catch {
      // Ignore malformed events.
    }
  };
  source.onerror = () => {
    // Non-SSE response (e.g. 404 when opened directly on the bridge without the kiosk proxy): stop cleanly and
    // keep the client-side fallback timer active. A stream that was there and broke (the browser tries again on its
    // own): treat the display as awake until it is back.
    if (source.readyState === EventSource.CLOSED) source.close();
    kioskStreamLost();
  };
}

/**
 * The kiosk helper's state stream is gone (`streamLossView`), and its own idle timer takes over until the stream is
 * back (its first message names the state again). A display that was `off` or in `standby` may still be dark – only
 * the helper switches it on – so the page stays behind the standby shield: the first touch only reveals it, and
 * after that it works, the plate hold included, so a stopped helper never locks the plate. A display that was
 * `active` or `dimmed` is read by someone: the page treats it as awake, a press on the gate holds.
 */
function kioskStreamLost() {
  if (!kioskIdleManaged) return;
  kioskIdleManaged = false;
  clearTimeout(offTimer);
  if (streamLossView(kioskPowerState) === 'shield') {
    coverWithShield();
    return;
  }
  kioskPowerState = 'active';
  if (isSleeping() && !shieldActive) wakeUiFromSleep();
  scheduleWakeShield();
}

function scheduleWakeShield() {
  clearTimeout(offTimer);
  if (kioskIdleManaged) return;
  const totalOffSeconds = idleConfig.offSeconds > 0 ? idleConfig.dimSeconds + idleConfig.offSeconds : 0;
  if (totalOffSeconds <= 0) return;
  offTimer = setTimeout(() => {
    if (!kioskIdleManaged) coverWithShield();
  }, totalOffSeconds * 1000);
}

function noteTouchActivity() {
  if (shieldActive || kioskIdleManaged) return;
  scheduleWakeShield();
}

// --- swallowing taps: after a wake and after the layout changed ----------------------------------------------
//
// One mechanism for both: the wake shield stays over the page, transparent (`.is-waking`), and takes every tap until
// the window ends. After a wake for WAKE_ABSORB_MS, so that the wake tap's synthetic click hits nothing; after the
// layout under the finger changed for TAP_ABSORB_MS (`noteLayout`), so that the second tap of a double tap never
// reaches what moved into its place (a card's Start behind a closed sheet, the confirm of a delete).

let absorbUntilMs = 0;

function absorbTaps(ms) {
  const shield = $('wake-shield');
  // Asleep: the opaque shield takes the tap itself and wakes the page.
  if (!shield.hidden && !shield.classList.contains('is-waking')) return;
  const now = performance.now();
  absorbUntilMs = absorbUntil(absorbUntilMs, now, ms);
  shield.classList.add('is-waking');
  shield.hidden = false;
  clearTimeout(wakeReleaseTimer);
  wakeReleaseTimer = setTimeout(endAbsorb, absorbUntilMs - now);
}

function endAbsorb() {
  const shield = $('wake-shield');
  shield.hidden = true;
  shield.classList.remove('is-waking');
  if (!shieldActive) return;
  shieldActive = false;
  if (!kioskIdleManaged) scheduleWakeShield();
}

function dismissWakeShield(event) {
  event.preventDefault();
  event.stopPropagation();
  const shield = $('wake-shield');
  if (shield.classList.contains('is-waking')) return;
  // Reveal the UI immediately on touch while the shield keeps absorbing, so no synthetic click can leak through to
  // a control underneath.
  shield.classList.add('is-waking');
  wakeUiFromSleep();
  absorbTaps(WAKE_ABSORB_MS);
  // The page is in sight now: a new press on the gate holds even before the kiosk helper reports the display awake
  // (and if the helper has stopped and never does). The touch that woke it went to the shield and holds nothing.
  kioskPowerState = 'active';
}

const TOP_VIEWS = [
  'top-loading',
  'top-power-off',
  'top-power-starting',
  'top-offline',
  'top-printing',
  'top-plate',
  'top-idle',
];
let lastLayout = null;

/**
 * The parts of a centred sheet that come and go and so move its buttons: the slot details' alerts, note, reason line
 * and actions (a list that stops being fresh brings the reason line), and the job details' notice (a refused release
 * brings it with the new mapping, and Release stays: a second tap must not release what nobody has looked at yet) and
 * the rail: its main button (it appears when a re-check passes, and moves the move buttons down) with its hint and
 * the move buttons. The main button's action counts too: Hold turning into Release in the same place is a new layout.
 */
const SLOT_PARTS = [
  'ms-alert-unverified',
  'ms-alert-bambu',
  'ms-note',
  'ms-reason',
  'ms-feeder',
  'btn-slot-release',
];
const JOB_PARTS = [
  'mj-notice',
  'btn-job-main',
  'mj-main-hint',
  'mj-power-off',
  'mj-power-off-hint',
  'mj-move',
];
/** A toggle row's part of the layout: hidden, or its state (a change from elsewhere flips it under the finger). */
const switchPart = (id) => ($(id).hidden ? '-' : $(id).getAttribute('aria-checked'));
const shownParts = (ids) => ids.filter((id) => !$(id).hidden).join(',');

/** The top area's view, and in the running job's view its switch "Power off after the print". */
function topLayout() {
  const top = TOP_VIEWS.find((id) => !$(id).hidden) ?? null;
  return top === 'top-printing'
    ? `${top}|${switchPart('active-power-off')}|${$('active-power-off-hint').hidden ? '' : 'hint'}`
    : top;
}

/** The layout under the finger as it is shown now (`layoutKey`). */
function currentLayout() {
  const jobOpen = !$('modal-job').hidden;
  const slotOpen = !$('modal-slot').hidden;
  return layoutKey({
    top: topLayout(),
    sheets: [...document.querySelectorAll('.modal-backdrop')].filter((m) => !m.hidden).map((m) => m.id),
    jobId: jobOpen ? inspectedJobId : null,
    jobView: jobOpen
      ? (jobWork?.kind ??
        `details:${shownParts(JOB_PARTS)}:${$('btn-job-main').dataset.action ?? ''}:${switchPart('mj-power-off')}`)
      : null,
    slotView: slotOpen ? (slotWork?.kind ?? `facts:${shownParts(SLOT_PARTS)}`) : null,
    view: queueView,
    // The plug's reading in the top bar comes and goes, and opens the plug sheet; the sheet's note and button too.
    bar: $('btn-plug').hidden ? null : 'plug',
    plugView: $('modal-plug').hidden
      ? null
      : `note:${!$('mpl-note').hidden}|off:${!$('btn-power-off').hidden}|hold:${$('btn-power-off').dataset.hold ?? ''}`,
  });
}

/** Swallows taps for TAP_ABSORB_MS whenever the layout changed since the last look. */
function noteLayout() {
  if (isSleeping()) return;
  const layout = currentLayout();
  if (layoutChanged(lastLayout, layout)) {
    // A finger that is down now lifts onto what moved under it: its click goes nowhere.
    tapGuard.layoutChanged();
    absorbTaps(TAP_ABSORB_MS);
  }
  lastLayout = layout;
}

// A pointer the shield took stays swallowed until it has clicked: Chromium hit-tests a touch's click at the lift,
// when the shield may be gone and a card's Start lies under the finger. Tracked by pointer id in the capture phase
// (a click carries the `pointerId` of its touch); the same for a pointer that was down while the layout changed.
const tapGuard = createTapGuard();
window.addEventListener(
  'pointerdown',
  (event) => tapGuard.pointerDown(event.pointerId, event.target === $('wake-shield'), performance.now()),
  true,
);
window.addEventListener('pointerup', (event) => tapGuard.pointerUp(event.pointerId, performance.now()), true);
window.addEventListener('pointercancel', (event) => tapGuard.pointerCancel(event.pointerId), true);
window.addEventListener(
  'click',
  (event) => {
    if (!tapGuard.click(event.pointerId, performance.now())) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  },
  true,
);

// Every render shows and hides parts through `hidden`: look at the layout once after each burst of changes (a
// microtask, so before the next tap is handled), whatever path rendered – an action, a live update, a closed sheet.
new MutationObserver(noteLayout).observe(document.body, {
  subtree: true,
  attributes: true,
  // `data-action`: the job rail's main button changes its action in place (Hold, Release, Start).
  // `data-hold`: the switch-off turns from the 2 s hold to the 10 s emergency hold in place.
  // `aria-checked`: a toggle row ("Power off after the print") turned over from elsewhere.
  attributeFilter: ['hidden', 'data-action', 'data-hold', 'aria-checked'],
});

$('wake-shield').addEventListener('pointerdown', dismissWakeShield);
$('wake-shield').addEventListener('click', (event) => {
  event.preventDefault();
  event.stopPropagation();
});
document.addEventListener('pointerdown', noteTouchActivity, { passive: true });
scheduleWakeShield();
connectKioskEvents();

// --- banners & notices ----------------------------------------------------------------------------------------

const notices = new Map();
const NOTICE_ORDER = ['noKey', 'refused', 'unsupported', 'action'];
let actionBannerTimer = 0;

function renderBanner() {
  const first = NOTICE_ORDER.find((key) => notices.has(key));
  const banner = $('banner');
  if (!first) {
    banner.hidden = true;
    return;
  }
  const entry = notices.get(first);
  banner.hidden = false;
  banner.className = entry.error ? 'banner is-error' : 'banner';
  $('banner-text').textContent = entry.text;
  $('btn-banner-dismiss').hidden = first === 'noKey' || first === 'unsupported';
}

function setNotice(key, text, { error = false } = {}) {
  if (text === null) notices.delete(key);
  else notices.set(key, { text, error });
  renderBanner();
}

function clearNotice(key) {
  notices.delete(key);
  renderBanner();
}

function showActionError(error) {
  if (refusal(error)) return;
  const text = (error instanceof RequestError && error.apiMessage) || t.actionFailed;
  setNotice('action', text, { error: true });
  clearTimeout(actionBannerTimer);
  actionBannerTimer = setTimeout(() => clearNotice('action'), BANNER_AUTO_MS);
}

$('btn-banner-dismiss').addEventListener('click', () => {
  clearTimeout(actionBannerTimer);
  clearNotice('action');
  clearNotice('refused');
});

function refusal(error) {
  if (!(error instanceof RequestError)) return false;
  if (error.status === 401) {
    stopped = true;
    closeModals();
    setNotice('noKey', t.noKey, { error: true });
    setLed($('meta-state'), t.feed.offline, 's-bad');
    return true;
  }
  if (error.status === 403) {
    setNotice('refused', error.apiMessage || t.refused(location.origin), { error: true });
    return true;
  }
  return false;
}

// --- rendering ------------------------------------------------------------------------------------------------

const PREFLIGHT_TONES = {
  passed: 's-ready',
  blocked: 's-bad',
  pending: 's-warn',
};

function renderTopbar(snapshot, queue, mode = derivePanelMode(snapshot, queue, currentPower())) {
  $('printer-name').textContent = printerDisplayName(snapshot);

  // The printer's state is not repeated here: the queue column shows it (owner, 2026-12-19). Only what it does not
  // show stays beside the name: an open door or a missing USB stick of a printer that reports.
  const reports =
    snapshot &&
    mode !== 'power_off' &&
    mode !== 'power_starting' &&
    snapshot.connection?.reachable &&
    snapshot.state !== 'unknown';
  if (reports && snapshot.door_open === true) setLed($('printer-alert'), t.doorOpen, 's-warn');
  else if (reports && snapshot.usb_stick === false) setLed($('printer-alert'), t.usbMissing, 's-bad');
  else setLed($('printer-alert'), '', '');
  // Another firmware than the bridge was tested with: a quiet word beside the printer's name, nothing refused.
  const firmware = snapshot?.connection?.reachable ? firmwareWord(snapshot, t) : null;
  setLed($('printer-firmware'), firmware ?? '', firmware ? 's-done' : '');

  if (stopped || feed.bridgeDown) {
    setLed($('meta-state'), t.feed.offline, 's-bad');
  } else if (!feed.live && feed.polling) {
    setLed($('meta-state'), t.feed.polling, 's-warn');
  } else if (!feed.live && !snapshot) {
    setLed($('meta-state'), t.feed.connecting, 's-wait');
  } else if (snapshot && snapshot.source !== 'printer' && own(t.source, snapshot.source)) {
    setLed($('meta-state'), t.source[snapshot.source], 's-done');
  } else {
    setLed($('meta-state'), '', '');
  }

  const plateType = queue?.plate?.type ?? snapshot?.plate?.type ?? null;
  const plateBtn = $('btn-plate-type');
  $('plate-type-value').textContent = plateTypeName(plateType, t, true) ?? t.plateUnset;
  plateBtn.classList.toggle('is-unset', plateType === null);
  plateBtn.disabled = stopped || busy.plateType || (!snapshot && !queue);

  const lightBtn = $('btn-light');
  const reachable = Boolean(snapshot?.connection?.reachable);
  lightBtn.setAttribute('aria-pressed', snapshot?.chamber_light === true ? 'true' : 'false');
  lightBtn.disabled = stopped || !reachable || busy.light;

  // The plug's button at the very right: the power while on, "plug offline" muted; a tap opens its sheet.
  const reading = plugReading(latestPlug, t, lang);
  const plugBtn = $('btn-plug');
  plugBtn.hidden = reading === null;
  $('plug-value').textContent = reading?.text ?? '';
  // The icon carries the meaning on screen; the label names the plug for a screen reader.
  plugBtn.setAttribute('aria-label', reading ? `${t.plug.title}: ${reading.text}` : t.plug.title);
  plugBtn.classList.toggle('is-muted', reading?.tone === 'muted');
  plugBtn.disabled = stopped || !reading?.tappable;
}

function renderAmsPanel(snapshot) {
  const units = snapshot?.ams ?? [];
  const tabsBox = $('ams-tabs');
  tabsBox.replaceChildren();

  if (units.length <= 1) {
    const h = document.createElement('h2');
    h.className = 'h card-title';
    h.id = 'h-ams';
    h.textContent = units.length === 1 ? unitLabel(units[0].id, 1, t) : t.ams;
    tabsBox.append(h);
    selectedAmsUnitId = units.length === 1 ? units[0].id : null;
  } else {
    const sr = document.createElement('h2');
    sr.className = 'sr-only';
    sr.id = 'h-ams';
    sr.textContent = t.ams;
    tabsBox.append(sr);
    if (!units.some((u) => u.id === selectedAmsUnitId)) {
      const activeUnit = units.find((u) => u.trays?.some((tr) => tr.in_use));
      selectedAmsUnitId = activeUnit ? activeUnit.id : units[0].id;
    }
    for (const unit of units) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ams-tab';
      btn.textContent = unitLabel(unit.id, units.length, t);
      btn.setAttribute('aria-pressed', unit.id === selectedAmsUnitId ? 'true' : 'false');
      btn.addEventListener('click', () => {
        selectedAmsUnitId = unit.id;
        renderAll();
      });
      tabsBox.append(btn);
    }
  }

  const currentUnit = units.find((u) => u.id === selectedAmsUnitId) ?? units[0] ?? null;
  const envParts = [];
  if (typeof currentUnit?.humidity_percent === 'number') {
    envParts.push(t.humidity(formatPercent(currentUnit.humidity_percent, lang)));
  }
  if (typeof currentUnit?.temperature === 'number') {
    envParts.push(`${Math.round(currentUnit.temperature)} °C`);
  }
  $('ams-env').textContent = envParts.join(' · ');
  // A slot list that is not the printer's now: the rows stay, dimmed, and the head says as of when; while the spool
  // copy is refreshed the head says `[loading]` and the refresh button dims.
  const headWord = amsHeadWord(slotsFreshness, busy.amsRefresh, t, clock);
  setLed($('ams-stale'), headWord?.text ?? '', headWord?.tone ?? '', headWord?.live ?? false);
  $('card-ams').classList.toggle('is-stale', slotsFreshness.fresh === false);
  const refreshBtn = $('btn-ams-refresh');
  refreshBtn.disabled = !amsRefreshEnabled({ stopped, refreshing: busy.amsRefresh, appAccess });
  refreshBtn.classList.toggle('is-busy', busy.amsRefresh);

  const list = $('ams-list');
  list.replaceChildren();
  if (!currentUnit || !Array.isArray(currentUnit.trays) || currentUnit.trays.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted ams-empty-msg';
    empty.textContent = t.noAms;
    list.append(empty);
  } else {
    for (const tray of currentUnit.trays) {
      list.append(buildSlotRow(currentUnit.id, tray));
    }
  }

  // External spool row (always visible at bottom of AMS panel). It has no sensor: an assigned spool counts as there.
  const ext = snapshot?.external_spool;
  const extView = slotSpoolView(slotInfo(EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID), ext, t, lang);
  const extColor = extView.colorHex;
  const extPresent = extView.present || Boolean(ext?.in_use);
  const extBtn = $('btn-ext-spool');
  extBtn.className = `ext-row${ext?.in_use ? ' is-active' : ''}${!extPresent ? ' is-empty' : ''}`;
  const extSpool = $('ext-spool');
  extSpool.className =
    extPresent && extColor
      ? `spool spool-sm${isDarkColor(extColor) ? ' is-dark' : ''}`
      : 'spool spool-sm empty';
  if (extPresent && extColor) extSpool.style.setProperty('--c', extColor);
  $('ext-name').textContent = extPresent
    ? extView.title === t.empty
      ? t.externalLabel
      : extView.title
    : `${t.externalLabel} · ${t.empty}`;
  const extHint = extView.hints[0] ?? null;
  setLed($('ext-hint'), extHint ? extHint.text : '', extHint ? extHint.tone : '');
  const extGrams = $('ext-grams');
  extGrams.textContent = extView.fill?.grams ?? '';
  extGrams.className = `slot-pct mono${extView.fill?.low ? ' is-low' : ''}`;
  const extUse = $('ext-use');
  extUse.hidden = !ext?.in_use;
  extUse.textContent = t.active;
}

/** The entry of the slot list for an address, or `null`. */
function slotInfo(amsId, trayId) {
  return findSlot(latestSlots, amsId, trayId);
}

/** What the snapshot reports for an address: an AMS tray or the external spool, or `null`. */
function trayOf(amsId, trayId) {
  if (amsId === EXTERNAL_AMS_ID) return latestSnapshot?.external_spool ?? null;
  const unit = (latestSnapshot?.ams ?? []).find((u) => u.id === amsId);
  return unit?.trays?.find((tr) => tr.slot === trayId) ?? null;
}

function buildLed(text, tone, live = false) {
  const led = document.createElement('span');
  setLed(led, text, tone, live);
  return led;
}

function buildSlotRow(unitId, tray) {
  const view = slotSpoolView(slotInfo(unitId, tray.slot), tray, t, lang);
  const color = view.colorHex;
  const present = view.present;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `slot-row${tray.in_use ? ' is-active' : ''}${!present ? ' is-empty' : ''}`;
  btn.addEventListener('click', () => openSlotDetails(unitId, tray.slot));

  const spool = document.createElement('span');
  spool.className = present && color ? `spool${isDarkColor(color) ? ' is-dark' : ''}` : 'spool empty';
  if (present && color) spool.style.setProperty('--c', color);

  const main = document.createElement('span');
  main.className = 'slot-main';

  const top = document.createElement('span');
  top.className = 'slot-top';

  const code = document.createElement('span');
  code.className = 'slot-code mono';
  code.textContent = slotLabel(unitId, tray.slot);

  const name = document.createElement('span');
  name.className = 'slot-name';
  name.textContent = view.title;

  top.append(code, name);

  if (tray.in_use) {
    const activeLed = document.createElement('span');
    activeLed.className = 'led s-print';
    activeLed.textContent = t.active;
    top.append(activeLed);
  }

  main.append(top);

  if (view.hints.length > 0 || view.meta) {
    const sub = document.createElement('span');
    sub.className = 'slot-sub';
    for (const hint of view.hints) sub.append(buildLed(hint.text, hint.tone));
    if (view.meta) {
      const meta = document.createElement('span');
      meta.className = 'slot-meta';
      meta.textContent = view.meta;
      sub.append(meta);
    }
    main.append(sub);
  }

  btn.append(spool, main);

  // An assigned spool shows the grams left from the app's inventory; otherwise the AMS's own estimate.
  const amsRemain = !view.assigned && present ? slotDisplayLines(tray, t, lang) : null;
  const remainText = view.fill ? view.fill.grams : (amsRemain?.remainText ?? null);
  const remainPercent = view.fill ? view.fill.percent : (amsRemain?.remainPercent ?? null);
  const low = view.fill ? view.fill.low : Boolean(amsRemain?.low);
  if (remainText) {
    const rem = document.createElement('span');
    rem.className = 'slot-remain';
    const pct = document.createElement('span');
    pct.className = `slot-pct mono${low ? ' is-low' : ''}`;
    pct.textContent = remainText;
    rem.append(pct);
    if (remainPercent !== null) {
      const bar = document.createElement('span');
      bar.className = `fill-bar${low ? ' is-low' : tray.in_use ? ' is-active' : ''}`;
      const barFill = document.createElement('i');
      barFill.style.setProperty('--p', `${remainPercent}%`);
      bar.append(barFill);
      rem.append(bar);
    }
    btn.append(rem);
  }

  return btn;
}

function renderQueueTop(mode, snapshot, queue) {
  const box = $('queue-top');
  $('top-loading').hidden = mode !== 'loading';
  $('top-power-off').hidden = mode !== 'power_off';
  $('top-power-starting').hidden = mode !== 'power_starting';
  $('top-offline').hidden = mode !== 'offline';
  $('top-printing').hidden = mode !== 'printing';
  $('top-plate').hidden = mode !== 'plate_clearance';
  $('top-idle').hidden = mode !== 'idle';

  if (mode === 'loading') {
    box.className = 'card queue-top';
    setLed($('loading-led'), t.feed.connecting, 's-wait');
    return;
  }

  if (mode === 'power_off') {
    // The printer is off at its plug: said plainly, no alarm; switching on is one tap.
    box.className = 'card queue-top';
    const view = powerOffView(latestPlug, queue, t, lang);
    $('power-off-facts').textContent = view.facts ?? '';
    const hint = $('power-off-hint');
    hint.textContent = view.hint.text;
    hint.className = view.hint.next ? 'top-next-hint' : 'top-sub';
    const reason = plugFailure ?? view.reason;
    $('power-off-reason').hidden = reason === null;
    $('power-off-reason').textContent = reason ?? '';
    const onBtn = $('btn-power-on');
    onBtn.disabled = stopped || busy.plug !== null || !view.canOn;
    $('power-on-label').textContent = busy.plug === 'on' ? t.power.switchingOn : t.power.switchOn;
    return;
  }

  if (mode === 'power_starting') {
    box.className = 'card queue-top';
    setLed($('power-starting-led'), t.power.starting, 's-wait', true);
    $('power-starting-since').textContent =
      plugOnSinceMs === null ? '' : formatElapsed(plugOnSinceMs, Date.now());
    return;
  }

  if (mode === 'offline') {
    box.className = 'card queue-top is-bad';
    setLed($('offline-led'), t.feed.offline, 's-bad');
    const since = clock(snapshot.connection?.since);
    $('offline-since').textContent = since ? t.offlineSince(since) : t.offlineNoSince;
    return;
  }

  if (mode === 'printing') {
    renderActivePrintStrip(box, snapshot, queue);
    return;
  }

  if (mode === 'plate_clearance') {
    renderPlateGateStrip(box, snapshot, queue);
    return;
  }

  // Idle with clear plate
  box.className = 'card queue-top';
  setLed($('idle-plate-led'), t.plates.clear, 's-ready');
  const decision = queue?.decision;
  if (decision?.action === 'start') {
    const startingJob = queue.jobs?.find((j) => j.id === decision.job_id);
    $('idle-status').textContent = startingJob
      ? t.idleStartsSoon(jobDisplayName(startingJob, t))
      : t.startsNow;
  } else if (decision?.action === 'wait' && own(t.waitReasons, decision.reason)) {
    $('idle-status').textContent = t.waitReasons[decision.reason];
  } else {
    $('idle-status').textContent = t.waitReasons.queue_empty;
  }
}

function renderActivePrintStrip(box, snapshot, queue) {
  const activeJob = selectActiveJob(queue);
  const state = snapshot.state;
  const paused = state === 'paused';
  const cancelling = Boolean(activeJob?.cancel_requested);

  box.className = paused ? 'card queue-top is-warn' : 'card queue-top is-printing';

  const thumb = $('active-thumb');
  if (activeJob?.has_thumbnail) {
    const url = `/api/jobs/${activeJob.id}/thumbnail`;
    if (thumb.getAttribute('src') !== url) thumb.setAttribute('src', url);
    thumb.hidden = false;
  } else {
    thumb.hidden = true;
  }

  const ledText = cancelling
    ? t.stopping
    : activeJob?.status === 'UPLOADING'
      ? t.jobStatus.UPLOADING
      : activeJob?.status === 'STARTING'
        ? t.jobStatus.STARTING
        : (stageWord(snapshot, lang) ?? own(t.states, state) ?? t.states.printing);
  const ledTone = cancelling ? 's-bad' : paused ? 's-warn' : 's-print';
  setLed($('active-led'), ledText, ledTone, !paused && !cancelling);

  const job = snapshot.job;
  const facts = [];
  const pct =
    typeof job?.progress_percent === 'number'
      ? Math.max(0, Math.min(100, Math.round(job.progress_percent)))
      : null;
  if (pct !== null) facts.push(formatPercent(pct, lang));
  if (typeof job?.remaining_minutes === 'number') {
    facts.push(t.left(formatDuration(job.remaining_minutes)));
    const eta = expectedEnd(snapshot.generated_at, job.remaining_minutes);
    const etaClock = eta ? clock(eta) : null;
    if (etaClock) facts.push(t.approxClock(etaClock));
  }
  $('active-facts').textContent = facts.join(' · ');
  $('active-title').textContent = activeJob
    ? jobDisplayName(activeJob, t)
    : snapshot.job?.name || t.unnamedPrint;
  // A job of the queue: whether the plug goes off after it, changeable while it prints.
  renderPowerOffSwitch($('active-power-off'), activeJob, false);

  const bar = $('active-bar');
  bar.className = paused ? 'layer-bar is-paused' : 'layer-bar';
  bar.firstElementChild.style.setProperty('--p', `${pct ?? 0}%`);

  const warning = describePrintWarning(snapshot, t);
  const warnEl = $('active-warn');
  if (warning) {
    warnEl.textContent = warning.text;
    warnEl.hidden = false;
  } else {
    warnEl.hidden = true;
  }

  const pauseBtn = $('btn-pause-resume');
  const canPause = state === 'printing' || state === 'preparing';
  const canResume = state === 'paused';
  if (canResume) {
    pauseBtn.textContent = busy.pauseResume ? t.resuming : t.resume;
    pauseBtn.className = 'btn btn-primary top-btn';
    pauseBtn.disabled = stopped || busy.pauseResume || busy.ignore || busy.cancel;
  } else {
    pauseBtn.textContent = busy.pauseResume ? t.pausing : t.pause;
    pauseBtn.className = 'btn btn-secondary top-btn';
    pauseBtn.disabled = stopped || !canPause || busy.pauseResume || busy.ignore || busy.cancel;
  }

  const ignoreBtn = $('btn-ignore');
  if (warning?.ignorable && canResume) {
    ignoreBtn.hidden = false;
    ignoreBtn.textContent = busy.ignore ? t.ignoringWarningBtn : t.ignoreWarningBtn;
    ignoreBtn.disabled = stopped || busy.ignore || busy.pauseResume || busy.cancel;
  } else {
    ignoreBtn.hidden = true;
  }

  const cancelBtn = $('btn-cancel');
  const canCancel = Boolean(activeJob) || state === 'printing' || state === 'preparing' || state === 'paused';
  $('cancel-label').textContent = busy.cancel || cancelling ? t.stopping : t.stop;
  $('cancel-hint').textContent = `· ${t.holdHint}`;
  cancelBtn.disabled = stopped || !canCancel || busy.cancel;
  if (cancelBtn.disabled) resetHoldCancel();
}

function renderPlateGateStrip(box, snapshot, queue) {
  const plateState = queue?.plate?.state ?? snapshot.plate?.state ?? 'unknown';
  const lastJob = selectLastJob(queue);
  const failed =
    snapshot.state === 'failed' || lastJob?.status === 'FAILED' || lastJob?.status === 'CANCELLED';
  const isUnknown = plateState === 'unknown';

  const led = $('plate-gate-led');
  if (isUnknown) {
    box.className = 'card queue-top is-warn';
    setLed(led, t.plates.unknown, 's-warn');
  } else if (failed) {
    box.className = 'card queue-top is-bad';
    const endedClock = clock(lastJob?.finished_at ?? queue?.plate?.since ?? snapshot.plate?.since);
    const label =
      lastJob?.status === 'CANCELLED'
        ? endedClock
          ? t.plateCancelledAt(endedClock)
          : t.jobStatus.CANCELLED
        : endedClock
          ? t.plateFailedAt(endedClock)
          : t.states.failed;
    setLed(led, label, 's-bad');
  } else {
    box.className = 'card queue-top is-ready';
    const doneClock = clock(lastJob?.finished_at ?? queue?.plate?.since ?? snapshot.plate?.since);
    setLed(led, doneClock ? t.plateFinishedAt(doneClock) : t.plates.occupied, 's-ready');
  }

  // What the confirmation sheet showed before the hold replaced it: the warm bed, and the job that starts next.
  const bedTemp = snapshot.temperatures?.bed?.current;
  // The line keeps its place while the gate shows (invisible on a cool bed): the bed crossing WARM_BED_C must not
  // move the gate's buttons and the queue under a finger that is about to press them.
  const bedWarm = $('plate-bed-warm');
  const warm = typeof bedTemp === 'number' && bedTemp >= WARM_BED_C;
  bedWarm.hidden = false;
  bedWarm.classList.toggle('is-reserved', !warm);
  bedWarm.textContent = warm ? t.plateBedWarm(Math.round(bedTemp)) : '\u00a0';

  const lastName = lastJob ? jobDisplayName(lastJob, t) : snapshot.job?.name || null;
  if (isUnknown) $('plate-gate-guide').textContent = t.plateGuideUnknown;
  else if (failed && lastName) $('plate-gate-guide').textContent = t.plateGuideFailed(lastName);
  else if (lastName) $('plate-gate-guide').textContent = t.plateGuideFinished(lastName);
  else $('plate-gate-guide').textContent = t.plateGuideOccupied;

  // Which job the confirmation starts (the first released one), or that none is released yet.
  const startsNext = willStartAfterConfirm(queue);
  const nextHint = $('plate-starts-next');
  nextHint.hidden = false;
  nextHint.classList.toggle('is-none', !startsNext);
  nextHint.textContent = startsNext
    ? t.plateConfirmStartsNext(jobDisplayName(startsNext, t))
    : t.noJobReleased;

  // The buttons are updated in place, never rebuilt, so a hold under the finger survives a live update.
  const clearBtn = $('btn-plate-clear');
  const failBtn = $('btn-plate-failed');
  const confirming = busy.plateConfirm;
  $('plate-clear-label').textContent =
    confirming && busy.plateConfirmKind === 'clear' ? t.plateConfirmBusy : t.plateClearBtn;
  $('plate-failed-label').textContent =
    confirming && busy.plateConfirmKind === 'failed' ? t.plateConfirmBusy : t.plateFailedBtn;
  $('plate-clear-hint').hidden = confirming;
  $('plate-failed-hint').hidden = confirming;
  clearBtn.disabled = stopped || confirming;
  failBtn.hidden = lastJob === null;
  failBtn.disabled = stopped || confirming;
}

function renderQueueList(snapshot, queue) {
  const queued = selectQueuedJobs(queue);
  const nextAuto = willStartAfterConfirm(queue);
  $('queue-count').textContent = String(queued.length);
  const history = queueView === 'history';
  $('btn-view-queue').setAttribute('aria-pressed', history ? 'false' : 'true');
  $('btn-view-history').setAttribute('aria-pressed', history ? 'true' : 'false');
  $('queue-list').hidden = history;
  $('queue-empty').hidden = history;
  $('history-list').hidden = !history;
  $('history-empty').hidden = !history;
  if (history) {
    renderHistoryList(queue);
    return;
  }

  const reachable = snapshot?.connection?.reachable !== false;
  const plateState = queue?.plate?.state ?? snapshot?.plate?.state ?? 'unknown';
  const noteEl = $('queue-head-note');
  if (!reachable) {
    noteEl.textContent = '';
  } else if (nextAuto) {
    noteEl.textContent = plateState === 'clear' ? t.startsNow : t.startsAfterClear;
  } else {
    // Nothing released: the strip above says so, and each card says what its release would do.
    noteEl.textContent = '';
  }

  const list = $('queue-list');
  const emptyBox = $('queue-empty');

  if (queued.length === 0) {
    list.hidden = true;
    list.replaceChildren();
    emptyBox.hidden = false;

    const lastJob = selectLastJob(queue);
    const lastStrip = $('last-strip');
    if (lastJob) {
      lastStrip.hidden = false;
      const parts = [jobDisplayName(lastJob, t)];
      const dur = formatSeconds(actualPrintDurationSeconds(lastJob));
      if (dur) parts.push(dur);
      const grams = formatGrams(lastJob.weight_grams, lang);
      if (grams) parts.push(grams);
      const statusText = own(t.jobStatus, lastJob.status);
      if (statusText) parts.push(`[${statusText}]`);
      $('last-strip-val').textContent = parts.join(' · ');
    } else {
      lastStrip.hidden = true;
    }
    return;
  }

  list.hidden = false;
  emptyBox.hidden = true;
  list.replaceChildren();

  for (const job of queued) {
    list.append(buildQueueJobCard(job, nextAuto?.id === job.id, snapshot, queue));
  }
}

/** One line under a job card: a blocker (`bad`), why it is back on hold or a warning (`warn`), why it waits. */
/** Why a start waits, as `t.startWaits` says it – a printer off at its plug or starting is no "offline". */
function startWaitText(reason) {
  return powerReasonText(reason, currentPower(), t, 'wait') ?? own(t.startWaits, reason);
}

function buildCardLine(text, tone) {
  const line = document.createElement('p');
  line.className = `q-line is-${tone}`;
  line.textContent = text;
  return line;
}

function buildJobThumb(job, position) {
  const thumbCol = document.createElement('div');
  thumbCol.className = 'q-thumb-col';
  if (job.has_thumbnail) {
    const img = document.createElement('img');
    img.className = 'job-thumb';
    img.src = `/api/jobs/${job.id}/thumbnail`;
    img.alt = '';
    thumbCol.append(img);
  } else {
    const ph = document.createElement('div');
    ph.className = 'q-thumb-placeholder mono';
    ph.textContent = position !== null ? `#${position}` : '3MF';
    thumbCol.append(ph);
  }
  if (job.has_thumbnail && position !== null) {
    const pos = document.createElement('span');
    pos.className = 'q-pos mono';
    pos.textContent = `#${position}`;
    thumbCol.append(pos);
  }
  return thumbCol;
}

function buildQueueJobCard(job, isNext, snapshot, queue) {
  const blocked = job.preflight === 'blocked';
  const outlook = startOutlook(job, queue, snapshot);
  const action = cardAction(job, outlook);
  const fresh = freshJob !== null && freshJob.id === job.id && Date.now() < freshJob.until;
  const card = document.createElement('article');
  card.className = `q-job${isNext || fresh ? ' is-next' : ''}${blocked ? ' is-blocked' : ''}`;
  card.dataset.jobId = String(job.id);
  card.setAttribute('role', 'button');
  card.setAttribute('tabindex', '0');
  const openDetail = () => openJobDetails(job.id);
  card.addEventListener('click', openDetail);
  card.addEventListener('keydown', (event) => {
    if (event.target === card && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      openDetail();
    }
  });

  const top = document.createElement('div');
  top.className = 'q-job-top';

  const body = document.createElement('div');
  body.className = 'q-body';

  const badges = document.createElement('div');
  badges.className = 'job-badges';
  const stateBadge = document.createElement('span');
  stateBadge.className = `badge ${job.on_hold ? 'badge-hold' : 'badge-released'}`;
  stateBadge.textContent = job.on_hold ? t.holdBadge : t.releasedBadge;
  const pfLed = document.createElement('span');
  const pfState = own(PREFLIGHT_TONES, job.preflight) ? job.preflight : 'pending';
  pfLed.className = `led ${PREFLIGHT_TONES[pfState]}`;
  pfLed.textContent = t.preflightState[pfState];
  badges.append(stateBadge, pfLed);

  const title = document.createElement('h3');
  title.className = 'q-title';
  title.textContent = jobDisplayName(job, t);

  const facts = [];
  const dur = formatSeconds(job.estimated_time_s);
  if (dur) facts.push(dur);
  const grams = formatGrams(job.weight_grams, lang);
  if (grams) facts.push(grams);
  const plateLabel = plateTypeName(job.plate_type, t, true);
  if (plateLabel) facts.push(plateLabel);
  // The nozzle stands in the details: the card keeps room for its button.
  if (typeof job.nozzle_diameter === 'number' && action === null)
    facts.push(t.nozzleShort(job.nozzle_diameter));
  const factsEl = document.createElement('p');
  factsEl.className = 'q-facts mono';
  // A fact keeps together when the line wraps beside the button.
  factsEl.textContent = facts.map((fact) => fact.replaceAll(' ', '\u00a0')).join(' · ');

  body.append(badges, title, factsEl);
  top.append(buildJobThumb(job, job.queue_position), body);

  // The one button: start or release a passed job on hold; with warnings it opens the details first.
  if (action !== null) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = action === 'review' ? 'btn btn-secondary q-action is-review' : 'btn btn-primary q-action';
    const isBusy = busy.job?.id === job.id;
    btn.textContent = isBusy
      ? (own(t.jobBusy, busy.job.action) ?? t.jobBusy.release)
      : action === 'start'
        ? t.startJob
        : action === 'release'
          ? t.releaseJob
          : t.reviewWarnings;
    btn.disabled = stopped || busy.job !== null || (action !== 'review' && releaseHeldBack());
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (action === 'review') openJobDetails(job.id);
      // The job object this card was drawn from: a release names what it showed (`releaseBody`).
      else void runJobAction(job.id, action, job);
    });
    top.append(btn);
  }
  card.append(top);

  const chips = jobFilamentChips(job, t, lang);
  const showRecheck = job.preflight === 'blocked' || job.preflight === 'pending';
  if (chips.length > 0 || showRecheck) {
    const bottom = document.createElement('div');
    bottom.className = 'q-bottom';

    const chipList = document.createElement('ul');
    chipList.className = 'chip-list';
    for (const chip of chips.slice(0, 3)) {
      chipList.append(buildFilamentChip(chip));
    }
    if (chips.length > 3) {
      const more = document.createElement('li');
      more.className = 'fil-chip muted';
      more.textContent = t.moreItems(chips.length - 3);
      chipList.append(more);
    }
    bottom.append(chipList);

    if (showRecheck) {
      const recheckBtn = document.createElement('button');
      recheckBtn.type = 'button';
      recheckBtn.className = 'btn btn-secondary q-recheck';
      const isBusy = busy.recheckJobId === job.id;
      recheckBtn.textContent = isBusy ? t.rechecking : t.recheck;
      recheckBtn.disabled = stopped || busy.recheckJobId !== null || busy.job !== null;
      recheckBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        void recheckJob(job.id);
      });
      bottom.append(recheckBtn);
    }
    card.append(bottom);
  }

  const firstBlocker = job.preflight_result?.blockers?.[0];
  if (blocked && firstBlocker) card.append(buildCardLine(firstBlocker.message || firstBlocker.code, 'bad'));
  const holdText = job.on_hold ? holdReasonText(job.hold_reason, t) : null;
  if (holdText) card.append(buildCardLine(holdText, 'warn'));
  if (action === 'review') {
    const warning = preflightWarnings(job)[0];
    card.append(buildCardLine(warning.message || warning.code, 'warn'));
  }
  // Why it waits: a released job, or one whose release would not start it right away.
  const waits = !job.on_hold || action === 'release' || action === 'review';
  if (waits && outlook.reason && own(t.startWaits, outlook.reason)) {
    card.append(buildCardLine(startWaitText(outlook.reason), 'wait'));
  }

  return card;
}

/** The ended jobs, latest first: a row each, a tap opens the details (queue again, delete). */
function renderHistoryList(queue) {
  const ended = selectHistoryJobs(queue, Number.MAX_SAFE_INTEGER);
  const shown = ended.slice(0, HISTORY_LIMIT);
  $('queue-head-note').textContent = ended.length > HISTORY_LIMIT ? t.historyLatest(HISTORY_LIMIT) : '';
  const list = $('history-list');
  const emptyBox = $('history-empty');
  if (shown.length === 0) {
    list.hidden = true;
    list.replaceChildren();
    emptyBox.hidden = false;
    return;
  }
  list.hidden = false;
  emptyBox.hidden = true;
  list.replaceChildren(...shown.map(buildHistoryRow));
}

const ENDED_TONES = { COMPLETED: 's-ready', FAILED: 's-bad', CANCELLED: 's-done' };

function buildHistoryRow(job) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'h-row';
  row.dataset.jobId = String(job.id);
  row.addEventListener('click', () => openJobDetails(job.id));

  const main = document.createElement('span');
  main.className = 'h-main';
  const title = document.createElement('span');
  title.className = 'q-title';
  title.textContent = jobDisplayName(job, t);

  const meta = document.createElement('span');
  meta.className = 'h-meta';
  meta.append(buildLed(own(t.jobStatus, job.status) ?? job.status, own(ENDED_TONES, job.status) ?? 's-done'));
  const facts = [];
  const ended = clock(job.finished_at ?? job.updated_at);
  if (ended) facts.push(ended);
  const dur = formatSeconds(actualPrintDurationSeconds(job));
  if (dur) facts.push(dur);
  const grams = formatGrams(job.weight_grams, lang);
  if (grams) facts.push(grams);
  const factsEl = document.createElement('span');
  factsEl.className = 'q-facts mono';
  factsEl.textContent = facts.join(' · ');
  meta.append(factsEl);
  main.append(title, meta);

  const reason = job.status === 'FAILED' ? failureReasonText(job.failure_reason, t) : null;
  if (reason) {
    const reasonEl = document.createElement('span');
    reasonEl.className = 'q-line is-bad';
    reasonEl.textContent = reason;
    main.append(reasonEl);
  }

  row.append(buildJobThumb(job, null), main);
  return row;
}

function buildFilamentChip(chip) {
  const li = document.createElement('li');
  li.className = 'fil-chip';
  if (chip.colorHex) {
    const dot = document.createElement('span');
    dot.className = `spool spool-xs${isDarkColor(chip.colorHex) ? ' is-dark' : ''}`;
    dot.style.setProperty('--c', chip.colorHex);
    li.append(dot);
  }
  const label = document.createElement('span');
  label.textContent = chip.grams ? `${chip.material} · ${chip.grams}` : chip.material;
  li.append(label);
  const slot = document.createElement('span');
  slot.className = `fil-chip-slot mono${chip.slot ? '' : ' is-open'}`;
  const arrow = document.createElement('span');
  arrow.textContent = '→';
  slot.append(arrow);
  // "file colour → slot colour": the colour the mapped slot held when the pre-flight read it.
  if (chip.slot && chip.slotColorHex) {
    const dot = document.createElement('span');
    dot.className = `spool spool-xs${isDarkColor(chip.slotColorHex) ? ' is-dark' : ''}`;
    dot.style.setProperty('--c', chip.slotColorHex);
    slot.append(dot);
  }
  const code = document.createElement('span');
  code.textContent = chip.slot ?? t.unmappedSlot;
  slot.append(code);
  li.append(slot);
  return li;
}

// --- modals ---------------------------------------------------------------------------------------------------

function renderPlatePickerModal() {
  const modal = $('modal-plate-type');
  modal.hidden = !platePickerOpen;
  if (!platePickerOpen) return;

  const currentType = latestQueue?.plate?.type ?? latestSnapshot?.plate?.type ?? null;
  const plateState = latestQueue?.plate?.state ?? latestSnapshot?.plate?.state ?? 'unknown';
  const printerState = latestSnapshot?.state ?? 'unknown';
  const reachable = Boolean(latestSnapshot?.connection?.reachable);
  const printerIdleForDetect =
    reachable &&
    printerState !== 'preparing' &&
    printerState !== 'printing' &&
    printerState !== 'paused' &&
    printerState !== 'unknown';
  const canDetect = printerIdleForDetect && plateState === 'clear';

  const detectedEl = $('mp-detected');
  const detectedId = latestSnapshot?.detected_plate_id ?? null;
  const detectedType = latestSnapshot?.detected_plate_type ?? null;
  const detectedParts = [];
  if (detectedId && detectedType) {
    detectedParts.push(t.plateDetectedInfo(plateTypeName(detectedType, t, true) ?? detectedType, detectedId));
  } else if (detectedId) {
    detectedParts.push(t.plateDetectedUnread(detectedId));
  }
  if (!canDetect && printerIdleForDetect) {
    detectedParts.push(t.plateDetectNeedClear);
  }
  if (detectedParts.length > 0) {
    detectedEl.textContent = detectedParts.join(' · ');
    detectedEl.hidden = false;
  } else {
    detectedEl.hidden = true;
  }

  const grid = $('plate-picker-grid');
  grid.replaceChildren();
  const pickerBusy = busy.plateType || busy.plateDetect;
  for (const type of PLATE_TYPES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn plate-option';
    btn.textContent = plateTypeName(type, t, false) ?? type;
    btn.setAttribute('aria-pressed', currentType === type ? 'true' : 'false');
    btn.disabled = stopped || pickerBusy;
    btn.addEventListener('click', () => void applyPlateType(type));
    grid.append(btn);
  }
  const detectBtn = $('btn-plate-detect');
  detectBtn.textContent = busy.plateDetect ? t.plateDetectBusy : t.plateDetectBtn;
  detectBtn.disabled = stopped || pickerBusy || !canDetect;
  $('btn-plate-clear-type').disabled = stopped || pickerBusy || currentType === null;
  $('btn-plate-picker-close').disabled = pickerBusy;
}

function slotContext() {
  return {
    slotsAvailable,
    slotsFresh: slotsFreshness.fresh,
    slotsStaleReason: slotsFreshness.reason,
    reachable: !stopped && latestSnapshot?.connection?.reachable === true,
    appConfigured: typeof appAccess?.configured === 'boolean' ? appAccess.configured : null,
    printing: printActive(latestSnapshot),
    extruderLoaded: extruderLoaded(latestSnapshot),
  };
}

/** The name of a position for titles: `Slot A1` / `External spool`. */
function slotTitleOf(amsId, trayId) {
  return amsId === EXTERNAL_AMS_ID ? t.externalLabel : t.slotDetailTitle(slotLabel(amsId, trayId));
}

function openSlotDetails(amsId, trayId) {
  inspectedSlot = { amsId, trayId };
  slotWork = null;
  slotNote = null;
  renderSlotModal();
  void refreshAppAccess();
}

function closeSlotDetails() {
  if (busy.slot) return;
  inspectedSlot = null;
  slotWork = null;
  slotNote = null;
  renderSlotModal();
}

function appendFact(list, label, value, { mono = false, fill = null } = {}) {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  if (mono) dd.className = 'mono';
  if (fill && fill.percent !== null) {
    const wrap = document.createElement('span');
    wrap.className = 'detail-fill';
    const text = document.createElement('span');
    text.className = 'mono';
    text.textContent = value;
    const bar = document.createElement('span');
    bar.className = `fill-bar${fill.low ? ' is-low' : ''}`;
    const barFill = document.createElement('i');
    barFill.style.setProperty('--p', `${fill.percent}%`);
    bar.append(barFill);
    wrap.append(text, bar);
    dd.append(wrap);
  } else {
    dd.textContent = value;
  }
  list.append(dt, dd);
}

function renderSlotModal() {
  const modal = $('modal-slot');
  if (!inspectedSlot || !latestSnapshot || picker) {
    modal.hidden = true;
    return;
  }
  const { amsId, trayId } = inspectedSlot;
  const tray = trayOf(amsId, trayId);
  const info = slotInfo(amsId, trayId);
  if (!tray && !info && !slotWork) {
    inspectedSlot = null;
    modal.hidden = true;
    return;
  }

  modal.hidden = false;
  const code = slotCode(amsId, trayId, t);
  const slotTitle = slotTitleOf(amsId, trayId);
  const view = slotSpoolView(info, tray, t, lang);
  const color = view.colorHex;
  const spool = $('ms-spool');
  spool.className =
    view.present && color ? `spool spool-lg${isDarkColor(color) ? ' is-dark' : ''}` : 'spool spool-lg empty';
  if (view.present && color) spool.style.setProperty('--c', color);

  const codeRow = $('ms-code-row');
  const codeEl = $('ms-slot-code');
  codeEl.textContent = code;
  codeRow.replaceChildren(codeEl);
  if (tray?.in_use || info?.in_use) codeRow.append(buildLed(t.active, 's-print'));
  for (const hint of view.hints) codeRow.append(buildLed(hint.text, hint.tone));
  $('ms-title').textContent = view.present
    ? view.title === t.empty
      ? slotTitle
      : view.title
    : `${slotTitle} · ${t.empty}`;

  $('ms-view-details').hidden = slotWork !== null;
  $('ms-view-work').hidden = slotWork === null;
  if (slotWork) {
    renderSlotWork(code);
    return;
  }

  $('ms-alert-unverified').hidden = info?.unverified !== true;
  $('ms-alert-unverified').textContent = t.hintUnverified;
  $('ms-alert-bambu').hidden = info?.unknown_bambu_spool !== true;
  $('ms-alert-bambu').textContent = t.hintUnknownBambu;
  const note = slotNote && slotNote.key === slotKey(amsId, trayId) ? slotNote.text : null;
  $('ms-note').hidden = note === null;
  $('ms-note').textContent = note ?? '';

  const facts = $('ms-facts');
  facts.replaceChildren();
  const inUse = Boolean(tray?.in_use || info?.in_use);
  appendFact(
    facts,
    t.slotStatusLabel,
    inUse ? t.slotStatusInUse : view.present ? t.slotStatusLoaded : t.slotStatusEmpty,
  );
  const assignment = info?.assignment ?? null;
  appendFact(facts, t.slotTagLabel, view.assigned ? view.title : t.slotNone);
  if (assignment) {
    const parts = [assignment.source === 'bambu' ? t.bambuRfid : t.sourceManual];
    const at = clock(assignment.assigned_at);
    if (at) parts.push(at);
    appendFact(facts, t.slotAssignedLabel, parts.join(' · '));
  }
  if (view.fill) {
    const text = view.fill.total ? t.gramsOf(view.fill.grams, view.fill.total) : view.fill.grams;
    appendFact(facts, t.slotLeftLabel, text, { fill: view.fill });
  }
  const kLabel = kProfileLabel(assignment, knownKProfiles.get(slotKey(amsId, trayId)) ?? null, t);
  if (kLabel) appendFact(facts, t.slotKProfileLabel, kLabel);
  const trayColor = cssColor(tray?.color_hex);
  if (tray && tray.present !== false && (tray.material || tray.name || trayColor)) {
    const reported = [];
    if (tray.material) reported.push(tray.material);
    if (tray.name && tray.name !== tray.material) reported.push(tray.name);
    if (tray.bambu_spool === true) reported.push(t.bambuRfid);
    else if (tray.bambu_spool === false) reported.push(t.thirdParty);
    if (tray.filament_id) reported.push(tray.filament_id);
    if (typeof tray.remain_percent === 'number') reported.push(formatPercent(tray.remain_percent, lang));
    appendFact(facts, t.slotReportedLabel, reported.join(' · ') || t.unknownValue);
  }

  const ctx = slotContext();
  const actions = slotActions(info, ctx);
  const assignBtn = $('btn-slot-assign');
  assignBtn.hidden = actions.primary === null;
  assignBtn.textContent = actions.primary === 'link' ? t.linkSpool : t.assignSpool;
  assignBtn.disabled = stopped || busy.slot || !actions.enabled;
  const feeder = slotFeederActions(info, ctx);
  $('ms-feeder').hidden = !feeder.offered;
  $('btn-slot-check').disabled = stopped || busy.slot || !feeder.check.enabled;
  $('btn-slot-reread').disabled = stopped || busy.slot || !feeder.reread.enabled;
  const reason = slotReasonText(actions, feeder, t, currentPower());
  $('ms-reason').hidden = reason === null;
  $('ms-reason').textContent = reason ?? '';
  const releaseBtn = $('btn-slot-release');
  releaseBtn.hidden = !actions.release;
  releaseBtn.textContent = t.removeAssignment;
  releaseBtn.disabled = stopped || busy.slot;
  $('btn-slot-close').disabled = busy.slot;
}

function renderSlotWork(code) {
  const work = slotWork;
  const led = $('ms-work-led');
  const spoolName = work.spool?.name ?? '';
  $('ms-work-spool').textContent = spoolName;
  const text = $('ms-work-text');
  const kLine = $('ms-work-k');
  kLine.hidden = true;
  text.hidden = false;
  const back = $('btn-work-back');
  const main = $('btn-work-main');
  back.hidden = false;
  main.hidden = false;
  back.disabled = false;
  main.disabled = false;
  main.className = 'btn btn-primary modal-btn modal-btn-primary';

  if (work.kind === 'confirm-release') {
    setLed(led, '', '');
    $('ms-work-spool').textContent = t.releaseTitle;
    text.textContent = t.releaseBody(spoolName || t.slotTagLabel, code);
    back.textContent = t.cancelAction;
    main.textContent = t.releaseConfirm;
    main.className = 'btn btn-danger modal-btn modal-btn-primary';
    return;
  }

  if (work.kind === 'progress') {
    const words = {
      link: t.progressLink,
      release: t.progressRelease,
      check: t.progressCheck,
      reread: t.progressReread,
    };
    setLed(led, words[work.action] ?? t.progressAssign, 's-print', true);
    let hint = null;
    if (work.action === 'assign' && work.writes) hint = t.progressAssignHint;
    else if (work.action === 'check') hint = t.progressCheckHint;
    else if (work.action === 'reread') hint = t.progressRereadHint(formatElapsed(work.startedMs, Date.now()));
    text.hidden = hint === null;
    text.textContent = hint ?? '';
    back.textContent = t.backTo(code);
    back.disabled = true;
    main.hidden = true;
    return;
  }

  if (work.kind === 'result' && (work.action === 'check' || work.action === 'reread')) {
    setLed(led, work.action === 'check' ? t.resultChecked : t.resultRead, 's-ready');
    $('ms-work-spool').textContent = '';
    text.textContent = work.action === 'check' ? t.resultCheckedHint : rereadOutcome(work.slot, t, lang);
    back.hidden = true;
    main.textContent = t.done;
    return;
  }

  if (work.kind === 'result') {
    setLed(led, work.action === 'link' ? t.resultLinked : t.resultAssigned, 's-ready');
    // An assigned spool is the title above by now; a linked one is not assigned yet.
    if (work.action === 'assign') $('ms-work-spool').textContent = '';
    text.hidden = work.action !== 'link';
    text.textContent = work.action === 'link' ? t.resultLinkedHint : '';
    if (work.action === 'assign') {
      const outcome = kProfileOutcome(work.kProfile, t);
      kLine.hidden = false;
      kLine.className = `modal-alert ${outcome.tone === 'warn' ? 'warn' : outcome.tone === 'ok' ? 'ok' : 'muted'}`;
      kLine.textContent = outcome.text;
    }
    back.hidden = true;
    main.textContent = t.done;
    return;
  }

  // error
  setLed(led, t.resultFailed, 's-bad');
  text.hidden = true;
  kLine.hidden = false;
  kLine.className = 'modal-alert bad';
  kLine.textContent = work.message;
  back.textContent = t.backTo(code);
  main.textContent = t.retry;
}

// --- spool picker -----------------------------------------------------------------------------------------------

function pickerSlot() {
  return picker ? slotInfo(picker.amsId, picker.trayId) : null;
}

function pickerCandidates() {
  if (!picker || !Array.isArray(picker.spools)) return [];
  return spoolCandidates(picker.spools, pickerSlot(), latestSlots, picker.mode, t);
}

async function openPicker() {
  if (!inspectedSlot || busy.slot) return;
  const info = slotInfo(inspectedSlot.amsId, inspectedSlot.trayId);
  const actions = slotActions(info, slotContext());
  if (!actions.primary || !actions.enabled) return;
  picker = {
    mode: actions.primary,
    amsId: inspectedSlot.amsId,
    trayId: inspectedSlot.trayId,
    spools: null,
    loading: true,
    error: null,
    material: null,
    selectedId: null,
  };
  renderSlotModal();
  renderPicker();
  try {
    const answer = await apiRequest(`/api/spools?limit=${SPOOL_PAGE_LIMIT}`);
    if (!picker) return;
    picker.spools = Array.isArray(answer?.spools) ? answer.spools : [];
    picker.error = null;
    // Preselect the slot's own spool when it is among the candidates (a Bambu slot has only that one).
    const candidates = pickerCandidates();
    const preselect = candidates.find((c) => c.current) ?? (candidates.length === 1 ? candidates[0] : null);
    if (preselect && preselect.missing.length === 0) picker.selectedId = preselect.spool.id;
  } catch (error) {
    if (!picker) return;
    if (refusal(error)) return;
    picker.error = (error instanceof RequestError && error.apiMessage) || t.actionFailed;
  } finally {
    if (picker) {
      picker.loading = false;
      renderPicker();
    }
  }
}

function closePicker() {
  picker = null;
  $('modal-picker').hidden = true;
  renderSlotModal();
}

/** The whole picker; called on opening, loading, a chip and a selection – not on every snapshot (scroll stays). */
function renderPicker() {
  const modal = $('modal-picker');
  if (!picker) {
    modal.hidden = true;
    return;
  }
  modal.hidden = false;
  const info = pickerSlot();
  const code = slotCode(picker.amsId, picker.trayId, t);
  $('mk-title').textContent = picker.mode === 'link' ? t.pickerLinkTitle(code) : t.pickerTitle(code);
  const reported = typeof info?.reported?.tray_type === 'string' ? info.reported.tray_type.trim() : '';
  const hint = reported ? [t.pickerReports(reported)] : [];
  hint.push(
    picker.mode === 'link'
      ? t.pickerLinkHint
      : info?.reported?.bambu === true
        ? t.pickerBambuHint
        : t.pickerHint,
  );
  $('mk-hint').textContent = hint.join(' · ');

  const candidates = pickerCandidates();
  const chips = materialChips(candidates, reported);
  if (picker.material !== null && !chips.some((chip) => chip.material === picker.material)) {
    picker.material = null;
  }
  const chipRow = $('mk-chips');
  chipRow.replaceChildren();
  chipRow.hidden = chips.length < 2;
  const addChip = (label, count, material) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.setAttribute('aria-pressed', picker.material === material ? 'true' : 'false');
    const name = document.createElement('span');
    name.textContent = label;
    const figure = document.createElement('span');
    figure.className = 'chip-count';
    figure.textContent = String(count);
    chip.append(name, figure);
    chip.addEventListener('click', () => {
      if (!picker) return;
      picker.material = material;
      renderPicker();
      $('mk-list').scrollTop = 0;
    });
    chipRow.append(chip);
  };
  addChip(t.pickerAll, candidates.length, null);
  for (const chip of chips) addChip(chip.material || t.unknownValue, chip.count, chip.material);

  const list = $('mk-list');
  list.replaceChildren();
  const shown = filterCandidates(candidates, picker.material);
  if (picker.loading || picker.error || shown.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'picker-empty';
    const line = document.createElement('span');
    line.className = 'picker-empty-line';
    line.textContent = picker.loading ? t.pickerLoading : picker.error ? picker.error : t.pickerEmpty;
    empty.append(line);
    if (!picker.loading && !picker.error) {
      const sub = document.createElement('span');
      sub.className = 'picker-empty-hint';
      sub.textContent = t.pickerEmptyHint;
      empty.append(sub);
    }
    list.append(empty);
  } else {
    for (const candidate of shown) list.append(buildPickRow(candidate));
  }
  renderPickerActions();
}

function buildPickRow(candidate) {
  const { spool } = candidate;
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'pick-row';
  row.dataset.spoolId = String(spool.id);
  row.setAttribute('aria-pressed', picker?.selectedId === spool.id ? 'true' : 'false');
  row.disabled = candidate.missing.length > 0;
  row.addEventListener('click', () => {
    if (!picker || row.disabled) return;
    picker.selectedId = spool.id;
    for (const other of $('mk-list').querySelectorAll('.pick-row')) {
      other.setAttribute('aria-pressed', other === row ? 'true' : 'false');
    }
    renderPickerActions();
  });

  const color = cssColor(spool.color_hex);
  const ring = document.createElement('span');
  ring.className = color ? `spool${isDarkColor(color) ? ' is-dark' : ''}` : 'spool empty';
  if (color) ring.style.setProperty('--c', color);

  const main = document.createElement('span');
  main.className = 'pick-main';
  const name = document.createElement('span');
  name.className = 'pick-name';
  name.textContent = spool.name || t.unknownValue;
  const meta = document.createElement('span');
  if (candidate.missing.length > 0) {
    meta.className = 'pick-meta is-missing';
    meta.textContent = candidate.missing.map((key) => t.pickerMissing[key]).join(' · ');
  } else {
    meta.className = 'pick-meta';
    meta.textContent = [spool.maker, spool.material, spool.color_name]
      .filter((part) => typeof part === 'string' && part.trim())
      .join(' · ');
  }
  main.append(name, meta);

  const right = document.createElement('span');
  right.className = 'pick-right';
  if (candidate.current) right.append(buildLed(t.pickerCurrent, 's-print'));
  else if (candidate.heldBy) right.append(buildLed(t.pickerInSlot(candidate.heldBy), 's-wait'));
  const fill = spoolFill(spool, lang);
  if (fill?.grams) {
    const grams = document.createElement('span');
    grams.className = `slot-pct mono${fill.low ? ' is-low' : ''}`;
    grams.textContent = fill.grams;
    right.append(grams);
    if (fill.percent !== null) {
      const bar = document.createElement('span');
      bar.className = `fill-bar${fill.low ? ' is-low' : ''}`;
      const barFill = document.createElement('i');
      barFill.style.setProperty('--p', `${fill.percent}%`);
      bar.append(barFill);
      right.append(bar);
    }
  }

  row.append(ring, main, right);
  return row;
}

/** The picker's buttons; also on every render, as the slot may change while it is open. */
function renderPickerActions() {
  if (!picker) return;
  const back = $('btn-picker-back');
  back.textContent = t.backTo(slotTitleOf(picker.amsId, picker.trayId));
  const confirm = $('btn-picker-confirm');
  confirm.textContent = picker.mode === 'link' ? t.pickerLinkConfirm : t.pickerConfirm;
  const actions = slotActions(pickerSlot(), slotContext());
  const selected = pickerCandidates().find((c) => c.spool.id === picker.selectedId) ?? null;
  confirm.disabled =
    stopped ||
    busy.slot ||
    picker.loading ||
    selected === null ||
    selected.missing.length > 0 ||
    actions.primary !== picker.mode ||
    !actions.enabled;
}

/** The job whose details are open, as the latest queue overview shows it, or `null`. */
function inspectedJob() {
  if (inspectedJobId === null || !Array.isArray(latestQueue?.jobs)) return null;
  return latestQueue.jobs.find((j) => j.id === inspectedJobId) ?? null;
}

function openJobDetails(jobId) {
  inspectedJobId = jobId;
  jobWork = null;
  jobNotice = null;
  renderJobModal();
}

function closeJobDetails() {
  abandonShownJobAction();
  inspectedJobId = null;
  jobWork = null;
  jobNotice = null;
  renderAll();
}

/**
 * Gives up the action of the job whose details are open (Close, the backdrop, Escape, the way back of the work
 * view): its request is aborted and no late answer changes the page (`jobAnswerTarget`); the queue, read again,
 * shows what the bridge did. A card's action for another job runs on.
 */
function abandonShownJobAction() {
  const run = busy.job;
  if (run === null || run.id !== inspectedJobId) return;
  busy.job = null;
  run.controller.abort();
}

/** The word of a job action for buttons and the failed-action view. */
function jobActionLabel(action) {
  return (
    {
      start: t.startJob,
      release: t.releaseJob,
      hold: t.holdJob,
      up: t.moveUp,
      down: t.moveDown,
      requeue: t.requeueJob,
      delete: t.deleteJob,
    }[action] ?? t.retry
  );
}

/** A button's text: the busy word while its action runs. */
function jobButtonText(jobId, action, label) {
  return busy.job?.id === jobId && busy.job.action === action ? (own(t.jobBusy, action) ?? label) : label;
}

function renderJobModal() {
  const modal = $('modal-job');
  const job = inspectedJob();
  shownDetailsJob = job;
  const ended = job !== null && own(ENDED_TONES, job.status) !== undefined;
  const queued = job?.status === 'QUEUED';
  // A job that started, or is gone, closes its details; an ended one shows the history's details.
  if (!queued && !ended) {
    inspectedJobId = null;
    jobWork = null;
    jobNotice = null;
    modal.hidden = true;
    return;
  }

  modal.hidden = false;
  const thumb = $('mj-thumb');
  if (job.has_thumbnail) {
    const url = `/api/jobs/${job.id}/thumbnail`;
    if (thumb.getAttribute('src') !== url) thumb.setAttribute('src', url);
    thumb.hidden = false;
  } else {
    thumb.hidden = true;
  }

  const badges = $('mj-badges');
  badges.replaceChildren();
  if (queued) {
    const holdBadge = document.createElement('span');
    holdBadge.className = `badge ${job.on_hold ? 'badge-hold' : 'badge-released'}`;
    holdBadge.textContent = job.on_hold ? t.holdBadge : t.releasedBadge;
    const pfState = own(PREFLIGHT_TONES, job.preflight) ? job.preflight : 'pending';
    badges.append(holdBadge, buildLed(t.preflightState[pfState], PREFLIGHT_TONES[pfState]));
  } else {
    badges.append(buildLed(own(t.jobStatus, job.status) ?? job.status, ENDED_TONES[job.status]));
  }

  const name = jobDisplayName(job, t);
  $('mj-title').textContent = name;

  const facts = [];
  if (queued && job.queue_position !== null) facts.push(`#${job.queue_position}`);
  const dur = formatSeconds(queued ? job.estimated_time_s : actualPrintDurationSeconds(job));
  if (dur) facts.push(dur);
  const grams = formatGrams(job.weight_grams, lang);
  if (grams) facts.push(grams);
  const plateLabel = plateTypeName(job.plate_type, t, false);
  if (plateLabel) facts.push(plateLabel);
  if (typeof job.nozzle_diameter === 'number') facts.push(t.nozzleShort(job.nozzle_diameter));
  $('mj-facts').textContent = facts.join(' · ');

  $('mj-view-details').hidden = jobWork !== null;
  $('mj-view-work').hidden = jobWork === null;
  if (jobWork) {
    renderJobWork(job, name);
    return;
  }

  // A refused release: the bridge's message, and the blockers unless the checks below list them already. A re-check
  // with another result (a spool swapped, the plate type set) makes it stale: it goes.
  if (jobNotice?.jobId === job.id && jobNotice.preflight !== preflightKey(job)) jobNotice = null;
  const notice = jobNotice && jobNotice.jobId === job.id ? jobNotice : null;
  const noticeEl = $('mj-notice');
  noticeEl.hidden = notice === null;
  if (notice) {
    noticeEl.className = notice.kind === 'blocked' ? 'modal-alert bad' : 'modal-alert warn';
    $('mj-notice-text').textContent = notice.message || t.actionFailed;
    const list = $('mj-notice-list');
    list.replaceChildren();
    const showBlockers = notice.kind === 'blocked' && !(queued && job.preflight === 'blocked');
    list.hidden = !showBlockers || notice.blockers.length === 0;
    if (showBlockers) {
      for (const blocker of notice.blockers) {
        const li = document.createElement('li');
        li.textContent = blocker;
        list.append(li);
      }
    }
  }

  const holdText = queued && job.on_hold ? holdReasonText(job.hold_reason, t, true) : null;
  $('mj-hold-reason').hidden = holdText === null;
  $('mj-hold-reason').textContent = holdText ?? '';

  // Whether it starts and why it waits: a released job, or one whose release would not start it right away.
  const outlook = queued ? startOutlook(job, latestQueue, latestSnapshot) : null;
  const release = queued ? releaseAction(job, outlook) : null;
  const waitEl = $('mj-wait');
  const waits = queued && (!job.on_hold || release === 'release') && outlook.reason;
  const startsNext = queued && !job.on_hold && outlook.startsNow;
  waitEl.hidden = !waits && !startsNext;
  waitEl.className = startsNext ? 'modal-alert next' : 'modal-alert';
  waitEl.textContent = startsNext ? t.startsNow : waits ? (startWaitText(outlook.reason) ?? '') : '';

  // An ended job (its result is the badge above, time and grams the facts): when it ended, the outcome, why it failed.
  const endedGrid = $('mj-ended');
  endedGrid.replaceChildren();
  if (ended) {
    const endedAt = clock(job.finished_at ?? job.updated_at);
    if (endedAt) appendFact(endedGrid, t.jobEndedLabel, endedAt, { mono: true });
    if (job.outcome === 'good' || job.outcome === 'bad') {
      appendFact(
        endedGrid,
        t.jobOutcomeLabel,
        job.outcome === 'good' ? t.plateConfirmOutcomeGood : t.plateConfirmOutcomeBad,
      );
    }
    const reason = job.status === 'FAILED' ? failureReasonText(job.failure_reason, t) : null;
    if (reason) appendFact(endedGrid, t.jobReasonLabel, reason);
  }
  endedGrid.hidden = endedGrid.childElementCount === 0;

  const chips = jobFilamentChips(job, t, lang);
  const filWrap = $('mj-filaments-wrap');
  const filList = $('mj-filaments');
  filList.replaceChildren();
  filWrap.hidden = chips.length === 0;
  for (const chip of chips) filList.append(buildFilamentChip(chip));

  $('mj-checks-wrap').hidden = !queued;
  const checkList = $('mj-checks');
  checkList.replaceChildren();
  if (queued) {
    const plateType = latestQueue?.plate?.type ?? latestSnapshot?.plate?.type ?? null;
    const checks = summarizePreflightChecks(job, plateType, t);
    $('mj-pending').hidden = checks.length > 0;
    for (const item of checks) {
      const li = document.createElement('li');
      li.className = `check-item is-${item.tone}`;
      const mark = document.createElement('span');
      mark.className = 'check-mark';
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = item.tone === 'pass' ? '✓' : item.tone === 'warn' ? '!' : '×';
      const text = document.createElement('span');
      text.className = 'check-text';
      text.textContent = item.text;
      li.append(mark, text);
      if (item.colorHex) {
        const dot = document.createElement('span');
        dot.className = `spool spool-xs${isDarkColor(item.colorHex) ? ' is-dark' : ''}`;
        dot.style.setProperty('--c', item.colorHex);
        li.append(dot);
      }
      checkList.append(li);
    }
  }

  // The actions: start or release (or hold a released job), move, re-check, delete; queue again for an ended job.
  const jobBusy = busy.job !== null;
  const locked = stopped || jobBusy;
  const main = $('btn-job-main');
  const hint = $('mj-main-hint');
  hint.hidden = true;
  if (ended) {
    main.hidden = false;
    main.className = 'btn btn-primary job-rail-main';
    main.textContent = jobButtonText(job.id, 'requeue', t.requeueJob);
    main.dataset.action = 'requeue';
    hint.hidden = false;
    // Its file is gone (old ended jobs lose theirs): greyed out, the hint in the same place says why.
    hint.textContent = canRequeue(job) ? t.requeueHint : t.requeueNoFile;
  } else if (release) {
    main.hidden = false;
    main.className = 'btn btn-primary job-rail-main';
    main.textContent = jobButtonText(job.id, release, release === 'start' ? t.startJob : t.releaseJob);
    main.dataset.action = release;
  } else if (!job.on_hold) {
    main.hidden = false;
    main.className = 'btn btn-secondary job-rail-main';
    main.textContent = jobButtonText(job.id, 'hold', t.holdJob);
    main.dataset.action = 'hold';
  } else {
    main.hidden = true;
    main.dataset.action = '';
  }
  main.disabled =
    locked ||
    (ended && !canRequeue(job)) ||
    ((main.dataset.action === 'start' || main.dataset.action === 'release') && releaseHeldBack());
  // Beside the release: "Power off after the print", for any job that has not ended (a plug set up).
  renderPowerOffSwitch($('mj-power-off'), queued ? job : null, locked);

  const moves = moveOptions(job, latestQueue);
  $('mj-move').hidden = !queued;
  const up = $('btn-job-up');
  const down = $('btn-job-down');
  up.textContent = jobButtonText(job.id, 'up', t.moveUp);
  down.textContent = jobButtonText(job.id, 'down', t.moveDown);
  up.disabled = locked || !moves.up;
  down.disabled = locked || !moves.down;

  const recheckBtn = $('btn-job-recheck');
  recheckBtn.hidden = !queued;
  recheckBtn.textContent = busy.recheckJobId === job.id ? t.rechecking : t.recheckLong;
  recheckBtn.disabled = locked || busy.recheckJobId !== null;

  const deleteBtn = $('btn-job-delete');
  deleteBtn.textContent = t.deleteJob;
  deleteBtn.disabled = locked;
  // Close stays usable while an action runs: it gives the action up (`abandonShownJobAction`).
}

/**
 * A job's switch "Power off after the print" (`powerOffAfterView`): hidden without a plug or for an ended job; the
 * job it stands for in `data-job-id`; waits while a change of it or (`locked`) a job action runs.
 */
function renderPowerOffSwitch(row, job, locked) {
  const view = powerOffAfterView(job, latestPlug, powerOffWork, latestQueue);
  row.hidden = view === null;
  // While it is on and another job is released to follow, the bridge leaves the plug on: said under the row.
  $(`${row.id}-hint`).hidden = !view?.skipped;
  if (view === null) {
    delete row.dataset.jobId;
    return;
  }
  row.dataset.jobId = String(job.id);
  row.setAttribute('aria-checked', view.on ? 'true' : 'false');
  row.disabled = stopped || locked || powerOffWork !== null;
}

/**
 * Turns a job's "Power off after the print" over (`PUT /api/jobs/{id}/power-off-after`): the switch shows the new
 * state at once and waits for the answer; a refusal (the job ended meanwhile) shows the bridge's message in the
 * banner and the switch goes back to what the job says.
 */
async function togglePowerOffAfter(row) {
  const jobId = Number(row.dataset.jobId);
  if (stopped || powerOffWork !== null || row.disabled || !Number.isInteger(jobId)) return;
  const value = row.getAttribute('aria-checked') !== 'true';
  powerOffWork = { jobId, value };
  renderAll();
  try {
    const job = await apiPut(`/api/jobs/${jobId}/power-off-after`, { value });
    if (Number.isInteger(job?.id)) latestQueue = withJob(latestQueue, job);
  } catch (error) {
    if (!refusal(error)) showActionError(error);
    void refreshQueue();
  } finally {
    powerOffWork = null;
    renderAll();
  }
}

/** The work view of the job details: the delete confirmation, the run-out prompt, or a failed action with "Try again". */
function renderJobWork(job, name) {
  const work = jobWork;
  const led = $('mj-work-led');
  const text = $('mj-work-text');
  const error = $('mj-work-error');
  const back = $('btn-job-work-back');
  const main = $('btn-job-work-main');
  const running = busy.job?.id === job.id;
  // The way back stays usable while the action runs: it gives the action up, like Close.
  main.disabled = stopped || running;
  // The delete confirm puts its danger button on the left, away from where "Delete" stood in the rail on the right,
  // and "Cancel" where "Delete" was: a second tap on "Delete" can never confirm. The run-out prompt does the same for
  // "Release" (in the rail on the right, or on the card): a double tap never releases anyway.
  $('mj-work-actions').classList.toggle(
    'is-danger-left',
    work.kind === 'confirm-delete' || work.kind === 'confirm-runout',
  );
  error.className = work.kind === 'confirm-runout' ? 'modal-alert warn runout-lines' : 'modal-alert bad';

  if (work.kind === 'confirm-delete') {
    setLed(led, '', '');
    $('mj-work-title').textContent = t.deleteTitle;
    text.hidden = false;
    text.textContent = t.deleteBody(name);
    error.hidden = true;
    back.textContent = t.cancelAction;
    main.className = 'btn btn-danger modal-btn modal-btn-primary';
    main.textContent = jobButtonText(job.id, 'delete', t.deleteConfirm);
    return;
  }

  if (work.kind === 'confirm-runout') {
    // What will likely run out, one line per spool (slot, material, what is left, what the queue needs), in the
    // warning tone; that it can be swapped during the print; "Release anyway" on the left, "Cancel" on the right.
    setLed(led, '', '');
    $('mj-work-title').textContent = t.runoutTitle;
    error.hidden = false;
    error.replaceChildren(
      ...runoutLines(work.runout, work.shownJob ?? job, t, lang, latestSnapshot).map((line) => {
        const row = document.createElement('span');
        row.className = 'runout-line';
        row.textContent = line;
        return row;
      }),
    );
    text.hidden = false;
    text.textContent = t.runoutBody;
    back.textContent = t.cancelAction;
    main.className = 'btn btn-primary modal-btn modal-btn-primary';
    const label = own(t.runoutConfirm, work.action) ?? t.runoutConfirm.release;
    main.textContent = jobButtonText(job.id, work.action, label);
    return;
  }

  // error
  setLed(led, t.resultFailed, 's-bad');
  $('mj-work-title').textContent = jobActionLabel(work.action);
  text.hidden = true;
  error.hidden = false;
  error.textContent = work.message;
  back.textContent = t.backTo(name);
  main.className = 'btn btn-primary modal-btn modal-btn-primary';
  main.textContent = running ? (own(t.jobBusy, work.action) ?? t.retry) : t.retry;
}

function closeModals() {
  abandonShownJobAction();
  platePickerOpen = false;
  inspectedSlot = null;
  slotWork = null;
  slotNote = null;
  picker = null;
  inspectedJobId = null;
  jobWork = null;
  jobNotice = null;
  $('modal-plate-type').hidden = true;
  $('modal-slot').hidden = true;
  $('modal-picker').hidden = true;
  $('modal-job').hidden = true;
  plugSheetOpen = false;
  plugFailure = null;
  $('modal-plug').hidden = true;
}

/** What the plug says of the printer's power now (`printerPower`). */
function currentPower() {
  return printerPower(latestPlug, latestSnapshot, {
    loaded: plugLoaded,
    onSinceMs: plugOnSinceMs,
    nowMs: Date.now(),
  });
}

let startingTimer = 0;

function renderAll() {
  if (isSleeping()) return;
  const mode = derivePanelMode(latestSnapshot, latestQueue, currentPower());
  // While the printer boots: the elapsed time each second, and the alarm once PRINTER_BOOT_MS passed without a report.
  if (mode === 'power_starting' && !startingTimer) {
    startingTimer = setInterval(() => {
      if (!isSleeping()) renderAll();
    }, 1_000);
  } else if (mode !== 'power_starting' && startingTimer) {
    clearInterval(startingTimer);
    startingTimer = 0;
  }

  renderTopbar(latestSnapshot, latestQueue, mode);
  renderAmsPanel(latestSnapshot);
  renderQueueTop(mode, latestSnapshot, latestQueue);
  renderQueueList(latestSnapshot, latestQueue);
  renderPlatePickerModal();
  renderSlotModal();
  renderPickerActions();
  renderJobModal();
  renderPlugModal(mode);
}

/** The plug sheet, opened from the top bar's reading: the readings, and the switch-off on a hold. */
function renderPlugModal(mode) {
  // Without a plug, or once it is off (the main area offers the switch-on), the sheet has nothing to offer.
  if (plugSheetOpen && busy.plug === null) {
    const off = latestPlug?.state === 'off' && !latestPlug?.switch?.pending;
    if (!latestPlug?.configured || off) plugSheetOpen = false;
  }
  const modal = $('modal-plug');
  modal.hidden = !plugSheetOpen;
  if (!plugSheetOpen) return;
  const sheet = plugSheet(
    latestPlug,
    { mode, stopped, busy: busy.plug !== null, failure: plugFailure, now: new Date() },
    t,
    lang,
  );
  setLed($('mpl-state'), sheet.state.text, sheet.state.tone, sheet.state.live);
  $('mpl-stale').textContent = sheet.stale ?? '';
  const facts = $('mpl-facts');
  facts.replaceChildren();
  for (const fact of sheet.facts) appendFact(facts, fact.label, fact.value, { mono: fact.mono });
  // The hints, one per line: the failure of the last switch in red, the rest as warnings.
  const note = $('mpl-note');
  note.hidden = sheet.notes.length === 0;
  note.className = `modal-alert plug-notes ${sheet.notes.some((n) => n.tone === 'bad') ? 'bad' : 'warn'}`;
  note.textContent = sheet.notes.map((n) => n.text).join('\n');
  const offBtn = $('btn-power-off');
  offBtn.hidden = !sheet.offShown;
  offBtn.disabled = !sheet.offEnabled;
  // A held button keeps its kind until the hold ends (`attachHold`); the attribute is part of the layout.
  offBtn.dataset.hold = sheet.offHold;
  offBtn.classList.toggle('is-emergency', sheet.offHold === 'emergency');
  $('power-off-label').textContent = busy.plug === 'off' ? t.plug.switchingOff : t.plug.switchOff;
  $('power-off-hold-hint').textContent =
    sheet.offHold === 'emergency'
      ? t.plug.emergencyHold(Math.round(plugOffHoldMs('emergency') / 1000))
      : holdHintText(PLUG_HOLD_MS, t, lang);
}

function closePlugSheet() {
  plugSheetOpen = false;
  plugFailure = null;
  renderAll();
}

// --- actions --------------------------------------------------------------------------------------------------

/** How long the panel waits for a switch's answer: the bridge waits up to 5 s for the plug to follow. */
const PLUG_SWITCH_TIMEOUT_MS = 12_000;

/** Takes the plug's status (`GET /api/plug`, the live `plug` message, a switch's answer). */
function applyPlug(plug) {
  const next = plug !== null && typeof plug === 'object' ? plug : null;
  if (plugWentOn(latestPlug, next)) plugOnSinceMs = Date.now();
  // A failed switch is told until the plug's state changes.
  if (latestPlug?.state !== next?.state) plugFailure = null;
  latestPlug = next;
  plugLoaded = true;
  renderAll();
}

async function refreshPlug() {
  if (stopped) return;
  try {
    applyPlug(await apiRequest('/api/plug'));
  } catch (error) {
    if (refusal(error)) return;
    // A bridge without the route has no plug; any other failure: the live message or the next read tells.
    if (error?.status === 404) latestPlug = null;
    if (!plugLoaded) {
      plugLoaded = true;
      renderAll();
    }
  }
}

/**
 * Switches the plug: `on` from the off view's button (one tap: switching on is harmless), `off` from the plug sheet's
 * hold. A refusal shows the bridge's text where the switch was asked for; the plug is read again either way.
 */
async function switchPlug(state, { emergency = false } = {}) {
  if (stopped || busy.plug !== null) return;
  busy.plug = state;
  plugFailure = null;
  renderAll();
  try {
    // `emergency` only for an off held 10 s while the printer prints; a 409 `plug.off_needs_emergency` (a print began
    // during a 2 s hold) shows the bridge's text, and the plug read again turns the button to the 10 s hold.
    const body = state === 'off' && emergency ? { state, emergency: true } : { state };
    const result = await apiPost('/api/plug/switch', body, { signal: timeLimit(PLUG_SWITCH_TIMEOUT_MS) });
    if (state === 'on') plugOnSinceMs = Date.now();
    if (state === 'off') plugSheetOpen = false;
    if (result?.plug) applyPlug(result.plug);
  } catch (error) {
    if (!refusal(error)) {
      plugFailure =
        (error instanceof RequestError ? plugSwitchFailure(error.apiMessage, error.details) : null) ??
        t.plug.failed;
      void refreshPlug();
    }
  } finally {
    busy.plug = null;
    renderAll();
  }
}

async function refreshQueue(signal = undefined) {
  if (stopped) return;
  try {
    latestQueue = await apiRequest('/api/queue', signal ? { signal } : {});
    renderAll();
  } catch (error) {
    refusal(error);
  }
}

async function refreshSlots() {
  if (stopped) return;
  try {
    const answer = await apiRequest('/api/slots');
    if (Array.isArray(answer?.slots)) {
      latestSlots = answer.slots;
      slotsAvailable = true;
      slotsFreshness = slotFreshness(answer);
    }
    renderAll();
  } catch (error) {
    if (refusal(error)) return;
    if (isAwaitingSlots(error)) {
      // Not "slots off": the printer has not yet said what is in the AMS; the list of before stays, marked.
      slotsFreshness = { fresh: false, since: slotsFreshness.since, reason: 'awaiting_slots' };
      renderAll();
    } else if (error instanceof RequestError && error.status === 503) {
      slotsAvailable = false;
      renderAll();
    }
  }
}

/**
 * The AMS card's refresh: the bridge reads the spool copy from the app again (`POST /api/app-access/refresh`; a copy
 * that changed sends the slots on the live feed), then the panel reads the slots itself, for a feed that is not live.
 * A failure is a passing notice; the AMS view stays as it was.
 */
async function refreshSpoolCopy() {
  if (!amsRefreshEnabled({ stopped, refreshing: busy.amsRefresh, appAccess })) return;
  busy.amsRefresh = true;
  const started = performance.now();
  renderAll();
  try {
    const answer = await apiPost('/api/app-access/refresh');
    if (answer && typeof answer === 'object') appAccess = answer;
    clearNotice('action');
    await refreshSlots();
  } catch (error) {
    showActionError(error);
  } finally {
    const rest = AMS_REFRESH_MIN_MS - (performance.now() - started);
    if (rest > 0) await new Promise((resolve) => setTimeout(resolve, rest));
    busy.amsRefresh = false;
    renderAll();
  }
}

async function refreshAppAccess() {
  if (stopped) return;
  try {
    appAccess = await apiRequest('/api/app-access');
    renderAll();
  } catch (error) {
    // Unknown: the actions stay offered and the bridge says why it refuses.
    refusal(error);
  }
}

/** Takes the slot list of a live `slots` message; notes a release the panel did not ask for on the open slot. */
function applySlots(slots, event, freshness) {
  latestSlots = slots;
  slotsAvailable = true;
  slotsFreshness = freshness ?? slotFreshness(null);
  if (
    event?.kind === 'released' &&
    event.reason !== 'released' &&
    inspectedSlot &&
    event.ams_id === inspectedSlot.amsId &&
    event.tray_id === inspectedSlot.trayId
  ) {
    slotNote = { key: slotKey(event.ams_id, event.tray_id), text: releaseReasonText(event.reason, t) };
  }
  if (!isSleeping()) renderAll();
}

/** Replaces one slot of the list with the bridge's answer (the live message follows). */
function mergeSlot(slot) {
  if (!slot || typeof slot.ams_id !== 'number' || typeof slot.tray_id !== 'number') return;
  const list = Array.isArray(latestSlots) ? latestSlots : [];
  const index = list.findIndex((s) => s.ams_id === slot.ams_id && s.tray_id === slot.tray_id);
  latestSlots = index === -1 ? [...list, slot] : list.map((s, i) => (i === index ? slot : s));
}

/** The picker's confirm: assign (`PUT`) or link (`POST …/link`) the selected spool. */
function confirmPicker() {
  if (!picker || busy.slot) return;
  const spool = picker.spools?.find((s) => s.id === picker.selectedId) ?? null;
  if (!spool) return;
  const { mode, amsId, trayId } = picker;
  picker = null;
  $('modal-picker').hidden = true;
  inspectedSlot = { amsId, trayId };
  void runSlotAction(mode, spool);
}

async function runSlotAction(action, spool) {
  if (stopped || busy.slot || !inspectedSlot) return;
  const { amsId, trayId } = inspectedSlot;
  const info = slotInfo(amsId, trayId);
  busy.slot = true;
  slotNote = null;
  // A slot with an original Bambu spool is never written: the bridge only compares the spool ID.
  const writes = action === 'assign' && info?.reported?.bambu !== true;
  slotWork = { kind: 'progress', action, spool, writes, startedMs: Date.now() };
  renderAll();
  // A re-read takes 20 to 40 s: the elapsed time counts up meanwhile.
  const ticker = action === 'reread' ? setInterval(() => renderSlotModal(), 1_000) : null;
  try {
    if (action === 'check' || action === 'reread') {
      const result = await apiPost(`/api/slots/${amsId}/${trayId}/${action}`);
      mergeSlot(result?.slot);
      slotWork = { kind: 'result', action, spool: null, slot: result?.slot ?? null };
    } else if (action === 'assign') {
      const result = await apiPut(`/api/slots/${amsId}/${trayId}`, { spool_id: spool.id });
      mergeSlot(result?.slot);
      const kProfile = result?.k_profile ?? null;
      if (kProfile && kProfile.status !== 'failed') {
        knownKProfiles.set(slotKey(amsId, trayId), { cali_idx: kProfile.cali_idx, name: kProfile.name });
      } else {
        knownKProfiles.delete(slotKey(amsId, trayId));
      }
      slotWork = { kind: 'result', action, spool, kProfile };
    } else if (action === 'link') {
      const uuid = info?.reported?.tray_uuid;
      if (typeof uuid !== 'string' || !uuid) throw new RequestError(409, null);
      await apiPost(`/api/spools/${spool.id}/link`, { bambu_tray_uuid: uuid });
      slotWork = { kind: 'result', action, spool };
      void refreshSlots();
    } else {
      const slot = await apiDelete(`/api/slots/${amsId}/${trayId}`);
      mergeSlot(slot);
      knownKProfiles.delete(slotKey(amsId, trayId));
      slotWork = null;
      slotNote = { key: slotKey(amsId, trayId), text: t.releaseReasons.released };
    }
    clearNotice('action');
  } catch (error) {
    if (refusal(error)) {
      slotWork = null;
    } else if (isAwaitingSlots(error)) {
      // A passing state, not a failure: back to the details with the hint; the list says when the AMS is known.
      slotWork = null;
      slotNote = { key: slotKey(amsId, trayId), text: t.slotReasons.awaiting_slots };
      slotsFreshness = { fresh: false, since: slotsFreshness.since, reason: 'awaiting_slots' };
      void refreshSlots();
    } else {
      const message = (error instanceof RequestError && error.apiMessage) || t.actionFailed;
      slotWork = { kind: 'error', action, spool, message };
    }
  } finally {
    if (ticker !== null) clearInterval(ticker);
    busy.slot = false;
    renderAll();
  }
}

async function applyPlateType(type) {
  if (stopped || busy.plateType) return;
  busy.plateType = true;
  renderPlatePickerModal();
  try {
    const plate = await apiPut('/api/plate/type', { type });
    if (latestQueue) latestQueue = { ...latestQueue, plate };
    if (latestSnapshot?.plate) {
      latestSnapshot = { ...latestSnapshot, plate: { ...latestSnapshot.plate, type: plate.type } };
    }
    platePickerOpen = false;
    clearNotice('action');
    await refreshQueue();
  } catch (error) {
    showActionError(error);
  } finally {
    busy.plateType = false;
    renderAll();
  }
}

/**
 * Confirms the plate after a completed hold of a gate button: **Plate is clear** (`clear`) or **Print failed**
 * (`failed`, records the outcome `bad`). One request; the bridge refuses it while it cannot confirm.
 */
async function submitPlateConfirm(kind) {
  if (stopped || busy.plateConfirm) return;
  busy.plateConfirm = true;
  busy.plateConfirmKind = kind;
  renderAll();
  try {
    const outcome = plateConfirmOutcome(selectLastJob(latestQueue), kind);
    const plate = await apiPost('/api/plate/confirm', outcome ? { outcome } : undefined);
    if (latestQueue) latestQueue = { ...latestQueue, plate };
    if (latestSnapshot?.plate) {
      latestSnapshot = {
        ...latestSnapshot,
        plate: { ...latestSnapshot.plate, state: plate.state, since: plate.since },
      };
    }
    clearNotice('action');
    await refreshQueue();
  } catch (error) {
    showActionError(error);
  } finally {
    busy.plateConfirm = false;
    busy.plateConfirmKind = null;
    renderAll();
  }
}

async function toggleLight() {
  if (stopped || busy.light || !latestSnapshot?.connection?.reachable) return;
  busy.light = true;
  renderTopbar(latestSnapshot, latestQueue);
  try {
    const nextOn = latestSnapshot.chamber_light !== true;
    const result = await apiPost('/api/printer/light', { on: nextOn });
    if (latestSnapshot && typeof result?.chamber_light === 'boolean') {
      latestSnapshot = { ...latestSnapshot, chamber_light: result.chamber_light };
    }
    clearNotice('action');
  } catch (error) {
    showActionError(error);
  } finally {
    busy.light = false;
    renderAll();
  }
}

async function detectPlateOnBed() {
  if (stopped || busy.plateDetect || busy.plateType) return;
  busy.plateDetect = true;
  renderPlatePickerModal();
  try {
    const result = await apiPost('/api/plate/detect');
    if (latestSnapshot) {
      latestSnapshot = {
        ...latestSnapshot,
        detected_plate_id: result?.detected_plate_id ?? latestSnapshot.detected_plate_id,
        detected_plate_type: result?.detected_plate_type ?? null,
        plate: latestSnapshot.plate
          ? { ...latestSnapshot.plate, type: result?.plate_type ?? latestSnapshot.plate.type }
          : latestSnapshot.plate,
      };
    }
    if (latestQueue?.plate && result && 'plate_type' in result) {
      latestQueue = { ...latestQueue, plate: { ...latestQueue.plate, type: result.plate_type } };
    }
    clearNotice('action');
    if (result?.detected_plate_type) platePickerOpen = false;
    await refreshQueue();
  } catch (error) {
    showActionError(error);
  } finally {
    busy.plateDetect = false;
    renderAll();
  }
}

async function ignoreWarningPause() {
  if (stopped || busy.ignore || busy.pauseResume || !latestSnapshot) return;
  busy.ignore = true;
  renderAll();
  try {
    await apiPost('/api/printer/ignore');
    clearNotice('action');
    await refreshQueue();
  } catch (error) {
    showActionError(error);
  } finally {
    busy.ignore = false;
    renderAll();
  }
}

async function togglePauseResume() {
  if (stopped || busy.pauseResume || !latestSnapshot) return;
  const paused = latestSnapshot.state === 'paused';
  busy.pauseResume = true;
  renderAll();
  try {
    await apiPost(paused ? '/api/printer/resume' : '/api/printer/pause');
    clearNotice('action');
    await refreshQueue();
  } catch (error) {
    showActionError(error);
  } finally {
    busy.pauseResume = false;
    renderAll();
  }
}

async function cancelActivePrint() {
  if (stopped || busy.cancel) return;
  busy.cancel = true;
  resetHoldCancel();
  renderAll();
  try {
    const activeJob = selectActiveJob(latestQueue);
    if (activeJob) await apiPost(`/api/jobs/${activeJob.id}/cancel`);
    else await apiPost('/api/printer/stop');
    clearNotice('action');
    await refreshQueue();
  } catch (error) {
    showActionError(error);
  } finally {
    busy.cancel = false;
    renderAll();
  }
}

async function recheckJob(jobId) {
  if (stopped || busy.recheckJobId !== null || !Number.isInteger(jobId) || jobId < 1) return;
  busy.recheckJobId = jobId;
  renderAll();
  try {
    await apiPost(`/api/jobs/${jobId}/preflight`);
    clearNotice('action');
    await refreshQueue();
  } catch (error) {
    showActionError(error);
  } finally {
    busy.recheckJobId = null;
    renderAll();
  }
}

/**
 * Runs a job action through the bridge: `start` and `release` (both `POST …/release`: the bridge runs the release
 * pre-flight again and decides; the queue runner starts the job only once the plate is clear), `hold`, `up` and
 * `down` (`POST …/move`), `requeue` (an ended job as a new job on hold) and `delete`. A refused release shows its
 * blockers or the changed mapping in the job details; any other failure the bridge's message with "Try again".
 * The panel waits JOB_ACTION_TIMEOUT_MS for the answer, then shows the failure with "Try again"; closing the details
 * gives the action up (`abandonShownJobAction`). An answer changes only the details of its own job
 * (`jobAnswerTarget`): with another job's details open it goes to the banner, after it was given up nowhere.
 */
async function runJobAction(jobId, action, shownJob = null, { acknowledgeRunout = false } = {}) {
  if (stopped || busy.job !== null || !Number.isInteger(jobId) || jobId < 1) return;
  // A refusal that brought the job holds Start and Release back for a moment (`RELEASE_REFUSED_INERT_MS`).
  if ((action === 'start' || action === 'release') && releaseHeldBack()) return;
  const shown = shownJob?.id === jobId ? shownJob : null;
  const request = jobActionRequest(jobId, action, shown, acknowledgeRunout);
  if (request === null) return;
  const controller = new AbortController();
  const run = { id: jobId, action, controller, timedOut: false, shownJob: shown, acknowledgeRunout };
  const timer = setTimeout(() => {
    run.timedOut = true;
    controller.abort();
  }, JOB_ACTION_TIMEOUT_MS);
  busy.job = run;
  if (jobNotice?.jobId === jobId) jobNotice = null;
  renderAll();
  let refreshed = false;
  let showFresh = false;
  try {
    const created = await request(controller.signal);
    const target = jobAnswerTarget(run, busy.job, inspectedJobId);
    if (target !== 'ignore') clearNotice('action');
    if (target === 'details') {
      jobWork = null;
      // Done with the job: a started, released or deleted job closes its details (a moved or held one keeps them).
      const closes = action === 'start' || action === 'release' || action === 'delete';
      if (closes) inspectedJobId = null;
      if (action === 'requeue' && Number.isInteger(created?.id)) {
        // The new job waits on hold in the queue: show it there.
        inspectedJobId = null;
        viewScroll[queueView] = (queueView === 'history' ? $('history-list') : $('queue-list')).scrollTop;
        queueView = 'queue';
        freshJob = { id: created.id, until: Date.now() + FRESH_JOB_MS };
        showFresh = true;
        setTimeout(() => {
          if (freshJob?.id === created.id) {
            freshJob = null;
            renderAll();
          }
        }, FRESH_JOB_MS + 100);
      }
    }
  } catch (error) {
    if (jobAnswerTarget(run, busy.job, inspectedJobId) === 'ignore') {
      // Given up: the queue, read below, shows what the bridge did.
    } else if (refusal(error)) {
      if (inspectedJobId === jobId) jobWork = null;
    } else if ((action === 'start' || action === 'release') && runoutRefusal(error) !== null) {
      // The run-out prompt: nothing was released. The job's details show it; "Release anyway" sends the release
      // again, acknowledged. With another job's details open, the bridge's message goes to the banner.
      if (jobAnswerTarget(run, busy.job, inspectedJobId) === 'details') {
        inspectedJobId = jobId;
        jobNotice = null;
        jobWork = {
          kind: 'confirm-runout',
          action,
          runout: runoutRefusal(error),
          shownJob: run.shownJob ?? null,
        };
      } else {
        showActionError(error);
      }
    } else {
      const seen = action === 'start' || action === 'release' ? refusedReleaseJob(error) : null;
      if (seen !== null && seen.id === jobId) {
        // A release refused because the pre-flight no longer stands for what was shown: the bridge sends the job as
        // it is now, so the details show it at once (new chips, warnings and value); the queue is read after.
        latestQueue = withJob(latestQueue, seen);
        releaseInertUntil = performance.now() + RELEASE_REFUSED_INERT_MS;
        setTimeout(() => renderAll(), RELEASE_REFUSED_INERT_MS + 50);
      } else {
        // The queue first, so that the details show the job as the bridge left it (a refused release keeps its
        // result); the action stays under way meanwhile, so that Close still gives it up.
        await refreshQueue(timeLimit(QUEUE_AFTER_FAILURE_MS));
        refreshed = true;
      }
      const target = jobAnswerTarget(run, busy.job, inspectedJobId);
      if (target !== 'ignore') showJobFailure(run, error, target);
    }
  } finally {
    clearTimeout(timer);
    if (busy.job === run) busy.job = null;
  }
  if (!refreshed) await refreshQueue();
  renderAll();
  if (showFresh && freshJob !== null && queueView === 'queue') {
    $('queue-list').querySelector(`[data-job-id="${freshJob.id}"]`)?.scrollIntoView({ block: 'nearest' });
  }
}

/**
 * The request of a job action, given the signal of its time limit; it resolves to the bridge's answer. A release
 * sends the `preflight_fingerprint` of the job as it was shown (`shownJob`), none without one (an older bridge),
 * and `acknowledge_runout`: `false` asks for the run-out prompt, `true` once the person confirmed it.
 */
function jobActionRequest(jobId, action, shownJob = null, acknowledgeRunout = false) {
  if (action === 'start' || action === 'release') {
    // From the details: "Power off after the print" as their switch shows it; from a card the job keeps its value.
    const fromDetails = shownJob !== null && inspectedJobId === jobId;
    const view = fromDetails ? powerOffAfterView(shownJob, latestPlug, powerOffWork) : null;
    // The panel shows the run-out prompt: `false` until the person confirmed it (`releaseBody`).
    const body = releaseBody(shownJob, view?.on, acknowledgeRunout === true);
    return (signal) => apiPost(`/api/jobs/${jobId}/release`, body, { signal });
  }
  if (action === 'hold') return (signal) => apiPost(`/api/jobs/${jobId}/hold`, undefined, { signal });
  if (action === 'up' || action === 'down') {
    return (signal) => apiPost(`/api/jobs/${jobId}/move`, { to: action }, { signal });
  }
  if (action === 'requeue') return (signal) => apiPost(`/api/jobs/${jobId}/requeue`, undefined, { signal });
  if (action === 'delete') return (signal) => apiDelete(`/api/jobs/${jobId}`, { signal });
  return null;
}

/**
 * Shows a failed job action: in its details (`target` `details`: the blockers or the changed mapping of a refused
 * release, else the message with "Try again"; a job that started or is gone closes them) or in the banner (`banner`:
 * another job's details are open).
 */
function showJobFailure(run, error, target) {
  const { id: jobId, action } = run;
  const answer = jobActionFailure(error, run.timedOut, t);
  const failure = new RequestError(answer.status, answer.message, answer.details);
  if (target === 'banner') {
    showActionError(failure);
    return;
  }
  const fresh = Array.isArray(latestQueue?.jobs) ? latestQueue.jobs.find((j) => j.id === jobId) : undefined;
  const shown =
    fresh !== undefined && (fresh.status === 'QUEUED' || own(ENDED_TONES, fresh.status) !== undefined);
  const outcome =
    action === 'start' || action === 'release'
      ? releaseRefusal(
          { status: answer.status, message: answer.message, details: answer.details, job: answer.job },
          fresh,
        )
      : null;
  if (outcome?.kind === 'blocked' || outcome?.kind === 'mapping_changed') {
    // The details show the blockers, or the new mapping with the button still there for a second release.
    inspectedJobId = jobId;
    jobWork = null;
    jobNotice = {
      jobId,
      kind: outcome.kind,
      message: outcome.message,
      blockers: outcome.blockers,
      preflight: preflightKey(fresh),
    };
  } else if (!shown || outcome?.kind === 'gone') {
    // The job started, ended or is gone meanwhile: its details close, the bridge's message stays in the banner.
    if (inspectedJobId === jobId) inspectedJobId = null;
    jobWork = null;
    showActionError(failure);
  } else {
    inspectedJobId = jobId;
    // "Try again" sends the job as it was shown when this run started, not as it is drawn later (`jobRetry`).
    jobWork = {
      kind: 'error',
      action,
      message: answer.message || t.actionFailed,
      shownJob: run.shownJob ?? null,
      acknowledgeRunout: run.acknowledgeRunout === true,
    };
  }
}

/** Shows the waiting jobs or the history; each keeps its scroll position. */
function switchQueueView(view) {
  if (view === queueView) return;
  viewScroll[queueView] = (queueView === 'history' ? $('history-list') : $('queue-list')).scrollTop;
  queueView = view;
  renderQueueList(latestSnapshot, latestQueue);
  (view === 'history' ? $('history-list') : $('queue-list')).scrollTop = viewScroll[view] ?? 0;
}

// --- hold-to-cancel gesture -----------------------------------------------------------------------------------

const cancelBtn = $('btn-cancel');
let holdPointerId = null;
let holdStart = 0;
let holdFrame = 0;

function resetHoldCancel() {
  if (holdFrame) cancelAnimationFrame(holdFrame);
  holdFrame = 0;
  holdPointerId = null;
  holdStart = 0;
  cancelBtn.style.setProperty('--hold', '0%');
}

function tickHoldCancel() {
  if (holdPointerId === null) return;
  const ratio = Math.min(1, (performance.now() - holdStart) / HOLD_CANCEL_MS);
  cancelBtn.style.setProperty('--hold', `${Math.round(ratio * 100)}%`);
  if (ratio >= 1) {
    void cancelActivePrint();
    return;
  }
  holdFrame = requestAnimationFrame(tickHoldCancel);
}

cancelBtn.addEventListener('pointerdown', (event) => {
  if (cancelBtn.disabled || event.button > 0) return;
  holdPointerId = event.pointerId;
  holdStart = performance.now();
  try {
    cancelBtn.setPointerCapture(event.pointerId);
  } catch {
    // Ignore if capture is unavailable.
  }
  holdFrame = requestAnimationFrame(tickHoldCancel);
});

cancelBtn.addEventListener('pointermove', (event) => {
  if (event.pointerId !== holdPointerId) return;
  const rect = cancelBtn.getBoundingClientRect();
  const slop = 16;
  const inside =
    event.clientX >= rect.left - slop &&
    event.clientX <= rect.right + slop &&
    event.clientY >= rect.top - slop &&
    event.clientY <= rect.bottom + slop;
  if (!inside) resetHoldCancel();
});

cancelBtn.addEventListener('pointerup', (event) => {
  if (event.pointerId === holdPointerId) resetHoldCancel();
});
cancelBtn.addEventListener('pointercancel', resetHoldCancel);
cancelBtn.addEventListener('lostpointercapture', resetHoldCancel);
cancelBtn.addEventListener('contextmenu', (event) => event.preventDefault());

// --- hold to confirm the plate, hold to switch the printer off ----------------------------------------------------
//
// The panel stands at the printer: a hold of PLATE_HOLD_MS on a button of the plate gate confirms the plate, without
// a confirmation sheet (the app keeps its sheet, as it may confirm from afar); a hold of PLUG_HOLD_MS on the plug
// sheet's "Switch the printer off" and on the off view's "Switch the printer on" switches the plug the same way. Each
// button holds for its own duration, and its hint says it. A fill grows over
// the button while it is held; released early, moved off the button, or stopped by the state (the gate closes because
// the printer is out of sight or a job is active, a confirmation is under way; the bridge would refuse the off now,
// a print began), it runs back and nothing is sent. A press on the dimmed display holds (the kiosk helper wakes the
// display on the touch); a touch on the standby image or the black screen only wakes it and starts no hold – it lands
// on the shield, not on the button, even if the finger stays down. Animation frames run only while a finger holds the
// button.

function plateHoldContext() {
  return {
    mode: derivePanelMode(latestSnapshot, latestQueue, currentPower()),
    stopped,
    busy: busy.plateConfirm,
    powerState: kioskPowerState,
  };
}

/**
 * Makes `button` act on a hold of `holdMs`: `block(phase, token)` names why a hold may not start (`start`) or must
 * stop (`keep`), `null` when it may; `run(token)` sends the action once the hold completed and returns its promise.
 * `begin()` (optional) gives the hold's token as it starts – what the hold is for, kept until it ends – and
 * `holdMs` may be a function of it (the switch-off: 2 s, or 10 s as the emergency stop while the printer prints).
 */
function attachHold(button, { holdMs, block, run, begin = () => null }) {
  let pointerId = null;
  let startMs = 0;
  let frame = 0;
  /** What the hold under way is for (`begin()`), and how long it takes. */
  let token = null;
  let lengthMs = 0;
  /** The hold completed: the fill stays full while the confirmation runs. */
  let sent = false;
  /** The finger of a completed hold, still down: when it lifts, taps are swallowed as after a layout change. */
  let lingerId = null;

  const show = (ratio) => button.style.setProperty('--hold', `${Math.round(ratio * 100)}%`);

  function release() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    pointerId = null;
    startMs = 0;
    button.classList.remove('is-holding');
    if (!sent) show(0);
  }

  function tick() {
    frame = 0;
    if (pointerId === null) return;
    if (block('keep', token) !== null) {
      release();
      return;
    }
    const ratio = holdProgress(startMs, performance.now(), lengthMs);
    show(ratio);
    if (ratio >= 1) {
      sent = true;
      lingerId = pointerId;
      const done = token;
      release();
      void run(done).finally(() => {
        sent = false;
        show(0);
      });
      return;
    }
    frame = requestAnimationFrame(tick);
  }

  button.addEventListener('pointerdown', (event) => {
    if (button.disabled || event.button > 0 || pointerId !== null || sent) return;
    const started = begin();
    if (block('start', started) !== null) return;
    token = started;
    lengthMs = typeof holdMs === 'function' ? holdMs(started) : holdMs;
    pointerId = event.pointerId;
    startMs = performance.now();
    button.classList.add('is-holding');
    try {
      button.setPointerCapture(event.pointerId);
    } catch {
      // Ignore if capture is unavailable.
    }
    frame = requestAnimationFrame(tick);
  });
  button.addEventListener('pointermove', (event) => {
    if (event.pointerId !== pointerId) return;
    const rect = button.getBoundingClientRect();
    const slop = 16;
    const inside =
      event.clientX >= rect.left - slop &&
      event.clientX <= rect.right + slop &&
      event.clientY >= rect.top - slop &&
      event.clientY <= rect.bottom + slop;
    if (!inside) release();
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    button.addEventListener(type, (event) => {
      if (event.pointerId === pointerId) release();
    });
  }
  // The confirmation closes the gate and moves the queue up under the finger: the gate going away swallows taps
  // (`noteLayout`), and so does the lift of the finger that completed the hold, wherever it lifts – a quick second
  // tap never reaches a card's Start.
  for (const type of ['pointerup', 'pointercancel']) {
    window.addEventListener(
      type,
      (event) => {
        if (lingerId === null || event.pointerId !== lingerId) return;
        lingerId = null;
        absorbTaps(TAP_ABSORB_MS);
      },
      true,
    );
  }
  button.addEventListener('contextmenu', (event) => event.preventDefault());
}

function attachPlateHold(button, kind) {
  attachHold(button, {
    holdMs: PLATE_HOLD_MS,
    block: (phase) => plateHoldBlock(plateHoldContext(), phase),
    run: () => submitPlateConfirm(kind),
  });
}

attachPlateHold($('btn-plate-clear'), 'clear');
attachPlateHold($('btn-plate-failed'), 'failed');

function plugHoldContext() {
  return {
    plug: latestPlug,
    mode: derivePanelMode(latestSnapshot, latestQueue, currentPower()),
    stopped,
    busy: busy.plug !== null,
    powerState: kioskPowerState,
  };
}

// Switching off: 2 s, or 10 s as the emergency stop while the printer prints (owner, 2026-12-19). The kind is taken as
// the hold starts; a normal hold stops when a print begins under it, and only a 10 s hold sends `emergency`.
attachHold($('btn-power-off'), {
  begin: () => plugOffHold(latestPlug, derivePanelMode(latestSnapshot, latestQueue, currentPower())),
  holdMs: (kind) => plugOffHoldMs(kind),
  block: (phase, kind) => plugOffBlock({ ...plugHoldContext(), startedAs: kind }, phase),
  run: (kind) => switchPlug('off', { emergency: kind === 'emergency' }),
});

// Switching on is a hold too (owner, 2026-12-18): a finger that was down before the view turned to "printer off"
// never pressed this button, so it cannot complete a hold on it.
attachHold($('btn-power-on'), {
  holdMs: PLUG_HOLD_MS,
  block: (phase) => plugOnBlock(plugHoldContext(), phase),
  run: () => switchPlug('on'),
});

// --- button & modal wiring ------------------------------------------------------------------------------------

$('btn-plate-type').addEventListener('click', () => {
  if (stopped || busy.plateType) return;
  platePickerOpen = true;
  renderPlatePickerModal();
});
$('btn-plate-picker-close').addEventListener('click', () => {
  platePickerOpen = false;
  renderPlatePickerModal();
});
$('btn-plate-detect').addEventListener('click', () => void detectPlateOnBed());
$('btn-plate-clear-type').addEventListener('click', () => void applyPlateType(null));
$('modal-plate-type').addEventListener('click', (event) => {
  if (event.target === $('modal-plate-type') && !busy.plateType && !busy.plateDetect) {
    platePickerOpen = false;
    renderPlatePickerModal();
  }
});

$('btn-ext-spool').addEventListener('click', () => {
  if (!latestSnapshot) return;
  openSlotDetails(EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID);
});
$('btn-slot-close').addEventListener('click', () => closeSlotDetails());
$('modal-slot').addEventListener('click', (event) => {
  if (event.target === $('modal-slot')) closeSlotDetails();
});
$('btn-slot-assign').addEventListener('click', () => void openPicker());
$('btn-slot-check').addEventListener('click', () => void runSlotAction('check', null));
$('btn-slot-reread').addEventListener('click', () => void runSlotAction('reread', null));
$('btn-slot-release').addEventListener('click', () => {
  if (!inspectedSlot || busy.slot) return;
  const info = slotInfo(inspectedSlot.amsId, inspectedSlot.trayId);
  if (!info?.assignment) return;
  slotWork = { kind: 'confirm-release', spool: info.spool ?? null };
  renderSlotModal();
});
$('btn-work-back').addEventListener('click', () => {
  if (busy.slot) return;
  slotWork = null;
  renderSlotModal();
});
$('btn-work-main').addEventListener('click', () => {
  if (busy.slot || !slotWork) return;
  if (slotWork.kind === 'confirm-release') {
    void runSlotAction('release', slotWork.spool);
  } else if (slotWork.kind === 'error') {
    const again = ['release', 'check', 'reread'].includes(slotWork.action) || slotWork.spool;
    if (again) void runSlotAction(slotWork.action, slotWork.spool);
  } else {
    slotWork = null;
    renderSlotModal();
  }
});
$('btn-picker-back').addEventListener('click', () => closePicker());
$('btn-picker-confirm').addEventListener('click', () => confirmPicker());
$('modal-picker').addEventListener('click', (event) => {
  if (event.target === $('modal-picker')) closePicker();
});

$('btn-view-queue').addEventListener('click', () => switchQueueView('queue'));
$('btn-view-history').addEventListener('click', () => switchQueueView('history'));
$('btn-job-close').addEventListener('click', () => closeJobDetails());
$('modal-job').addEventListener('click', (event) => {
  if (event.target === $('modal-job')) closeJobDetails();
});
$('btn-job-recheck').addEventListener('click', () => {
  if (inspectedJobId !== null && busy.job === null) void recheckJob(inspectedJobId);
});
for (const id of ['mj-power-off', 'active-power-off']) {
  $(id).addEventListener('click', () => void togglePowerOffAfter($(id)));
}
$('btn-job-main').addEventListener('click', () => {
  const action = $('btn-job-main').dataset.action;
  if (inspectedJobId !== null && action) void runJobAction(inspectedJobId, action, shownDetailsJob);
});
$('btn-job-up').addEventListener('click', () => {
  if (inspectedJobId !== null) void runJobAction(inspectedJobId, 'up');
});
$('btn-job-down').addEventListener('click', () => {
  if (inspectedJobId !== null) void runJobAction(inspectedJobId, 'down');
});
$('btn-job-delete').addEventListener('click', () => {
  if (inspectedJobId === null || busy.job !== null) return;
  jobWork = { kind: 'confirm-delete' };
  renderJobModal();
});
$('btn-job-work-back').addEventListener('click', () => {
  abandonShownJobAction();
  jobWork = null;
  renderAll();
});
$('btn-job-work-main').addEventListener('click', () => {
  if (inspectedJobId === null || busy.job !== null) return;
  const retry = jobRetry(jobWork);
  if (retry !== null) {
    void runJobAction(inspectedJobId, retry.action, retry.shownJob, {
      acknowledgeRunout: retry.acknowledgeRunout === true,
    });
  }
});

$('btn-light').addEventListener('click', () => void toggleLight());
$('btn-ams-refresh').addEventListener('click', () => void refreshSpoolCopy());
$('btn-plug').addEventListener('click', () => {
  if (stopped || $('btn-plug').disabled) return;
  plugFailure = null;
  plugSheetOpen = true;
  renderAll();
});
$('btn-plug-close').addEventListener('click', () => closePlugSheet());
$('modal-plug').addEventListener('click', (event) => {
  if (event.target === $('modal-plug') && busy.plug === null) closePlugSheet();
});
$('btn-pause-resume').addEventListener('click', () => void togglePauseResume());
$('btn-ignore').addEventListener('click', () => void ignoreWarningPause());

document.addEventListener('keydown', (event) => {
  // A job action under way does not keep the sheet open: closing gives it up (`abandonShownJobAction`).
  if (
    event.key === 'Escape' &&
    !busy.plateConfirm &&
    !busy.plateType &&
    !busy.plateDetect &&
    !busy.slot &&
    busy.plug === null
  ) {
    closeModals();
    renderAll();
  }
});

// --- live printer feed with REST fallback ---------------------------------------------------------------------

const feed = {
  socket: null,
  attempt: 0,
  lastMessage: 0,
  polling: 0,
  retryTimer: 0,
  live: false,
  bridgeDown: false,
};
let pollGeneration = 0;

function applySnapshot(snapshot) {
  if (checkVersion(snapshot) !== 'ok') {
    setNotice('unsupported', t.unsupported(String(snapshot?.schema_version ?? '?')), { error: true });
    return;
  }
  clearNotice('unsupported');
  feed.bridgeDown = false;
  latestSnapshot = snapshot;

  // The inputs of the bridge's automatic re-check are part of it: after a spool swap or another plate type the
  // re-check rewrites the result and mapping of the queued jobs, and a card must show what its Start releases.
  const recheck = recheckKey(snapshot);
  const queueKey = [
    snapshot.state,
    snapshot.connection?.reachable,
    snapshot.plate?.state,
    snapshot.job?.name,
    recheck,
  ].join('|');
  const recheckChanged = lastRecheckKey !== null && recheck !== lastRecheckKey;
  lastRecheckKey = recheck;
  if (isSleeping()) {
    lastQueueKey = queueKey;
    return;
  }
  if (queueKey !== lastQueueKey) {
    lastQueueKey = queueKey;
    void refreshQueue();
  }
  if (recheckChanged) {
    // Once more when the re-check has run (it waits for the reports to settle).
    clearTimeout(recheckReadTimer);
    recheckReadTimer = setTimeout(() => {
      if (!stopped && !isSleeping()) void refreshQueue();
    }, RECHECK_SETTLE_MS);
  }

  renderAll();
}

async function pollLoop(generation) {
  const current = () => !stopped && !feed.live && feed.polling === generation;
  while (current()) {
    try {
      const snapshot = await apiRequest('/api/printer');
      if (!current()) return;
      const wasDown = feed.bridgeDown;
      applySnapshot(snapshot);
      // Without the live feed no `plug` messages arrive: read the plug with each snapshot.
      void refreshPlug();
      // While polling: every BUILD_CHECK_MS, and at once when the bridge is back.
      maybeCheckBuild(wasDown);
    } catch (error) {
      if (!refusal(error) && current()) {
        feed.bridgeDown = true;
        renderAll();
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function startPolling() {
  if (feed.polling || stopped) return;
  pollGeneration += 1;
  feed.polling = pollGeneration;
  void pollLoop(pollGeneration);
}

function stopPolling() {
  feed.polling = 0;
}

function scheduleReconnect() {
  if (stopped || feed.retryTimer) return;
  const delay = reconnectDelay(feed.attempt);
  feed.attempt += 1;
  feed.retryTimer = setTimeout(() => {
    feed.retryTimer = 0;
    void connectFeed();
  }, delay);
}

function feedDown() {
  const socket = feed.socket;
  feed.socket = null;
  feed.live = false;
  if (socket) {
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    socket.close();
  }
  if (stopped) return;
  startPolling();
  scheduleReconnect();
  // Without the live feed no `slots` messages arrive: read the list instead (and with the queue refresh).
  void refreshSlots();
  renderAll();
}

async function connectFeed() {
  if (stopped || feed.socket) return;
  let ticket;
  try {
    ticket = await fetchTicket('/api/printer/live');
  } catch (error) {
    refusal(error);
    feedDown();
    return;
  }
  if (stopped) return;
  const socket = new WebSocket(socketUrl('/api/printer/live', ticket));
  feed.socket = socket;
  feed.lastMessage = Date.now();
  socket.onmessage = (event) => {
    feed.lastMessage = Date.now();
    if (typeof event.data !== 'string') return;
    const message = parseLiveMessage(event.data);
    if (message.type === 'slots') {
      applySlots(message.slots, message.event, message.freshness);
      return;
    }
    if (message.type === 'plug') {
      applyPlug(message.plug);
      return;
    }
    if (message.type !== 'snapshot') return;
    if (!feed.live) {
      feed.live = true;
      feed.attempt = 0;
      stopPolling();
      // Every (re)connect: does the bridge serve another build of the panel now?
      maybeCheckBuild(true);
    }
    applySnapshot(message.snapshot);
  };
  socket.onclose = () => feedDown();
}

setInterval(() => {
  if (feed.socket && Date.now() - feed.lastMessage > SILENCE_MS) feedDown();
}, 15_000);

setInterval(() => {
  if (stopped || isSleeping()) return;
  void refreshQueue();
  if (!feed.live) void refreshSlots();
}, QUEUE_REFRESH_MS);

setInterval(() => {
  if (!stopped && !isSleeping()) void refreshAppAccess();
}, APP_ACCESS_REFRESH_MS);

// --- reloading after a deploy ---------------------------------------------------------------------------------
//
// The page carries the build it was served with (`<meta name="panel-build">`); the bridge names the build it serves
// now (`panel_build` of `GET /api/health`), asked at every (re)connect of the live feed and every BUILD_CHECK_MS while
// polling (and after a check that failed). A new build is noted and the page works on; it reloads once, when nobody
// can be about to touch it (`reloadDecision`): at the kiosk only while the display is in standby or off, or behind the
// standby shield after the helper's stream was lost – never while it is active or dimmed; in a browser without the
// helper with no sheet open and RELOAD_IDLE_MS without a touch. It reloads only into a page that carries the new
// build. A reload that brought the old page back is not tried again for that build (`sessionStorage`), so it never
// loops; the log says so once. The reloaded page starts in the state it was reloaded in (no frame of its loading
// view on a display in standby), until the helper names the state again.

const RELOAD_KEY = 'bruno.panel.reloadFor';
/** The display state the page was reloaded in (`reloadAsleepState`), for the fresh page's first frame. */
const RELOAD_ASLEEP_KEY = 'bruno.panel.reloadAsleep';
const loadedBuild = validBuild(document.querySelector('meta[name="panel-build"]')?.getAttribute('content'));
/** The build the bridge serves, from its last health answer; `null` until one came. */
let bridgeBuild = null;
let lastBuildCheck = Number.NEGATIVE_INFINITY;
let reloadTimer = 0;
let lastTouchMs = performance.now();
let buildRetryTimer = 0;
/** A build the page will not reload for (the old page came back, or the attempt could not be recorded). */
let reloadGivenUp = null;
/** The build the log named already as not reloaded into. */
let reloadNoted = null;

// A touch is its start and its end: a finger that rested a while counts from its lift.
for (const type of ['pointerdown', 'pointerup', 'pointercancel']) {
  window.addEventListener(
    type,
    () => {
      lastTouchMs = performance.now();
    },
    true,
  );
}

function reloadAttempted() {
  try {
    return sessionStorage.getItem(RELOAD_KEY);
  } catch {
    return null;
  }
}

/** Records the one attempt for `build`; `false` when it cannot be recorded (then the page does not reload at all). */
function recordReloadAttempt(build) {
  try {
    sessionStorage.setItem(RELOAD_KEY, build);
    return sessionStorage.getItem(RELOAD_KEY) === build;
  } catch {
    return false;
  }
}

function maybeCheckBuild(force = false) {
  if (loadedBuild === null || stopped) return;
  if (!force && performance.now() - lastBuildCheck < BUILD_CHECK_MS) return;
  lastBuildCheck = performance.now();
  void checkBuild();
}

async function checkBuild() {
  clearTimeout(buildRetryTimer);
  try {
    const health = await apiRequest('/api/health', { signal: timeLimit(5_000) });
    bridgeBuild = validBuild(health?.panel_build);
  } catch {
    // While the live feed stays up nothing else asks again: try with the rhythm of the polling.
    buildRetryTimer = setTimeout(() => maybeCheckBuild(true), BUILD_CHECK_MS);
    return;
  }
  considerReload();
}

/** Whether nobody can be about to touch the display, and how the page looks then (`reloadAsleepState`). */
function asleepState() {
  const shield = $('wake-shield');
  const shieldUp = shieldActive && !shield.hidden && !shield.classList.contains('is-waking');
  if (kioskIdleManaged)
    return kioskPowerState === 'off' ? 'off' : kioskPowerState === 'standby' && shieldUp ? 'standby' : null;
  return shieldUp ? 'shield' : null;
}

function reloadContext() {
  return {
    loaded: loadedBuild,
    current: bridgeBuild,
    attempted: reloadGivenUp === bridgeBuild ? bridgeBuild : reloadAttempted(),
    // The bridge answered the health check, and its snapshot is back: a reload into a bridge that is still starting
    // would show an error page.
    bridgeHealthy: latestSnapshot !== null && !feed.bridgeDown,
    sheetOpen: [...document.querySelectorAll('.modal-backdrop')].some((m) => !m.hidden),
    busy: Object.values(busy).some((value) => value !== false && value !== null) || holdPointerId !== null,
    pointerDown: tapGuard.downCount() > 0,
    inputFocused: document.activeElement?.matches?.('input, textarea, select, [contenteditable]') ?? false,
    idleMs: performance.now() - lastTouchMs,
    kiosk: kioskHelperSeen,
    asleep: asleepState() !== null,
  };
}

function considerReload() {
  clearTimeout(reloadTimer);
  reloadTimer = 0;
  const decision = reloadDecision(reloadContext());
  if (decision === 'wait') reloadTimer = setTimeout(considerReload, RELOAD_RECHECK_MS);
  else if (decision === 'given_up') noteReloadGivenUp(bridgeBuild);
  else if (decision === 'reload') void reloadIntoBuild(bridgeBuild);
}

/** Reloads the page, but only into one that carries `build`, and only once for it. */
async function reloadIntoBuild(build) {
  let served = null;
  try {
    const res = await fetch(location.pathname, { cache: 'no-store', signal: timeLimit(5_000) });
    if (res.ok) served = pageBuildFromHtml(await res.text());
  } catch {
    // The bridge went away again: look later.
  }
  if (served === null) {
    reloadTimer = setTimeout(considerReload, RELOAD_RECHECK_MS);
    return;
  }
  // The moment may have passed while the page was read.
  if (reloadDecision(reloadContext()) !== 'reload' || bridgeBuild !== build) {
    considerReload();
    return;
  }
  if (served !== build) {
    noteReloadGivenUp(build);
    return;
  }
  if (!recordReloadAttempt(build)) {
    noteReloadGivenUp(build, 'storage');
    return;
  }
  try {
    const asleep = reloadAsleepState(asleepState());
    if (asleep) sessionStorage.setItem(RELOAD_ASLEEP_KEY, asleep);
  } catch {
    // The fresh page then shows its loading view for a moment before the shield.
  }
  location.reload();
}

/**
 * The page does not reload for `build`: the reload brought the old page (`served`: a cache or a proxy), or – before
 * any try – the one attempt cannot be noted (`storage`: no `sessionStorage`), so a reload could loop. Said once.
 */
function noteReloadGivenUp(build, why = 'served') {
  reloadGivenUp = build;
  if (reloadNoted === build) return;
  reloadNoted = build;
  console.warn(
    why === 'storage'
      ? 'Panel: the bridge serves a new panel build, but the page cannot note a reload (no sessionStorage) and so does not reload; restart the kiosk to load it.'
      : 'Panel: the bridge serves a new panel build, but reloading did not bring it; restart the kiosk.',
  );
}

/** A page reloaded while the display slept starts asleep, before its first frame; the helper's state follows. */
function resumeAsleep() {
  let asleep = null;
  try {
    asleep = reloadAsleepState(sessionStorage.getItem(RELOAD_ASLEEP_KEY));
    sessionStorage.removeItem(RELOAD_ASLEEP_KEY);
  } catch {
    asleep = null;
  }
  if (asleep === 'standby' || asleep === 'off') applyKioskPowerState(asleep);
  else if (asleep === 'shield') coverWithShield();
  document.documentElement.classList.remove('is-booting');
}

// --- start ----------------------------------------------------------------------------------------------------

resumeAsleep();
renderAll();
startPolling();
void connectFeed();
void refreshQueue();
void refreshSlots();
void refreshPlug();
void refreshAppAccess();
