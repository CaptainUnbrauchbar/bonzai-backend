// The device page (/device) for OrcaSlicer's Device tab: the camera and the print status, read-only.
//
// The page loads without a key. OrcaSlicer adds the printer preset's API key (the bridge's slicer token) as
// X-API-Key to the page's own requests, not to a WebSocket handshake, so the page fetches a ticket over REST for
// each WebSocket, as the app does. In a plain browser the first 401 shows one line saying where the page belongs.
//
// Printer: POST /api/printer/live/ticket, then the WebSocket /api/printer/live; 60 s without a message counts as
// dead; reconnect after 1 s, 2 s, 4 s … 30 s with a fresh ticket, polling GET /api/printer every 5 s meanwhile.
// Camera: GET /api/camera; if there is one, go2rtc's player (vendored, unchanged) on /api/camera/live with a fresh
// ticket for every connection, its own reconnects included.

import {
  checkVersion,
  cssColor,
  expectedEnd,
  formatBytes,
  formatClock,
  formatDuration,
  formatPercent,
  formatTemperature,
  parseLiveMessage,
  pickLanguage,
  pickTheme,
  reconnectDelay,
  SILENCE_MS,
  slotLabel,
  TEXTS,
} from './logic.js';
import { VideoRTC } from './video-rtc.js';

const POLL_MS = 5_000;

// The theme first, so that the page does not show the wrong one longer than it must: `?theme=` of the URL, then
// OrcaSlicer's `data-orca-theme` on <html> if it ever sets one (also when it does so later), then the system. The
// stylesheet keys on `data-theme`; an attribute is allowed by the CSP, an inline style or script is not.
const root = document.documentElement;
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  root.dataset.theme = pickTheme(location.search, root.dataset.orcaTheme, systemDark.matches);
}
applyTheme();
systemDark.addEventListener('change', applyTheme);
new MutationObserver(applyTheme).observe(root, { attributes: true, attributeFilter: ['data-orca-theme'] });

const lang = pickLanguage(location.search, navigator.languages);
const t = TEXTS[lang];
root.lang = lang;
document.title = `bonzai · ${t.title}`;
for (const element of document.querySelectorAll('[data-t]')) element.textContent = t[element.dataset.t];

const $ = (id) => document.getElementById(id);

/** A refused or failed request; `status` 0 when the bridge was not reached at all. */
class RequestError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

async function request(path, init = {}) {
  let res;
  try {
    res = await fetch(path, { ...init, cache: 'no-store', headers: { Accept: 'application/json' } });
  } catch {
    throw new RequestError(0);
  }
  if (!res.ok) throw new RequestError(res.status);
  return res.json();
}

async function fetchTicket(path) {
  const { ticket } = await request(`${path}/ticket`, { method: 'POST' });
  setNotice('refused', null);
  return ticket;
}

/** The WebSocket URL of a path on this page's own origin, with the ticket. */
function socketUrl(path, ticket) {
  const url = new URL(path, location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({ ticket }).toString();
  return url.href;
}

// --- notices --------------------------------------------------------------------------------------------------

let stopped = false;

// One line at a time, the most important first: no key, the origin refused, a snapshot of a newer version.
const notices = new Map();
const NOTICE_ORDER = ['noKey', 'refused', 'unsupported'];

function setNotice(key, text) {
  if (text === null) notices.delete(key);
  else notices.set(key, text);
  const first = NOTICE_ORDER.find((name) => notices.has(name));
  const notice = $('notice');
  notice.hidden = first === undefined;
  notice.textContent = first === undefined ? '' : notices.get(first);
}

/**
 * Shows the line for a refusal. A 401 stops everything, as no key appears without a reload. A 403 here is the
 * origin (the slicer may call every route the page uses): it stays until a ticket is issued again.
 */
function refusal(error) {
  if (!(error instanceof RequestError)) return false;
  if (error.status === 401) {
    stopped = true;
    setNotice('noKey', t.noKey);
    setLed($('feed-state'), t.feed.offline, 's-bad');
    setLed($('camera-state'), t.cam.offline, 's-bad');
    return true;
  }
  if (error.status === 403) {
    setNotice('refused', t.refused(location.origin));
    return true;
  }
  return false;
}

const own = (object, key) =>
  object && typeof key === 'string' && Object.hasOwn(object, key) ? object[key] : undefined;

function setLed(element, text, tone, live = false) {
  element.textContent = text;
  element.className = `led ${tone}${live ? ' live' : ''}${element.id === 'camera-state' ? ' cam-state' : ''}`;
}

// --- printer status -------------------------------------------------------------------------------------------

const STATE_TONES = {
  idle: 's-wait',
  preparing: 's-print',
  printing: 's-print',
  paused: 's-warn',
  finished: 's-ready',
  failed: 's-bad',
  unknown: 's-done',
};

const dash = (value) => value ?? t.unknownValue;
const clock = (value) => formatClock(value, new Date(), lang);

function render(snapshot) {
  if (checkVersion(snapshot) !== 'ok') {
    setNotice('unsupported', t.unsupported(String(snapshot?.schema_version ?? '?')));
    return;
  }
  setNotice('unsupported', null);

  const state = own(STATE_TONES, snapshot.state) ? snapshot.state : 'unknown';
  const active = state === 'printing' || state === 'preparing';
  setLed($('state'), t.states[state], STATE_TONES[state], active);

  const job = snapshot.job;
  const facts = [];
  if (job) {
    if (typeof job.progress_percent === 'number') facts.push(formatPercent(job.progress_percent, lang));
    if (typeof job.layer_current === 'number' && typeof job.layer_total === 'number' && job.layer_total > 0) {
      facts.push(t.layer(job.layer_current, job.layer_total));
    }
    if (typeof job.remaining_minutes === 'number' && (active || state === 'paused')) {
      facts.push(t.left(formatDuration(job.remaining_minutes)));
      const end = expectedEnd(snapshot.generated_at, job.remaining_minutes);
      if (end) facts.push(t.end(clock(end)));
    }
  } else {
    facts.push(t.noJob);
  }
  $('job-facts').textContent = facts.join(' · ');
  $('job-name').textContent = job?.name ?? '';
  const bar = $('progress-bar');
  bar.hidden = !job || typeof job.progress_percent !== 'number';
  bar.className = `bar ${STATE_TONES[state]}`;
  if (!bar.hidden) bar.firstElementChild.style.setProperty('--p', `${job.progress_percent}%`);

  const temps = snapshot.temperatures ?? {};
  $('t-nozzle').textContent = dash(formatTemperature(temps.nozzle));
  $('t-bed').textContent = dash(formatTemperature(temps.bed));
  $('t-chamber').textContent = dash(formatTemperature(temps.chamber));

  const connection = snapshot.connection ?? {};
  const since = clock(connection.since);
  $('f-connection').textContent = connection.reachable
    ? since
      ? t.reachableSince(since)
      : t.reachable
    : since
      ? t.unreachableSince(since)
      : t.unreachable;
  $('f-connection').className = connection.reachable ? '' : 's-bad';
  $('f-door').textContent =
    snapshot.door_open === true ? t.doorOpen : snapshot.door_open === false ? t.doorClosed : t.unknownValue;
  $('f-door').className = snapshot.door_open ? 's-warn' : '';
  const space = snapshot.usb_stick_space;
  $('f-usb').textContent =
    snapshot.usb_stick === true
      ? [t.usbIn, space ? t.usbFree(formatBytes(space.free_bytes, lang)) : null].filter(Boolean).join(' · ')
      : snapshot.usb_stick === false
        ? t.usbNone
        : t.unknownValue;
  $('f-plate').textContent = own(t.plates, snapshot.plate?.state) ?? t.unknownValue;
  $('f-firmware').textContent = dash(snapshot.firmware?.printer);

  renderAms(snapshot.ams ?? []);
  const external = $('external');
  external.replaceChildren();
  if (snapshot.external_spool) external.append(slotItem(null, snapshot.external_spool));
  else external.append(textItem(t.unknownValue));

  const source = own(t.source, snapshot.source);
  $('source').textContent = source && snapshot.source !== 'printer' ? source : '';
  $('updated').textContent = t.updated(dash(clock(snapshot.generated_at)));
}

function renderAms(units) {
  const box = $('ams');
  box.replaceChildren();
  if (units.length === 0) {
    const none = document.createElement('p');
    none.className = 'muted';
    none.textContent = t.noAms;
    box.append(none);
    return;
  }
  for (const unit of units) {
    const section = document.createElement('div');
    section.className = 'unit';
    const head = document.createElement('p');
    head.className = 'unit-head';
    const facts = [];
    if (typeof unit.humidity_percent === 'number')
      facts.push(t.humidity(formatPercent(unit.humidity_percent, lang)));
    if (typeof unit.temperature === 'number') facts.push(`${Math.round(unit.temperature)} °C`);
    head.append(`${t.ams} ${unit.id + 1}`);
    if (facts.length > 0) {
      const figures = document.createElement('span');
      figures.className = 'fig';
      figures.textContent = facts.join(' · ');
      head.append(' · ', figures);
    }
    const list = document.createElement('ul');
    list.className = 'slots';
    for (const tray of unit.trays ?? []) list.append(slotItem(slotLabel(unit.id, tray.slot), tray));
    section.append(head, list);
    box.append(section);
  }
}

/** One filament position: the spool in its colour, the slot, material and name, what is left. */
function slotItem(label, filament) {
  const item = document.createElement('li');
  item.className = `slot${filament.in_use ? ' active' : ''}`;
  const spool = document.createElement('span');
  const color = cssColor(filament.color_hex);
  const present = filament.present !== false && (filament.material || color);
  spool.className = present ? 'spool' : 'spool empty';
  if (present && color) spool.style.setProperty('--c', color);
  const text = document.createElement('span');
  text.className = 'slot-text';
  const first = document.createElement('span');
  // The slot's name is a code (mono), the material is what the slot holds.
  if (label) {
    const id = document.createElement('span');
    id.className = 'slot-id';
    id.textContent = label;
    first.append(id, ' · ');
  }
  const what = document.createElement('strong');
  what.textContent = present ? (filament.material ?? t.unknownValue) : t.empty;
  first.append(what);
  text.append(first);
  if (present) {
    const second = document.createElement('span');
    second.className = 'muted';
    const facts = [];
    if (filament.name) facts.push(filament.name);
    if (typeof filament.remain_percent === 'number')
      facts.push(t.remain(formatPercent(filament.remain_percent, lang)));
    second.textContent = facts.join(' · ');
    if (second.textContent) text.append(second);
  }
  if (filament.in_use) {
    const use = document.createElement('span');
    use.className = 'led s-print';
    use.textContent = t.inUse;
    text.append(use);
  }
  item.append(spool, text);
  return item;
}

function textItem(text) {
  const item = document.createElement('li');
  item.className = 'muted';
  item.textContent = text;
  return item;
}

// --- the live feed, with polling while it is down -------------------------------------------------------------

// `polling`: the generation of the running poll loop, 0 for none.
const feed = { socket: null, attempt: 0, lastMessage: 0, polling: 0, retryTimer: 0, live: false };

/** Asks for the snapshot every 5 s until `stopPolling()`; a newer start ends an older loop. */
async function pollLoop(generation) {
  const current = () => !stopped && !feed.live && feed.polling === generation;
  while (current()) {
    try {
      const snapshot = await request('/api/printer');
      // The live feed may have come up while this request was under way: its snapshot is the newer one.
      if (!current()) return;
      render(snapshot);
      setLed($('feed-state'), t.feed.polling, 's-warn');
    } catch (error) {
      if (!refusal(error) && current()) setLed($('feed-state'), t.feed.offline, 's-bad');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

let pollGeneration = 0;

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

/** Drops the current socket, whatever its state, and falls back to polling until the next one delivers. */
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
}

async function connectFeed() {
  if (stopped || feed.socket) return;
  // Only before anything arrived: while polling delivers, its state stays.
  if (feed.attempt === 0 && !feed.live && !feed.polling) setLed($('feed-state'), t.feed.connecting, 's-wait');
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
      setLed($('feed-state'), t.feed.live, 's-ready');
    }
    render(message.snapshot);
  };
  socket.onclose = () => feedDown();
}

// A connection that went silent (no snapshot, no heartbeat) for 60 s is dead, even if no close arrived.
setInterval(() => {
  if (feed.socket && Date.now() - feed.lastMessage > SILENCE_MS) feedDown();
}, 5_000);

// --- the camera -----------------------------------------------------------------------------------------------

const CAMERA_RETRY_MAX_MS = 60_000;

/**
 * go2rtc's player with a fresh ticket for every connection. The player reconnects by calling `onconnect()` with
 * the URL it has, and a ticket opens one connection only, so `onconnect()` fetches a ticket first, opens with it
 * through the original, and forgets the URL at once: no reconnect, the player's own included, reuses it.
 */
class BridgeVideo extends VideoRTC {
  constructor() {
    super();
    // The modes and messages the bridge's relay passes (docs/ARCHITECTURE.md, "Camera relay"); no public STUN
    // server (the camera decision rules them out, the tailnet does not need one); video only.
    this.mode = 'webrtc,mse';
    this.media = 'video';
    this.pcConfig = { ...this.pcConfig, iceServers: [] };
    this.ticketPending = false;
    this.ticketFailures = 0;
    this.retryTimer = 0;
  }

  oninit() {
    super.oninit();
    this.video.muted = true;
    this.video.addEventListener('playing', () => {
      this.ticketFailures = 0;
      setLed($('camera-state'), t.cam.live, 's-print', true);
    });
  }

  onconnect() {
    if (stopped || !this.isConnected || this.ws || this.pc || this.ticketPending || this.retryTimer)
      return false;
    if (this.visibilityCheck && document.hidden) return false;
    this.ticketPending = true;
    setLed($('camera-state'), t.cam.connecting, 's-wait');
    fetchTicket('/api/camera/live').then(
      (ticket) => {
        this.ticketPending = false;
        if (stopped || (this.visibilityCheck && document.hidden)) return;
        this.wsURL = socketUrl('/api/camera/live', ticket);
        const opened = super.onconnect();
        this.wsURL = '';
        if (opened) this.ws.addEventListener('close', (event) => this.closed(event));
      },
      (error) => {
        this.ticketPending = false;
        if (refusal(error) && error.status === 401) return;
        if (error instanceof RequestError && error.status === 503) {
          setLed($('camera-state'), t.cam.off, 's-done');
          return;
        }
        setLed($('camera-state'), t.cam.offline, 's-bad');
        const delay = Math.min(reconnectDelay(this.ticketFailures + 1), CAMERA_RETRY_MAX_MS);
        this.ticketFailures += 1;
        this.retryTimer = setTimeout(() => {
          this.retryTimer = 0;
          this.onconnect();
        }, delay);
      },
    );
    return true;
  }

  /** After the player's own close handling: says why, when the player is about to reconnect. */
  closed(event) {
    if (this.wsState !== WebSocket.CONNECTING) return;
    if (event.code === 1014) setLed($('camera-state'), t.cam.away, 's-bad');
    else if (event.code === 1013) setLed($('camera-state'), t.cam.busy, 's-warn');
    else setLed($('camera-state'), t.cam.connecting, 's-wait');
  }
}

customElements.define('bridge-video', BridgeVideo);

async function startCamera(attempt = 0) {
  if (stopped) return;
  let status;
  try {
    status = await request('/api/camera');
  } catch (error) {
    if (refusal(error) && error.status === 401) return;
    setLed($('camera-state'), t.cam.offline, 's-bad');
    setTimeout(
      () => void startCamera(attempt + 1),
      Math.min(reconnectDelay(attempt + 1), CAMERA_RETRY_MAX_MS),
    );
    return;
  }
  if (!status.available) {
    setLed($('camera-state'), t.cam.off, 's-done');
    return;
  }
  $('camera').append(document.createElement('bridge-video'));
}

// --- start ----------------------------------------------------------------------------------------------------

setLed($('feed-state'), t.feed.connecting, 's-wait');
startPolling();
void connectFeed();
void startCamera();
