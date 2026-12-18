// The touch panel (/panel) for the server's 8-inch display (AP-45, OrcaSlicer dark look).
//
// Loaded through the kiosk loopback proxy (deploy/ansible/roles/kiosk/files/proxy.mjs), which injects the panel
// token as X-API-Key on /api/* requests and rewrites Origin/Host to loopback. The page never sees or stores a token.
//
// Layout focus:
//   - Left column: AMS management (full-width slots with remaining fill bars, slot detail modal, external spool).
//   - Right column: Print queue & plate clearance gate (compact active-print bar when printing, prominent 2-step
//     plate clearance gate when needed, full list of queued jobs with thumbnails, badges, filament chips, blockers
//     and per-job pre-flight re-check).
//
// Display idle standby & low-power sleep:
//   - Follows `bonzai-kiosk-idle.service` via SSE (`GET /kiosk/events` on the kiosk loopback proxy):
//       * `standby` (printer reachable, idle past dim+off): shows the full-screen standby image (`/kiosk/standby`,
//         fallback black) while dimmed to ~10 %, pauses UI rendering and queue polling, and absorbs the wake tap.
//       * `off` (printer unreachable, idle past dim+off, or standby past its time limit): hides the panel UI and
//         standby overlay (pure black, no static image) and pauses polling so Chromium uses minimal CPU/GPU while
//         HDMI is disabled.
//     When opened directly without the kiosk proxy, falls back to the client-side timer (`?dim=&off=`).

import {
  actualPrintDurationSeconds,
  checkVersion,
  cssColor,
  derivePanelMode,
  describePrintWarning,
  expectedEnd,
  formatClock,
  formatDuration,
  formatGrams,
  formatPercent,
  formatSeconds,
  HOLD_CANCEL_MS,
  isDarkColor,
  jobDisplayName,
  jobFilamentChips,
  parseLiveMessage,
  pickIdleTimeouts,
  pickLanguage,
  PLATE_TYPES,
  plateTypeName,
  printerDisplayName,
  reconnectDelay,
  selectActiveJob,
  selectLastJob,
  selectQueuedJobs,
  SILENCE_MS,
  slotDisplayLines,
  slotLabel,
  summarizePreflightChecks,
  TEXTS,
  unitLabel,
  WARM_BED_C,
  willStartAfterConfirm,
} from './logic.js';

const POLL_MS = 5_000;
const QUEUE_REFRESH_MS = 10_000;
const BANNER_AUTO_MS = 8_000;
const WAKE_ABSORB_MS = 320;

const lang = pickLanguage(location.search, navigator.languages);
const idleConfig = pickIdleTimeouts(location.search);
const t = TEXTS[lang];
document.documentElement.lang = lang;
document.title = `bonzai · ${t.title}`;
for (const element of document.querySelectorAll('[data-t]')) {
  element.textContent = t[element.dataset.t];
}

const $ = (id) => document.getElementById(id);
$('btn-light').setAttribute('aria-label', t.lightLabel);
$('wake-shield').setAttribute('aria-label', t.wakeShieldLabel);
$('mc-out-good').textContent = t.plateConfirmOutcomeGood;
$('mc-out-bad').textContent = t.plateConfirmOutcomeBad;
$('mc-out-none').textContent = t.plateConfirmOutcomeNone;

/** A refused or failed HTTP request; `status` 0 when the bridge could not be reached. */
class RequestError extends Error {
  constructor(status, message = null) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.apiMessage = message;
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
    try {
      const body = await res.json();
      if (typeof body?.error?.message === 'string') message = body.error.message;
    } catch {
      // Non-JSON error body (e.g. proxy 502).
    }
    throw new RequestError(res.status, message);
  }
  if (res.status === 204) return null;
  return res.json();
}

async function apiPost(path, body = undefined) {
  const init = { method: 'POST' };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  return apiRequest(path, init);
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

const busy = {
  light: false,
  pauseResume: false,
  ignore: false,
  cancel: false,
  plateType: false,
  plateDetect: false,
  plateConfirm: false,
  recheckJobId: null,
};

let platePickerOpen = false;
let confirmModalOpen = false;
let confirmOutcome = 'good';
/** `{ kind: 'ams', unitId: number, slot: number } | { kind: 'external' } | null` */
let inspectedSlot = null;
let inspectedJobId = null;

// --- standby lockscreen & low-power sleep (synced with bonzai-kiosk-idle via proxy SSE) -----------------------

let offTimer = 0;
let wakeReleaseTimer = 0;
let shieldActive = false;
let kioskIdleManaged = false;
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

function wakeUiFromSleep() {
  const wasSleeping = isSleeping();
  if (!wasSleeping) return;
  document.body.classList.remove('is-sleeping');
  renderAll();
  void refreshQueue();
}

function applyKioskPowerState(nextState) {
  if (nextState !== 'active' && nextState !== 'dimmed' && nextState !== 'standby' && nextState !== 'off') {
    return;
  }
  kioskIdleManaged = true;
  clearTimeout(offTimer);
  const shield = $('wake-shield');

  if (nextState === 'standby') {
    clearTimeout(wakeReleaseTimer);
    shieldActive = true;
    shield.classList.remove('is-waking');
    shield.hidden = false;
    document.body.classList.add('is-sleeping');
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
  wakeUiFromSleep();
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
    // keep the client-side fallback timer active.
    if (source.readyState === EventSource.CLOSED) source.close();
  };
}

function scheduleWakeShield() {
  clearTimeout(offTimer);
  if (kioskIdleManaged) return;
  const totalOffSeconds = idleConfig.offSeconds > 0 ? idleConfig.dimSeconds + idleConfig.offSeconds : 0;
  if (totalOffSeconds <= 0) return;
  offTimer = setTimeout(() => {
    if (kioskIdleManaged) return;
    shieldActive = true;
    const shield = $('wake-shield');
    shield.classList.remove('is-waking');
    shield.hidden = false;
    document.body.classList.add('is-sleeping');
  }, totalOffSeconds * 1000);
}

function noteTouchActivity() {
  if (shieldActive || kioskIdleManaged) return;
  scheduleWakeShield();
}

function dismissWakeShield(event) {
  event.preventDefault();
  event.stopPropagation();
  const shield = $('wake-shield');
  if (shield.classList.contains('is-waking')) return;
  // Reveal the UI immediately on touch while keeping pointer absorption active for WAKE_ABSORB_MS so no
  // synthetic click can leak through to a control underneath.
  wakeUiFromSleep();
  shield.classList.add('is-waking');
  clearTimeout(wakeReleaseTimer);
  wakeReleaseTimer = setTimeout(() => {
    shieldActive = false;
    shield.hidden = true;
    shield.classList.remove('is-waking');
    if (!kioskIdleManaged) scheduleWakeShield();
  }, WAKE_ABSORB_MS);
}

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

const STATE_TONES = {
  idle: 's-wait',
  preparing: 's-print',
  printing: 's-print',
  paused: 's-warn',
  finished: 's-ready',
  failed: 's-bad',
  unknown: 's-done',
};

const PREFLIGHT_TONES = {
  passed: 's-ready',
  blocked: 's-bad',
  pending: 's-warn',
};

function renderTopbar(snapshot, queue) {
  $('printer-name').textContent = printerDisplayName(snapshot);

  if (!snapshot) {
    setLed($('printer-state'), '', '');
    setLed($('printer-alert'), '', '');
  } else if (!snapshot.connection?.reachable || snapshot.state === 'unknown') {
    setLed($('printer-state'), t.feed.offline, 's-bad');
    setLed($('printer-alert'), '', '');
  } else {
    const state = own(STATE_TONES, snapshot.state) ? snapshot.state : 'unknown';
    const active = state === 'printing' || state === 'preparing';
    setLed($('printer-state'), t.states[state], STATE_TONES[state], active);

    if (snapshot.door_open === true) setLed($('printer-alert'), t.doorOpen, 's-warn');
    else if (snapshot.usb_stick === false) setLed($('printer-alert'), t.usbMissing, 's-bad');
    else setLed($('printer-alert'), '', '');
  }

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

  // External spool row (always visible at bottom of AMS panel)
  const ext = snapshot?.external_spool;
  const extColor = cssColor(ext?.color_hex);
  const extPresent = Boolean(
    ext && (ext.in_use || (ext.present !== false && (ext.material || ext.name || extColor))),
  );
  const extBtn = $('btn-ext-spool');
  extBtn.className = `ext-row${ext?.in_use ? ' is-active' : ''}${!extPresent ? ' is-empty' : ''}`;
  const extSpool = $('ext-spool');
  extSpool.className = extPresent
    ? `spool spool-sm${isDarkColor(extColor) ? ' is-dark' : ''}`
    : 'spool spool-sm empty';
  if (extPresent && extColor) extSpool.style.setProperty('--c', extColor);
  $('ext-name').textContent = extPresent
    ? ext.name || ext.material || t.externalLabel
    : `${t.externalLabel} · ${t.empty}`;
  const extUse = $('ext-use');
  extUse.hidden = !ext?.in_use;
  extUse.textContent = t.active;
}

function buildSlotRow(unitId, tray) {
  const color = cssColor(tray.color_hex);
  const present = tray.present !== false && Boolean(tray.material || tray.name || color);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `slot-row${tray.in_use ? ' is-active' : ''}${!present ? ' is-empty' : ''}`;
  btn.addEventListener('click', () => {
    inspectedSlot = { kind: 'ams', unitId, slot: tray.slot };
    renderSlotModal();
  });

  const spool = document.createElement('span');
  spool.className = present ? `spool${isDarkColor(color) ? ' is-dark' : ''}` : 'spool empty';
  if (present && color) spool.style.setProperty('--c', color);

  const main = document.createElement('span');
  main.className = 'slot-main';

  const top = document.createElement('span');
  top.className = 'slot-top';

  const code = document.createElement('span');
  code.className = 'slot-code mono';
  code.textContent = slotLabel(unitId, tray.slot);

  const display = present ? slotDisplayLines(tray, t, lang) : null;
  const name = document.createElement('span');
  name.className = 'slot-name';
  name.textContent = display ? display.title : t.empty;

  top.append(code, name);

  if (tray.in_use) {
    const activeLed = document.createElement('span');
    activeLed.className = 'led s-print';
    activeLed.textContent = t.active;
    top.append(activeLed);
  }

  main.append(top);

  if (display?.meta) {
    const meta = document.createElement('span');
    meta.className = 'slot-meta';
    meta.textContent = display.meta;
    main.append(meta);
  }

  btn.append(spool, main);

  if (display && display.remainPercent !== null) {
    const rem = document.createElement('span');
    rem.className = 'slot-remain';
    const pct = document.createElement('span');
    pct.className = `slot-pct mono${display.low ? ' is-low' : ''}`;
    pct.textContent = display.remainText;
    const bar = document.createElement('span');
    bar.className = `fill-bar${display.low ? ' is-low' : tray.in_use ? ' is-active' : ''}`;
    const barFill = document.createElement('i');
    barFill.style.setProperty('--p', `${display.remainPercent}%`);
    bar.append(barFill);
    rem.append(pct, bar);
    btn.append(rem);
  }

  return btn;
}

function renderQueueTop(mode, snapshot, queue) {
  const box = $('queue-top');
  $('top-loading').hidden = mode !== 'loading';
  $('top-offline').hidden = mode !== 'offline';
  $('top-printing').hidden = mode !== 'printing';
  $('top-plate').hidden = mode !== 'plate_clearance';
  $('top-idle').hidden = mode !== 'idle';

  if (mode === 'loading') {
    box.className = 'card queue-top';
    setLed($('loading-led'), t.feed.connecting, 's-wait');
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
        : (own(t.states, state) ?? t.states.printing);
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

  const bedTemp = snapshot.temperatures?.bed?.current;
  const bedWarmPill = $('plate-bed-warm');
  if (typeof bedTemp === 'number' && bedTemp >= WARM_BED_C) {
    bedWarmPill.hidden = false;
    bedWarmPill.textContent = t.bedWarmShort(Math.round(bedTemp));
  } else {
    bedWarmPill.hidden = true;
  }

  const lastName = lastJob ? jobDisplayName(lastJob, t) : snapshot.job?.name || null;
  if (isUnknown) $('plate-gate-guide').textContent = t.plateGuideUnknown;
  else if (failed && lastName) $('plate-gate-guide').textContent = t.plateGuideFailed(lastName);
  else if (lastName) $('plate-gate-guide').textContent = t.plateGuideFinished(lastName);
  else $('plate-gate-guide').textContent = t.plateGuideOccupied;

  const startsNext = willStartAfterConfirm(queue);
  const nextHint = $('plate-starts-next');
  if (startsNext) {
    nextHint.hidden = false;
    nextHint.textContent = t.plateConfirmStartsNext(jobDisplayName(startsNext, t));
  } else {
    nextHint.hidden = true;
  }

  const clearBtn = $('btn-plate-clear');
  const failBtn = $('btn-plate-failed');
  clearBtn.textContent = t.plateClearBtn;
  clearBtn.disabled = stopped || busy.plateConfirm;
  failBtn.textContent = t.plateFailedBtn;
  failBtn.hidden = lastJob === null;
  failBtn.disabled = stopped || busy.plateConfirm;
}

function renderQueueList(snapshot, queue) {
  const queued = selectQueuedJobs(queue);
  const nextAuto = willStartAfterConfirm(queue);
  $('queue-count').textContent = String(queued.length);

  const reachable = snapshot?.connection?.reachable !== false;
  const plateState = queue?.plate?.state ?? snapshot?.plate?.state ?? 'unknown';
  const noteEl = $('queue-head-note');
  if (!reachable) {
    noteEl.textContent = '';
  } else if (nextAuto) {
    noteEl.textContent = plateState === 'clear' ? t.startsNow : t.startsAfterClear;
  } else if (queued.length > 0) {
    noteEl.textContent = t.waitReasons.nothing_released;
  } else {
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
    list.append(buildQueueJobCard(job, nextAuto?.id === job.id));
  }
}

function buildQueueJobCard(job, isNext) {
  const blocked = job.preflight === 'blocked';
  const card = document.createElement('article');
  card.className = `q-job${isNext ? ' is-next' : ''}${blocked ? ' is-blocked' : ''}`;
  card.setAttribute('role', 'button');
  card.setAttribute('tabindex', '0');
  const openDetail = () => {
    inspectedJobId = job.id;
    renderJobModal();
  };
  card.addEventListener('click', openDetail);
  card.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openDetail();
    }
  });

  const top = document.createElement('div');
  top.className = 'q-job-top';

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
    ph.textContent = job.queue_position !== null ? `#${job.queue_position}` : '3MF';
    thumbCol.append(ph);
  }
  if (job.has_thumbnail && job.queue_position !== null) {
    const pos = document.createElement('span');
    pos.className = 'q-pos mono';
    pos.textContent = `#${job.queue_position}`;
    thumbCol.append(pos);
  }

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
  if (typeof job.nozzle_diameter === 'number') facts.push(t.nozzleShort(job.nozzle_diameter));
  const factsEl = document.createElement('p');
  factsEl.className = 'q-facts mono';
  factsEl.textContent = facts.join(' · ');

  body.append(badges, title, factsEl);
  top.append(thumbCol, body);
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
      recheckBtn.className = 'btn btn-secondary btn-sm';
      const isBusy = busy.recheckJobId === job.id;
      recheckBtn.textContent = isBusy ? t.rechecking : t.recheck;
      recheckBtn.disabled = stopped || busy.recheckJobId !== null;
      recheckBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        void recheckJob(job.id);
      });
      bottom.append(recheckBtn);
    }
    card.append(bottom);
  }

  const firstBlocker = job.preflight_result?.blockers?.[0];
  if (blocked && firstBlocker) {
    const blockerEl = document.createElement('p');
    blockerEl.className = 'q-blocker';
    blockerEl.textContent = firstBlocker.message || firstBlocker.code;
    card.append(blockerEl);
  } else if (job.on_hold && job.hold_reason && own(t.holdReasons, job.hold_reason)) {
    const holdEl = document.createElement('p');
    holdEl.className = 'q-blocker';
    holdEl.textContent = t.holdReasons[job.hold_reason];
    card.append(holdEl);
  }

  return card;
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
  slot.textContent = `→ ${chip.slot ?? t.unmappedSlot}`;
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

function renderConfirmModal() {
  const modal = $('modal-plate-confirm');
  modal.hidden = !confirmModalOpen;
  if (!confirmModalOpen) return;

  const bedTemp = latestSnapshot?.temperatures?.bed?.current;
  const bedWarmEl = $('mc-bed-warm');
  if (typeof bedTemp === 'number' && bedTemp >= WARM_BED_C) {
    bedWarmEl.hidden = false;
    bedWarmEl.textContent = t.plateConfirmBedWarm(Math.round(bedTemp));
  } else {
    bedWarmEl.hidden = true;
  }

  const nextToStart = willStartAfterConfirm(latestQueue);
  const startsNextEl = $('mc-starts-next');
  if (nextToStart) {
    startsNextEl.hidden = false;
    startsNextEl.textContent = t.plateConfirmStartsNext(jobDisplayName(nextToStart, t));
  } else {
    startsNextEl.hidden = true;
  }

  const lastJob = selectLastJob(latestQueue);
  const outcomeGroup = $('mc-outcome-group');
  outcomeGroup.hidden = !lastJob;
  if (lastJob) {
    for (const btn of outcomeGroup.querySelectorAll('.seg-btn')) {
      btn.setAttribute('aria-pressed', btn.dataset.outcome === confirmOutcome ? 'true' : 'false');
      btn.disabled = busy.plateConfirm;
    }
  }

  const submitBtn = $('btn-confirm-submit');
  submitBtn.textContent = busy.plateConfirm ? t.plateConfirmBusy : t.plateConfirmSubmit;
  submitBtn.disabled = stopped || busy.plateConfirm;
  $('btn-confirm-cancel').disabled = busy.plateConfirm;
}

function renderSlotModal() {
  const modal = $('modal-slot');
  if (!inspectedSlot || !latestSnapshot) {
    modal.hidden = true;
    return;
  }

  let tray = null;
  let slotTitle = t.externalLabel;
  let codeText = t.externalShort;
  if (inspectedSlot.kind === 'external') {
    tray = latestSnapshot.external_spool;
  } else {
    const unit = (latestSnapshot.ams ?? []).find((u) => u.id === inspectedSlot.unitId);
    tray = unit?.trays?.find((tr) => tr.slot === inspectedSlot.slot) ?? null;
    codeText = slotLabel(inspectedSlot.unitId, inspectedSlot.slot);
    slotTitle = t.slotDetailTitle(codeText);
  }

  if (!tray) {
    inspectedSlot = null;
    modal.hidden = true;
    return;
  }

  modal.hidden = false;
  const color = cssColor(tray.color_hex);
  const present = tray.present !== false && Boolean(tray.material || tray.name || color);
  const spool = $('ms-spool');
  spool.className = present
    ? `spool spool-lg${isDarkColor(color) ? ' is-dark' : ''}`
    : 'spool spool-lg empty';
  if (present && color) spool.style.setProperty('--c', color);

  $('ms-slot-code').textContent = codeText;
  $('ms-title').textContent = present ? tray.name || tray.material || slotTitle : `${slotTitle} · ${t.empty}`;

  const facts = $('ms-facts');
  facts.replaceChildren();
  const rows = [
    [t.slotStatusLabel, tray.in_use ? t.slotStatusInUse : present ? t.slotStatusLoaded : t.slotStatusEmpty],
  ];
  if (present) {
    rows.push([t.slotMaterialLabel, dash(tray.material)]);
    if (tray.name && tray.name !== tray.material) rows.push([t.slotPresetLabel, tray.name]);
    rows.push([
      t.slotTagLabel,
      tray.bambu_spool === true ? t.bambuRfid : tray.bambu_spool === false ? t.thirdParty : t.unknownValue,
    ]);
    if (tray.filament_id) rows.push([t.slotFilamentIdLabel, tray.filament_id]);
    rows.push([
      t.slotRemainLabel,
      typeof tray.remain_percent === 'number' ? formatPercent(tray.remain_percent, lang) : t.unknownValue,
    ]);
  }
  for (const [label, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.className = label === t.slotFilamentIdLabel || label === t.slotRemainLabel ? 'mono' : '';
    dd.textContent = value;
    facts.append(dt, dd);
  }
}

function renderJobModal() {
  const modal = $('modal-job');
  const job =
    inspectedJobId !== null && Array.isArray(latestQueue?.jobs)
      ? (latestQueue.jobs.find((j) => j.id === inspectedJobId && j.status === 'QUEUED') ?? null)
      : null;
  if (!job) {
    inspectedJobId = null;
    modal.hidden = true;
    return;
  }

  modal.hidden = false;
  const thumb = $('mj-thumb');
  if (job.has_thumbnail) {
    thumb.setAttribute('src', `/api/jobs/${job.id}/thumbnail`);
    thumb.hidden = false;
  } else {
    thumb.hidden = true;
  }

  const badges = $('mj-badges');
  badges.replaceChildren();
  const holdBadge = document.createElement('span');
  holdBadge.className = `badge ${job.on_hold ? 'badge-hold' : 'badge-released'}`;
  holdBadge.textContent = job.on_hold ? t.holdBadge : t.releasedBadge;
  const pfState = own(PREFLIGHT_TONES, job.preflight) ? job.preflight : 'pending';
  const pfLed = document.createElement('span');
  pfLed.className = `led ${PREFLIGHT_TONES[pfState]}`;
  pfLed.textContent = t.preflightState[pfState];
  badges.append(holdBadge, pfLed);

  $('mj-title').textContent = jobDisplayName(job, t);

  const facts = [];
  if (job.queue_position !== null) facts.push(`#${job.queue_position}`);
  const dur = formatSeconds(job.estimated_time_s);
  if (dur) facts.push(dur);
  const grams = formatGrams(job.weight_grams, lang);
  if (grams) facts.push(grams);
  const plateLabel = plateTypeName(job.plate_type, t, false);
  if (plateLabel) facts.push(plateLabel);
  if (typeof job.nozzle_diameter === 'number') facts.push(t.nozzleShort(job.nozzle_diameter));
  $('mj-facts').textContent = facts.join(' · ');

  const chips = jobFilamentChips(job, t, lang);
  const filWrap = $('mj-filaments-wrap');
  const filList = $('mj-filaments');
  filList.replaceChildren();
  filWrap.hidden = chips.length === 0;
  for (const chip of chips) filList.append(buildFilamentChip(chip));

  const plateType = latestQueue?.plate?.type ?? latestSnapshot?.plate?.type ?? null;
  const checks = summarizePreflightChecks(job, plateType, t);
  const checkList = $('mj-checks');
  checkList.replaceChildren();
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

  const recheckBtn = $('btn-job-recheck');
  const isBusy = busy.recheckJobId === job.id;
  recheckBtn.textContent = isBusy ? t.rechecking : t.recheckLong;
  recheckBtn.disabled = stopped || busy.recheckJobId !== null;
}

function closeModals() {
  platePickerOpen = false;
  confirmModalOpen = false;
  inspectedSlot = null;
  inspectedJobId = null;
  $('modal-plate-type').hidden = true;
  $('modal-plate-confirm').hidden = true;
  $('modal-slot').hidden = true;
  $('modal-job').hidden = true;
}

function renderAll() {
  if (isSleeping()) return;
  const mode = derivePanelMode(latestSnapshot, latestQueue);
  if (confirmModalOpen && mode !== 'plate_clearance') confirmModalOpen = false;

  renderTopbar(latestSnapshot, latestQueue);
  renderAmsPanel(latestSnapshot);
  renderQueueTop(mode, latestSnapshot, latestQueue);
  renderQueueList(latestSnapshot, latestQueue);
  renderPlatePickerModal();
  renderConfirmModal();
  renderSlotModal();
  renderJobModal();
}

// --- actions --------------------------------------------------------------------------------------------------

async function refreshQueue() {
  if (stopped) return;
  try {
    latestQueue = await apiRequest('/api/queue');
    renderAll();
  } catch (error) {
    refusal(error);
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

async function submitPlateConfirm() {
  if (stopped || busy.plateConfirm) return;
  busy.plateConfirm = true;
  renderConfirmModal();
  try {
    const hasLastJob = selectLastJob(latestQueue) !== null;
    const body =
      hasLastJob && (confirmOutcome === 'good' || confirmOutcome === 'bad')
        ? { outcome: confirmOutcome }
        : undefined;
    const plate = await apiPost('/api/plate/confirm', body);
    if (latestQueue) latestQueue = { ...latestQueue, plate };
    if (latestSnapshot?.plate) {
      latestSnapshot = {
        ...latestSnapshot,
        plate: { ...latestSnapshot.plate, state: plate.state, since: plate.since },
      };
    }
    confirmModalOpen = false;
    clearNotice('action');
    await refreshQueue();
  } catch (error) {
    confirmModalOpen = false;
    showActionError(error);
  } finally {
    busy.plateConfirm = false;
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

$('btn-plate-clear').addEventListener('click', () => {
  if (stopped || busy.plateConfirm) return;
  confirmOutcome = selectLastJob(latestQueue) ? 'good' : 'none';
  confirmModalOpen = true;
  renderConfirmModal();
});
$('btn-plate-failed').addEventListener('click', () => {
  if (stopped || busy.plateConfirm) return;
  confirmOutcome = 'bad';
  confirmModalOpen = true;
  renderConfirmModal();
});
$('btn-confirm-cancel').addEventListener('click', () => {
  if (busy.plateConfirm) return;
  confirmModalOpen = false;
  renderConfirmModal();
});
$('modal-plate-confirm').addEventListener('click', (event) => {
  if (event.target === $('modal-plate-confirm') && !busy.plateConfirm) {
    confirmModalOpen = false;
    renderConfirmModal();
  }
});
for (const btn of $('mc-outcome-group').querySelectorAll('.seg-btn')) {
  btn.addEventListener('click', () => {
    confirmOutcome = btn.dataset.outcome;
    renderConfirmModal();
  });
}
$('btn-confirm-submit').addEventListener('click', () => void submitPlateConfirm());

$('btn-ext-spool').addEventListener('click', () => {
  if (!latestSnapshot) return;
  inspectedSlot = { kind: 'external' };
  renderSlotModal();
});
$('btn-slot-close').addEventListener('click', () => {
  inspectedSlot = null;
  renderSlotModal();
});
$('modal-slot').addEventListener('click', (event) => {
  if (event.target === $('modal-slot')) {
    inspectedSlot = null;
    renderSlotModal();
  }
});

$('btn-job-close').addEventListener('click', () => {
  inspectedJobId = null;
  renderJobModal();
});
$('modal-job').addEventListener('click', (event) => {
  if (event.target === $('modal-job')) {
    inspectedJobId = null;
    renderJobModal();
  }
});
$('btn-job-recheck').addEventListener('click', () => {
  if (inspectedJobId !== null) void recheckJob(inspectedJobId);
});

$('btn-light').addEventListener('click', () => void toggleLight());
$('btn-pause-resume').addEventListener('click', () => void togglePauseResume());
$('btn-ignore').addEventListener('click', () => void ignoreWarningPause());

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !busy.plateConfirm && !busy.plateType && !busy.plateDetect) {
    closeModals();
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

  const queueKey = [
    snapshot.state,
    snapshot.connection?.reachable,
    snapshot.plate?.state,
    snapshot.plate?.type,
    snapshot.job?.name,
  ].join('|');
  if (isSleeping()) {
    lastQueueKey = queueKey;
    return;
  }
  if (queueKey !== lastQueueKey) {
    lastQueueKey = queueKey;
    void refreshQueue();
  }

  renderAll();
}

async function pollLoop(generation) {
  const current = () => !stopped && !feed.live && feed.polling === generation;
  while (current()) {
    try {
      const snapshot = await apiRequest('/api/printer');
      if (!current()) return;
      applySnapshot(snapshot);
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
    if (message.type !== 'snapshot') return;
    if (!feed.live) {
      feed.live = true;
      feed.attempt = 0;
      stopPolling();
    }
    applySnapshot(message.snapshot);
  };
  socket.onclose = () => feedDown();
}

setInterval(() => {
  if (feed.socket && Date.now() - feed.lastMessage > SILENCE_MS) feedDown();
}, 15_000);

setInterval(() => {
  if (!stopped && !isSleeping()) void refreshQueue();
}, QUEUE_REFRESH_MS);

// --- start ----------------------------------------------------------------------------------------------------

renderAll();
startPolling();
void connectFeed();
void refreshQueue();
