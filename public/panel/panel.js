// The touch panel (/panel) for the server's 8-inch display (AP-45).
//
// Loaded through the kiosk loopback proxy (deploy/ansible/roles/kiosk/files/proxy.mjs), which injects the panel
// token as X-API-Key on /api/* requests and rewrites Origin/Host to loopback. The page never sees or stores a token.
//
// Live data:
//   - Printer: POST /api/printer/live/ticket -> WebSocket /api/printer/live; 60 s silence watchdog; reconnects
//     after 1 s, 2 s, 4 s … 30 s with REST polling fallback (GET /api/printer every 5 s).
//   - Queue & plate details: GET /api/queue on start, on every printer/plate/job state change, after every panel
//     action, and every 10 s while connected so uploads or releases from OrcaSlicer/the app appear promptly.
//
// Safety:
//   - Plate clearance requires a deliberate 2-step confirmation (never a single accidental tap).
//   - Cancel requires holding the button continuously for HOLD_CANCEL_MS (1.5 s).
//   - Changing the build plate type calls PUT /api/plate/type and never confirms the plate clear.

import {
  activeFilamentInfo,
  actualPrintDurationSeconds,
  checkVersion,
  cssColor,
  derivePanelMode,
  expectedEnd,
  formatClock,
  formatDuration,
  formatGrams,
  formatPercent,
  formatSeconds,
  formatTemperature,
  HOLD_CANCEL_MS,
  isDarkColor,
  jobDisplayName,
  parseLiveMessage,
  pickLanguage,
  PLATE_TYPES,
  plateTypeName,
  printerDisplayName,
  reconnectDelay,
  selectActiveJob,
  selectLastJob,
  selectNextJob,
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

const lang = pickLanguage(location.search, navigator.languages);
const t = TEXTS[lang];
document.documentElement.lang = lang;
document.title = `bonzai · ${t.title}`;
for (const element of document.querySelectorAll('[data-t]')) {
  element.textContent = t[element.dataset.t];
}

const $ = (id) => document.getElementById(id);
$('btn-light').setAttribute('aria-label', t.lightLabel);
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
  cancel: false,
  plateType: false,
  plateConfirm: false,
  recheck: false,
};

// Confirm modal state
let confirmModalOpen = false;
let confirmOutcome = 'good'; // 'good' | 'bad' | 'none'
let platePickerOpen = false;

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

function renderTemps(ids, temps, { warnWarmBed = false } = {}) {
  $(ids.nozzle).textContent = dash(formatTemperature(temps?.nozzle));
  $(ids.bed).textContent = dash(formatTemperature(temps?.bed));
  $(ids.chamber).textContent = dash(formatTemperature(temps?.chamber));
  if (ids.bedBox) {
    const warm = warnWarmBed && typeof temps?.bed?.current === 'number' && temps.bed.current >= WARM_BED_C;
    $(ids.bedBox).className = warm ? 'temp-box is-warm' : 'temp-box';
  }
}

function renderTopbar(snapshot, queue) {
  $('printer-name').textContent = printerDisplayName(snapshot);

  if (!snapshot) {
    setLed($('printer-state'), '', '');
  } else if (!snapshot.connection?.reachable || snapshot.state === 'unknown') {
    setLed($('printer-state'), t.feed.offline, 's-bad');
  } else {
    const state = own(STATE_TONES, snapshot.state) ? snapshot.state : 'unknown';
    const active = state === 'printing' || state === 'preparing';
    setLed($('printer-state'), t.states[state], STATE_TONES[state], active);
  }

  // Show degraded feed or non-printer source calmly beside the state; omit when live on a real printer.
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

  // Plate type button (always visible, per AP-45)
  const plateType = queue?.plate?.type ?? snapshot?.plate?.type ?? null;
  const plateBtn = $('btn-plate-type');
  const shortName = plateTypeName(plateType, t, true);
  $('plate-type-value').textContent = shortName ?? t.plateUnset;
  plateBtn.classList.toggle('is-unset', plateType === null);
  plateBtn.disabled = stopped || busy.plateType || (!snapshot && !queue);

  // Chamber light button
  const lightBtn = $('btn-light');
  const reachable = Boolean(snapshot?.connection?.reachable);
  const lightOn = snapshot?.chamber_light === true;
  lightBtn.setAttribute('aria-pressed', lightOn ? 'true' : 'false');
  lightBtn.disabled = stopped || !reachable || busy.light;
}

function renderPrintingView(snapshot, queue) {
  const activeJob = selectActiveJob(queue);
  const state = snapshot.state;
  const paused = state === 'paused';
  const preparing =
    state === 'preparing' || activeJob?.status === 'UPLOADING' || activeJob?.status === 'STARTING';
  const cancelling = Boolean(activeJob?.cancel_requested);

  // Meta line: started at or phase label
  let startedText = '';
  if (cancelling) startedText = t.cancellingLabel;
  else if (activeJob?.status === 'UPLOADING') startedText = t.uploadingLabel;
  else if (activeJob?.status === 'STARTING') startedText = t.startingLabel;
  else if (paused) startedText = t.pausedLabel;
  else if (state === 'preparing') startedText = t.preparingLabel;
  else {
    const startClock = clock(activeJob?.started_at ?? snapshot.job?.started_at);
    startedText = startClock ? t.startedAt(startClock) : '';
  }
  $('print-started').textContent = startedText;

  // Optional door-open alert
  if (snapshot.door_open === true) setLed($('print-alert'), t.doorOpen, 's-warn');
  else if (snapshot.usb_stick === false) setLed($('print-alert'), t.usbMissing, 's-bad');
  else setLed($('print-alert'), '', '');

  // Title & filament subtitle
  const title = activeJob ? jobDisplayName(activeJob, t) : snapshot.job?.name || t.unnamedPrint;
  $('print-title').textContent = title;

  const activeFil = activeFilamentInfo(snapshot, t);
  const subParts = [];
  if (activeFil) {
    subParts.push([activeFil.material, activeFil.slot].filter(Boolean).join(' · '));
  } else if (activeJob && Array.isArray(activeJob.filaments) && activeJob.filaments.length > 0) {
    const mats = [...new Set(activeJob.filaments.map((f) => f.type).filter(Boolean))];
    if (mats.length > 0) subParts.push(mats.join(', '));
  }
  if (activeJob && typeof activeJob.weight_grams === 'number') {
    const grams = formatGrams(activeJob.weight_grams, lang);
    if (grams) subParts.push(grams);
  }
  $('print-sub').textContent = subParts.join(' · ');

  // Progress graphic & metrics
  const job = snapshot.job;
  const pct =
    typeof job?.progress_percent === 'number'
      ? Math.max(0, Math.min(100, Math.round(job.progress_percent)))
      : null;
  const graphic = $('print-plate-graphic');
  graphic.className = `build-plate${paused ? ' is-paused' : ''}${preparing && pct === null ? ' is-idle' : ''}`;
  graphic.style.setProperty('--p', `${pct ?? 0}%`);

  const pctRow = $('print-pct').parentElement;
  pctRow.className = paused ? 'pct-row is-paused' : 'pct-row';
  if (pct !== null) {
    $('print-pct').textContent = String(pct);
    $('print-pct-unit').hidden = false;
  } else {
    $('print-pct').textContent = t.unknownValue;
    $('print-pct-unit').hidden = true;
  }

  if (typeof job?.remaining_minutes === 'number') {
    $('print-left').textContent = formatDuration(job.remaining_minutes);
    const eta = expectedEnd(snapshot.generated_at, job.remaining_minutes);
    const etaClock = eta ? clock(eta) : null;
    $('print-eta').textContent = etaClock ? t.approxClock(etaClock) : t.unknownValue;
  } else {
    $('print-left').textContent = t.unknownValue;
    $('print-eta').textContent = t.unknownValue;
  }

  if (typeof job?.layer_current === 'number' && typeof job?.layer_total === 'number' && job.layer_total > 0) {
    $('print-layer').textContent = `${job.layer_current} / ${job.layer_total}`;
  } else {
    $('print-layer').textContent = t.unknownValue;
  }

  renderTemps({ nozzle: 't-nozzle', bed: 't-bed', chamber: 't-chamber' }, snapshot.temperatures);

  // Pause / Resume button
  const pauseBtn = $('btn-pause-resume');
  const canPause = state === 'printing' || state === 'preparing';
  const canResume = state === 'paused';
  if (canResume) {
    pauseBtn.textContent = busy.pauseResume ? t.resuming : t.resume;
    pauseBtn.className = 'btn btn-primary action-btn';
    pauseBtn.disabled = stopped || busy.pauseResume || busy.cancel;
  } else {
    pauseBtn.textContent = busy.pauseResume ? t.pausing : t.pause;
    pauseBtn.className = 'btn btn-line action-btn';
    pauseBtn.disabled = stopped || !canPause || busy.pauseResume || busy.cancel;
  }

  // Cancel (hold) button
  const cancelBtn = $('btn-cancel');
  const canCancel = Boolean(activeJob) || state === 'printing' || state === 'preparing' || state === 'paused';
  $('cancel-label').textContent = busy.cancel || cancelling ? t.stopping : t.stop;
  $('cancel-hint').textContent = t.holdHint;
  cancelBtn.disabled = stopped || !canCancel || busy.cancel;
  if (cancelBtn.disabled) resetHoldCancel();
}

function renderPlateClearanceView(snapshot, queue) {
  const plateState = queue?.plate?.state ?? snapshot.plate?.state ?? 'unknown';
  const lastJob = selectLastJob(queue);
  const failed =
    snapshot.state === 'failed' || lastJob?.status === 'FAILED' || lastJob?.status === 'CANCELLED';
  const isUnknown = plateState === 'unknown';

  const card = $('primary-card');
  const graphic = $('plate-gate-graphic');
  const badgePath = $('plate-badge-path');
  const led = $('plate-gate-led');

  if (isUnknown) {
    card.className = 'card primary is-warn';
    graphic.className = 'build-plate plate-done is-warn is-unknown';
    badgePath.setAttribute('d', 'M12 8v5M12 16.5h.01');
    setLed(led, t.plates.unknown, 's-warn');
  } else if (failed) {
    card.className = 'card primary is-bad';
    graphic.className = 'build-plate plate-done is-bad';
    badgePath.setAttribute('d', 'M18 6 6 18M6 6l12 12');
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
    card.className = 'card primary is-ready';
    graphic.className = 'build-plate plate-done';
    badgePath.setAttribute('d', 'M20 6 9 17l-5-5');
    const doneClock = clock(lastJob?.finished_at ?? queue?.plate?.since ?? snapshot.plate?.since);
    setLed(led, doneClock ? t.plateFinishedAt(doneClock) : t.plates.occupied, 's-ready');
  }

  const lastName = lastJob ? jobDisplayName(lastJob, t) : snapshot.job?.name || null;
  if (isUnknown) {
    $('plate-gate-guide').textContent = t.plateGuideUnknown;
  } else if (failed && lastName) {
    $('plate-gate-guide').textContent = t.plateGuideFailed(lastName);
  } else if (lastName) {
    $('plate-gate-guide').textContent = t.plateGuideFinished(lastName);
  } else {
    $('plate-gate-guide').textContent = t.plateGuideOccupied;
  }

  renderTemps(
    { nozzle: 'pg-t-nozzle', bed: 'pg-t-bed', chamber: 'pg-t-chamber', bedBox: 'pg-bed-box' },
    snapshot.temperatures,
    { warnWarmBed: true },
  );

  const hasLastJob = lastJob !== null;
  const clearBtn = $('btn-plate-clear');
  const failBtn = $('btn-plate-failed');
  clearBtn.textContent = t.plateClearBtn;
  clearBtn.disabled = stopped || busy.plateConfirm;
  failBtn.textContent = t.plateFailedBtn;
  failBtn.hidden = !hasLastJob;
  failBtn.disabled = stopped || busy.plateConfirm;
}

function renderIdleView(snapshot, queue) {
  setLed($('idle-plate-led'), t.plates.clear, 's-ready');

  if (snapshot.door_open === true) setLed($('idle-alert'), t.doorOpen, 's-warn');
  else if (snapshot.usb_stick === false) setLed($('idle-alert'), t.usbMissing, 's-bad');
  else setLed($('idle-alert'), '', '');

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

  renderTemps(
    { nozzle: 'idle-t-nozzle', bed: 'idle-t-bed', chamber: 'idle-t-chamber' },
    snapshot.temperatures,
  );
}

function renderOfflineView(snapshot) {
  setLed($('offline-led'), t.feed.offline, 's-bad');
  const since = clock(snapshot.connection?.since);
  $('offline-since').textContent = since ? t.offlineSince(since) : t.offlineNoSince;
  renderTemps({ nozzle: 'off-t-nozzle', bed: 'off-t-bed', chamber: 'off-t-chamber' }, snapshot.temperatures);
}

function renderAmsCard(snapshot) {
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

  const grid = $('ams-grid');
  grid.replaceChildren();
  if (!currentUnit || !Array.isArray(currentUnit.trays) || currentUnit.trays.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted ams-empty-msg';
    empty.textContent = t.noAms;
    grid.append(empty);
  } else {
    for (const tray of currentUnit.trays) {
      grid.append(buildSlotTile(currentUnit.id, tray));
    }
  }

  // External spool strip (only when loaded or in use so the AMS card stays compact)
  const ext = snapshot?.external_spool;
  const extColor = cssColor(ext?.color_hex);
  const extPresent = Boolean(ext && (ext.in_use || (ext.present !== false && (ext.material || extColor))));
  const extBar = $('ext-bar');
  extBar.hidden = !extPresent;
  if (extPresent) {
    extBar.className = ext.in_use ? 'ext-bar is-active' : 'ext-bar';
    const spool = $('ext-spool');
    spool.className = `spool spool-sm${isDarkColor(extColor) ? ' is-dark' : ''}`;
    if (extColor) spool.style.setProperty('--c', extColor);
    $('ext-val').textContent = ext.material ?? ext.name ?? t.externalLabel;
    const useEl = $('ext-use');
    useEl.hidden = !ext.in_use;
    useEl.textContent = t.active;
  }
}

function buildSlotTile(unitId, tray) {
  const color = cssColor(tray.color_hex);
  const present = tray.present !== false && Boolean(tray.material || tray.name || color);
  const tile = document.createElement('div');
  tile.className = `slot${tray.in_use ? ' is-active' : ''}${!present ? ' is-empty' : ''}`;

  const spool = document.createElement('span');
  spool.className = present ? `spool${isDarkColor(color) ? ' is-dark' : ''}` : 'spool empty';
  if (present && color) spool.style.setProperty('--c', color);

  const info = document.createElement('div');
  info.className = 'slot-info';

  const idLine = document.createElement('span');
  idLine.className = 'slot-id';
  const code = slotLabel(unitId, tray.slot);
  idLine.textContent = tray.in_use ? `${code} · ${t.active}` : code;

  const matLine = document.createElement('span');
  matLine.className = 'slot-mat';
  const display = present ? slotDisplayLines(tray, t, lang) : null;
  matLine.textContent = display ? display.title : t.empty;

  info.append(idLine, matLine);

  if (display?.sub) {
    const subLine = document.createElement('span');
    subLine.className = display.low ? 'slot-sub is-low' : 'slot-sub';
    subLine.textContent = display.sub;
    info.append(subLine);
  }

  tile.append(spool, info);
  return tile;
}

function renderNextJobCard(snapshot, queue, { expanded = false } = {}) {
  const queued = selectQueuedJobs(queue);
  const next = selectNextJob(queue);
  $('next-count').textContent = queued.length > 1 ? t.queueCount(queued.length) : '';

  const emptyEl = $('next-empty');
  const bodyEl = $('next-body');
  if (!next) {
    emptyEl.hidden = false;
    bodyEl.hidden = true;
    return;
  }

  emptyEl.hidden = true;
  bodyEl.hidden = false;

  $('next-title').textContent = jobDisplayName(next, t);

  const facts = [];
  const timeText = formatSeconds(next.estimated_time_s);
  if (timeText) facts.push(timeText);
  const gramsText = formatGrams(next.weight_grams, lang);
  if (gramsText) facts.push(gramsText);
  if (Array.isArray(next.filaments) && next.filaments.length > 0) {
    const mats = [...new Set(next.filaments.map((f) => f.type).filter(Boolean))];
    if (mats.length > 0) facts.push(mats.join('/'));
  }
  $('next-facts').textContent = facts.join(' · ');

  // Check list: always shown when blocked (so blockers are visible) or when expanded in plate clearance mode.
  const checkList = $('next-checks');
  checkList.replaceChildren();
  const plateType = queue?.plate?.type ?? snapshot?.plate?.type ?? null;
  const checks = summarizePreflightChecks(next, plateType, t);
  const showChecks =
    checks.length > 0 &&
    (expanded || next.preflight === 'blocked' || next.preflight_result?.status === 'blocked');
  checkList.hidden = !showChecks;
  if (showChecks) {
    const limit = expanded ? 4 : 2;
    for (const item of checks.slice(0, limit)) {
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
        dot.className = `spool spool-sm${isDarkColor(item.colorHex) ? ' is-dark' : ''}`;
        dot.style.setProperty('--c', item.colorHex);
        li.append(dot);
      }
      checkList.append(li);
    }
  }

  // Bottom status tag + optional Re-check button (allowed for panel token!)
  const plateState = queue?.plate?.state ?? snapshot?.plate?.state ?? 'unknown';
  const nextLed = $('next-state');
  if (next.preflight === 'blocked') {
    const reason =
      next.hold_reason && own(t.holdReasons, next.hold_reason)
        ? t.holdReasons[next.hold_reason]
        : t.preflightBlocked;
    setLed(nextLed, reason, 's-bad');
  } else if (next.preflight === 'pending') {
    setLed(nextLed, t.preflightPending, 's-warn');
  } else if (!next.on_hold && next.preflight === 'passed') {
    if (plateState === 'clear') setLed(nextLed, t.startsNow, 's-ready');
    else setLed(nextLed, t.startsAfterClear, 's-wait');
  } else if (next.hold_reason && own(t.holdReasons, next.hold_reason)) {
    setLed(nextLed, t.holdReasons[next.hold_reason], 's-warn');
  } else {
    setLed(nextLed, t.waitingRelease, 's-wait');
  }

  const recheckBtn = $('btn-recheck');
  const showRecheck = next.preflight === 'blocked' || next.preflight === 'pending';
  recheckBtn.hidden = !showRecheck;
  recheckBtn.textContent = busy.recheck ? t.rechecking : t.recheck;
  recheckBtn.disabled = stopped || busy.recheck;
  recheckBtn.dataset.jobId = String(next.id);
}

function renderLastPrintCard(lastJob) {
  if (!lastJob) return;
  const dur = formatSeconds(actualPrintDurationSeconds(lastJob));
  $('last-duration').textContent = dur ?? t.unknownValue;

  const filParts = [];
  const grams = formatGrams(lastJob.weight_grams, lang);
  if (grams) filParts.push(grams);
  if (Array.isArray(lastJob.filaments) && lastJob.filaments.length > 0) {
    const mats = [...new Set(lastJob.filaments.map((f) => f.type).filter(Boolean))];
    if (mats.length > 0) filParts.push(mats.join(', '));
  }
  $('last-filament').textContent = filParts.length > 0 ? filParts.join(' · ') : t.unknownValue;

  $('last-result').textContent = own(t.jobStatus, lastJob.status) ?? lastJob.status;
  $('last-plate').textContent = plateTypeName(lastJob.plate_type, t, true) ?? t.unknownValue;
}

function renderSideColumn(mode, snapshot, queue) {
  const lastJob = selectLastJob(queue);
  const nextJob = selectNextJob(queue);

  const amsCard = $('card-ams');
  const nextCard = $('card-next');
  const lastCard = $('card-last');

  if (mode === 'plate_clearance' && lastJob) {
    // Match 41-panel-plate-clearance.png: Next job (with checks) on top, Last print summary on bottom;
    // when nothing is queued, show AMS on top instead so space stays useful.
    const hasNext = nextJob !== null;
    amsCard.hidden = hasNext;
    nextCard.hidden = !hasNext;
    lastCard.hidden = false;
    if (hasNext) renderNextJobCard(snapshot, queue, { expanded: true });
    else renderAmsCard(snapshot);
    renderLastPrintCard(lastJob);
  } else {
    amsCard.hidden = false;
    nextCard.hidden = false;
    lastCard.hidden = true;
    renderAmsCard(snapshot);
    renderNextJobCard(snapshot, queue, { expanded: false });
  }
}

function renderPlatePickerModal() {
  const modal = $('modal-plate-type');
  modal.hidden = !platePickerOpen;
  if (!platePickerOpen) return;

  const currentType = latestQueue?.plate?.type ?? latestSnapshot?.plate?.type ?? null;
  const grid = $('plate-picker-grid');
  grid.replaceChildren();
  for (const type of PLATE_TYPES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn plate-option';
    btn.textContent = plateTypeName(type, t, false) ?? type;
    btn.setAttribute('aria-pressed', currentType === type ? 'true' : 'false');
    btn.disabled = stopped || busy.plateType;
    btn.addEventListener('click', () => void applyPlateType(type));
    grid.append(btn);
  }
  const clearTypeBtn = $('btn-plate-clear-type');
  clearTypeBtn.disabled = stopped || busy.plateType || currentType === null;
  $('btn-plate-picker-close').disabled = busy.plateType;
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

function closeModals() {
  platePickerOpen = false;
  confirmModalOpen = false;
  $('modal-plate-type').hidden = true;
  $('modal-plate-confirm').hidden = true;
}

function renderAll() {
  const mode = derivePanelMode(latestSnapshot, latestQueue);

  // Close stale plate confirmation modal if the printer started printing or went offline.
  if (confirmModalOpen && mode !== 'plate_clearance') {
    confirmModalOpen = false;
  }

  renderTopbar(latestSnapshot, latestQueue);

  // Primary card views
  const primaryCard = $('primary-card');
  if (mode !== 'plate_clearance') primaryCard.className = 'card primary';

  $('view-loading').hidden = mode !== 'loading';
  $('view-offline').hidden = mode !== 'offline';
  $('view-printing').hidden = mode !== 'printing';
  $('view-plate').hidden = mode !== 'plate_clearance';
  $('view-idle').hidden = mode !== 'idle';

  if (mode === 'loading') {
    setLed($('loading-led'), t.feed.connecting, 's-wait');
  } else if (mode === 'offline') {
    renderOfflineView(latestSnapshot);
  } else if (mode === 'printing') {
    renderPrintingView(latestSnapshot, latestQueue);
  } else if (mode === 'plate_clearance') {
    renderPlateClearanceView(latestSnapshot, latestQueue);
  } else if (mode === 'idle') {
    renderIdleView(latestSnapshot, latestQueue);
  }

  renderSideColumn(mode, latestSnapshot, latestQueue);
  renderPlatePickerModal();
  renderConfirmModal();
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
    if (latestSnapshot?.plate)
      latestSnapshot = { ...latestSnapshot, plate: { ...latestSnapshot.plate, type: plate.type } };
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
    // LightControlResult: `{ chamber_light, confirmed_at }` (src/shared/control.ts).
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
    if (activeJob) {
      await apiPost(`/api/jobs/${activeJob.id}/cancel`);
    } else {
      await apiPost('/api/printer/stop');
    }
    clearNotice('action');
    await refreshQueue();
  } catch (error) {
    showActionError(error);
  } finally {
    busy.cancel = false;
    renderAll();
  }
}

async function recheckNextJob() {
  const jobId = Number($('btn-recheck').dataset.jobId);
  if (stopped || busy.recheck || !Number.isInteger(jobId) || jobId < 1) return;
  busy.recheck = true;
  renderAll();
  try {
    await apiPost(`/api/jobs/${jobId}/preflight`);
    clearNotice('action');
    await refreshQueue();
  } catch (error) {
    showActionError(error);
  } finally {
    busy.recheck = false;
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
  cancelBtn.classList.remove('is-holding');
  cancelBtn.style.setProperty('--hold', '0%');
}

function tickHoldCancel() {
  if (holdPointerId === null) return;
  const elapsed = performance.now() - holdStart;
  const ratio = Math.min(1, elapsed / HOLD_CANCEL_MS);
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
  cancelBtn.classList.add('is-holding');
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

$('btn-plate-clear-type').addEventListener('click', () => void applyPlateType(null));

$('modal-plate-type').addEventListener('click', (event) => {
  if (event.target === $('modal-plate-type') && !busy.plateType) {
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
$('btn-light').addEventListener('click', () => void toggleLight());
$('btn-pause-resume').addEventListener('click', () => void togglePauseResume());
$('btn-recheck').addEventListener('click', () => void recheckNextJob());

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !busy.plateConfirm && !busy.plateType) {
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

  // Refresh /api/queue immediately when printer state, plate or job changes.
  const queueKey = [
    snapshot.state,
    snapshot.connection?.reachable,
    snapshot.plate?.state,
    snapshot.plate?.type,
    snapshot.job?.name,
  ].join('|');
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
}, 5_000);

setInterval(() => {
  if (!stopped) void refreshQueue();
}, QUEUE_REFRESH_MS);

// --- start ----------------------------------------------------------------------------------------------------

renderAll();
startPolling();
void connectFeed();
void refreshQueue();
