# /// script
# requires-python = ">=3.12"
#
# [tool.orcaslicer.plugin]
# id = "bonzai-filament-sync"
# name = "Bonzai Filament Sync"
# description = "Sets the filament list of the bridge printer preset from the AMS slots the bridge reports."
# author = "bye-bye-bambu"
# version = "0.1.0"
# type = "script"
# ///
"""Bonzai Filament Sync: the filament list of the bridge printer preset follows the AMS (spike E).

OrcaSlicer shows no AMS data for a printer preset that sends through a third-party print host. This plug-in
reads the AMS slots from the bridge (``GET <bridge>/api/printer``) and selects a filament preset per
occupied slot, in slot order, through OrcaSlicer's plug-in API (2.5.4).

Everything that does not need the ``orca`` module (reading the snapshot, the mapping rules, change
detection, the HTTP request) is plain functions, tested without OrcaSlicer by test_bonzai_filament_sync.py.

Threads (OrcaSlicer 2.5.4 sources, docs/HLSD/python-plugin-async-bridge.md):
- The preset list is read only on OrcaSlicer's UI thread: in on_lifecycle_event and in the Run window's
  message handler. The result is a plain-data "view".
- The bridge is fetched and presets are selected off the UI thread: by the background poller and by the
  Run action's Script worker. ``begin_update()`` blocks that thread while OrcaSlicer's UI settles.

Licence: MIT, like the repository. Written against OrcaSlicer's plug-in API; no OrcaSlicer code is copied.
The background-poller shape follows the MIT example plug-in orca-creality-cfs-sync.
"""

import json
import logging
import queue
import sys
import threading
import time
import urllib.error
import urllib.request

try:  # OrcaSlicer provides the module; the tests run without it.
    import orca
except ImportError:
    orca = None

PLUGIN_VERSION = "0.1.0"
SNAPSHOT_VERSION = 1

DEFAULTS = {
    # Base URL of the bridge or of spikes/orca-plugin/slots-server.ts, e.g. "http://<server>:8790".
    "bridge_url": "",
    # Bearer token for the bridge's API.
    "key": "",
    # The plug-in acts only while the active printer preset's name contains this (case-insensitive).
    "printer_preset_match": "Bridge",
    # Seconds between two requests to the bridge (at least 2).
    "poll_seconds": 5,
    # The spool on the holder at the back becomes the last filament.
    "include_external_spool": True,
    # Apply the AMS once after OrcaSlicer started, even before the AMS changed.
    "apply_on_start": True,
}

MIN_POLL_SECONDS = 2
FETCH_TIMEOUT_SECONDS = 3
MAX_RESPONSE_BYTES = 1_000_000

# ---------------------------------------------------------------------------------------------------------
# Logging: OrcaSlicer tees sys.stderr to %APPDATA%\OrcaSlicer\log\python_<date>_<pid>.log.


class _StderrHandler(logging.Handler):
    """Writes to whatever sys.stderr is at the moment of the record (OrcaSlicer replaces it)."""

    def emit(self, record):
        try:
            sys.stderr.write(self.format(record) + "\n")
            sys.stderr.flush()
        except Exception:  # never let logging break the plug-in
            pass


log = logging.getLogger("bonzai_filament_sync")
if not log.handlers:
    _handler = _StderrHandler()
    _handler.setFormatter(logging.Formatter("%(asctime)s [bonzai-filament-sync] %(levelname)s %(message)s"))
    log.addHandler(_handler)
    log.setLevel(logging.INFO)
    log.propagate = False

# ---------------------------------------------------------------------------------------------------------
# Texts the user sees (every UI in English and German). Log lines stay English.

TEXTS = {
    "en": {
        "synced": "Filament list synced from the AMS: {n} slot(s).",
        "unmapped": "AMS {pos}: no matching filament preset ({what}).",
        "add_slots": "The project has {have} filament slot(s), the AMS {want} spool(s): "
        "add {missing} with + and sync again.",
        "failed": "Filament sync: {error}",
        "title": "Bonzai filament sync",
        "sync": "Sync now",
        "close": "Close",
        "working": "Working...",
        "col_slot": "Slot",
        "col_ams": "AMS",
        "col_spool": "Spool",
        "col_preset": "Preset",
        "col_result": "Result",
    },
    "de": {
        "synced": "Filamentliste aus dem AMS übernommen: {n} Slot(s).",
        "unmapped": "AMS {pos}: kein passendes Filament-Profil ({what}).",
        "add_slots": "Das Projekt hat {have} Filament-Slot(s), das AMS {want} Spule(n): "
        "{missing} mit + hinzufügen und erneut abgleichen.",
        "failed": "Filament-Abgleich: {error}",
        "title": "Bonzai Filament-Abgleich",
        "sync": "Jetzt abgleichen",
        "close": "Schließen",
        "working": "Läuft ...",
        "col_slot": "Slot",
        "col_ams": "AMS",
        "col_spool": "Spule",
        "col_preset": "Profil",
        "col_result": "Ergebnis",
    },
}


def language(code):
    return "de" if str(code or "").lower().startswith("de") else "en"


def text(lang, key, **values):
    return TEXTS[language(lang)][key].format(**values)


# ---------------------------------------------------------------------------------------------------------
# Settings


def normalize_base_url(value):
    """'host:port' or 'http://host:port/' -> 'http://host:port'; '' when empty."""
    value = (value or "").strip()
    if not value:
        return ""
    if "://" not in value:
        value = "http://" + value
    return value.rstrip("/")


def effective_settings(stored):
    """Defaults merged with the stored config (a dict or a JSON string); bad values fall back to defaults."""
    if isinstance(stored, str):
        try:
            stored = json.loads(stored) if stored.strip() else {}
        except ValueError:
            stored = {}
    if not isinstance(stored, dict):
        stored = {}
    settings = dict(DEFAULTS)
    for key, default in DEFAULTS.items():
        value = stored.get(key, default)
        if isinstance(default, bool):
            settings[key] = value if isinstance(value, bool) else default
        elif isinstance(default, (int, float)):
            try:
                settings[key] = max(MIN_POLL_SECONDS, float(value))
            except (TypeError, ValueError):
                settings[key] = float(default)
        else:
            settings[key] = value.strip() if isinstance(value, str) else default
    settings["bridge_url"] = normalize_base_url(settings["bridge_url"])
    return settings


def printer_matches(printer_name, pattern):
    """True when the active printer preset is one the plug-in should act on."""
    if not printer_name:
        return False
    pattern = (pattern or "").strip()
    return pattern.lower() in printer_name.lower() if pattern else True


# ---------------------------------------------------------------------------------------------------------
# The bridge's snapshot (GET /api/printer; contract in src/shared/printer.ts of the bridge)


class BridgeError(Exception):
    """A problem reaching or reading the bridge; the message is meant for the log and the user."""


def fetch_snapshot(base_url, key, timeout=FETCH_TIMEOUT_SECONDS):
    """GET <base_url>/api/printer with the bearer token; returns the parsed JSON. Raises BridgeError."""
    if not base_url:
        raise BridgeError("no bridge URL set (Plugins > Bonzai Filament Sync > Config: bridge_url)")
    url = base_url + "/api/printer"
    headers = {"Accept": "application/json", "User-Agent": "bonzai-filament-sync/" + PLUGIN_VERSION}
    if key:
        headers["Authorization"] = "Bearer " + key
    request = urllib.request.Request(url, headers=headers, method="GET")
    # No proxy: the bridge is in the local network, and Windows' system proxy must not get in between.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=timeout) as response:
            body = response.read(MAX_RESPONSE_BYTES + 1)
    except PermissionError as error:
        raise BridgeError(
            "OrcaSlicer denied network access to %s; allow it in Plugins > Bonzai Filament Sync > "
            "Permissions (%s)" % (base_url, error)
        ) from error
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise BridgeError(
                "the bridge refused the key (HTTP %d); check 'key' in the config" % error.code
            ) from error
        raise BridgeError("the bridge answered HTTP %d for /api/printer" % error.code) from error
    except (urllib.error.URLError, OSError) as error:
        reason = getattr(error, "reason", error)
        raise BridgeError("cannot reach the bridge at %s: %s" % (base_url, reason)) from error
    if len(body) > MAX_RESPONSE_BYTES:
        raise BridgeError("the answer of the bridge is too large")
    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as error:
        raise BridgeError("the bridge did not answer with JSON") from error


def _rgb(color_hex):
    """'#RRGGBB' or '#RRGGBBAA' -> '#RRGGBB'; None for anything else."""
    if not isinstance(color_hex, str):
        return None
    value = color_hex.strip().upper()
    if len(value) in (7, 9) and value.startswith("#") and all(c in "0123456789ABCDEF" for c in value[1:]):
        return value[:7]
    return None


def _str_or_none(value):
    return value.strip() if isinstance(value, str) and value.strip() else None


def _spool(position, unit, slot, raw):
    return {
        "position": position,
        "unit": unit,
        "slot": slot,
        "material": _str_or_none(raw.get("material")),
        "name": _str_or_none(raw.get("name")),
        # Proposed additions to the snapshot contract (spike E); not in schema_version 1 of the bridge.
        "filament_id": _str_or_none(raw.get("filament_id")),
        "slicer_preset": _str_or_none(raw.get("slicer_preset")),
        "color": _rgb(raw.get("color_hex")),
    }


def unit_letter(unit_id):
    """AMS 0 -> 'A', 1 -> 'B', ... as the printer's screen names them; other ids stay numbers."""
    return chr(ord("A") + unit_id) if isinstance(unit_id, int) and 0 <= unit_id < 26 else "#%s" % unit_id


def spools_from_snapshot(snapshot, include_external=True):
    """The occupied filament positions in slot order: AMS units by id, slots by number, then the external spool.

    A position counts as occupied when ``present`` is true. Raises BridgeError for a snapshot it cannot read.
    """
    if not isinstance(snapshot, dict):
        raise BridgeError("the snapshot is not a JSON object")
    version = snapshot.get("schema_version")
    if version != SNAPSHOT_VERSION:
        log.warning("snapshot schema_version is %r, this plug-in knows %d; reading it anyway", version, SNAPSHOT_VERSION)
    units = snapshot.get("ams")
    if not isinstance(units, list):
        raise BridgeError("the snapshot has no 'ams' list")
    spools = []
    for unit in sorted((u for u in units if isinstance(u, dict)), key=lambda u: u.get("id", 0)):
        unit_id = unit.get("id")
        trays = unit.get("trays") if isinstance(unit.get("trays"), list) else []
        for tray in sorted((t for t in trays if isinstance(t, dict)), key=lambda t: t.get("slot", 0)):
            if tray.get("present") is not True:
                continue
            slot = tray.get("slot")
            position = "%s%d" % (unit_letter(unit_id), (slot if isinstance(slot, int) else 0) + 1)
            spools.append(_spool(position, unit_id, slot, tray))
    external = snapshot.get("external_spool")
    if include_external and isinstance(external, dict) and external.get("present") is True:
        spools.append(_spool("Ext", None, None, external))
    return spools


def spools_signature(spools):
    """A stable text that changes whenever what lies in the AMS changes."""
    keys = ("position", "material", "filament_id", "slicer_preset", "color", "name")
    return json.dumps([[spool.get(k) for k in keys] for spool in spools], separators=(",", ":"))


def describe_spool(spool):
    parts = [spool.get("material") or "material unknown"]
    if spool.get("filament_id"):
        parts.append(spool["filament_id"])
    if spool.get("color"):
        parts.append(spool["color"])
    return ", ".join(parts)


# ---------------------------------------------------------------------------------------------------------
# OrcaSlicer's presets as plain data (the "view", taken on the UI thread) and the mapping rules


def parse_config_strings(value):
    """OrcaSlicer's serialized config value -> list of strings.

    Handles a plain value ('PLA'), a ';'-separated list ('PLA;PETG') and C-style quoted items
    ('"Bambu PLA Basic @BBL P2S";"x"'). None -> [].
    """
    if value is None:
        return []
    items, current, quoted, escaped, had_quotes = [], [], False, False, False
    for char in str(value):
        if escaped:
            current.append(char)
            escaped = False
        elif quoted and char == "\\":
            escaped = True
        elif char == '"':
            quoted = not quoted
            had_quotes = True
        elif char == ";" and not quoted:
            items.append("".join(current) if had_quotes else "".join(current).strip())
            current, had_quotes = [], False
        else:
            current.append(char)
    items.append("".join(current) if had_quotes else "".join(current).strip())
    return [item for item in items if item != ""]


def first_config_string(value):
    items = parse_config_strings(value)
    return items[0] if items else None


def make_preset(name, filament_id=None, filament_type=None, user=False, compatible=True, visible=True):
    """One filament preset as the mapping rules see it."""
    return {
        "name": name,
        "filament_id": (filament_id or "").strip() or None,
        "filament_type": (filament_type or "").strip() or None,
        "user": bool(user),
        "compatible": bool(compatible),
        "visible": bool(visible),
    }


def _offered(preset):
    """What a slot's dropdown can offer: compatible with the printer and visible."""
    return preset["compatible"] and preset["visible"]


def _norm(value):
    return (value or "").strip().upper()


def _rank(preset, current):
    # The slot's current preset first (stable, respects a choice among equals), then the user's own presets,
    # then shorter and alphabetical names.
    return (preset["name"] != current, not preset["user"], len(preset["name"]), preset["name"].lower())


def _material_bases(material):
    material = _norm(material)
    if not material:
        return []
    bases = [material]
    for suffix in ("-AMS", " FOR AMS"):
        if material.endswith(suffix):
            bases.append(material[: -len(suffix)])
    return bases


def _is_generic_for(preset, base):
    name = preset["name"].upper()
    if not name.startswith("GENERIC "):
        return False
    return _norm(preset["filament_type"]) == base or name == "GENERIC " + base or name.startswith("GENERIC " + base + " ")


def choose_preset(spool, catalog, current=None):
    """Picks the filament preset for one spool.

    Returns (preset name or None, rule, reason). Rules, in order:
      1. 'slicer_preset': the name the bridge sends for the slot, if such a preset is offered;
      2. 'filament_id': presets with the spool's filament id (Bambu's tray_info_idx), the user's own first;
      3. 'material': a 'Generic <TYPE>' preset for the spool's material.
    A slot's dropdown offers only presets that are compatible with the active printer and visible.
    """
    offered = [p for p in catalog if _offered(p)]
    notes = []

    wanted = spool.get("slicer_preset")
    if wanted:
        hit = next((p for p in offered if p["name"] == wanted), None)
        if hit:
            return hit["name"], "slicer_preset", "named by the bridge"
        hidden = any(p["name"] == wanted for p in catalog)
        notes.append("preset %r %s" % (wanted, "is hidden or not compatible" if hidden else "does not exist"))

    filament_id = _norm(spool.get("filament_id"))
    if filament_id:
        hits = sorted((p for p in offered if _norm(p["filament_id"]) == filament_id), key=lambda p: _rank(p, current))
        if hits:
            reason = "filament id %s" % filament_id
            if len(hits) > 1:
                reason += " (%d candidates)" % len(hits)
            return hits[0]["name"], "filament_id", reason
        hidden = [p["name"] for p in catalog if _norm(p["filament_id"]) == filament_id]
        if hidden:
            notes.append("filament id %s only in hidden or incompatible presets, e.g. %r" % (filament_id, hidden[0]))
        else:
            notes.append("no preset has filament id %s" % filament_id)

    material = spool.get("material") or ""
    for base in _material_bases(material):
        hits = [p for p in offered if _is_generic_for(p, base)]
        if material.upper().endswith("-AMS"):
            hits.sort(key=lambda p: ("AMS" not in p["name"].upper(),) + _rank(p, current))
        else:
            hits.sort(key=lambda p: _rank(p, current))
        if hits:
            return hits[0]["name"], "material", "Generic preset for %s" % base
    if material:
        notes.append("no offered 'Generic %s' preset" % _norm(material))
    else:
        notes.append("the printer reports no material")
    return None, None, "; ".join(notes)


def plan_sync(spools, catalog, assigned):
    """What a sync does with the open project's filament slots.

    spools: occupied positions in order; catalog: presets as make_preset() gives them; assigned: the preset
    name per project slot (OrcaSlicer's filament list, slot 1 first).
    Returns {"rows": [...], "missing": n, "untouched": [slot numbers]}. A row: slot_number (1-based),
    spool, current, wanted, rule, action ('keep' | 'select' | 'unmapped'), reason.
    The plug-in API cannot add or remove filament slots, so spools beyond the project's slots are counted in
    'missing', and project slots beyond the spools are listed in 'untouched' and left as they are.
    """
    rows = []
    for index, spool in enumerate(spools[: len(assigned)]):
        current = assigned[index]
        wanted, rule, reason = choose_preset(spool, catalog, current)
        if wanted is None:
            action = "unmapped"
        elif wanted == current:
            action = "keep"
        else:
            action = "select"
        rows.append(
            {
                "slot_number": index + 1,
                "spool": spool,
                "current": current,
                "wanted": wanted,
                "rule": rule,
                "action": action,
                "reason": reason,
            }
        )
    return {
        "rows": rows,
        "missing": max(0, len(spools) - len(assigned)),
        "untouched": list(range(len(spools) + 1, len(assigned) + 1)),
    }


class ChangeTracker:
    """Decides when the poller applies: only when the AMS changed since the last apply, or when forced.

    A list the user edited by hand therefore stays until the AMS contents change or the user runs the sync.
    """

    def __init__(self, apply_on_start=True):
        self._last = None
        self._baseline_next = not apply_on_start

    def take_baseline_next(self):
        """The next signature becomes the baseline without applying (e.g. after a project was opened)."""
        self._baseline_next = True

    def should_apply(self, signature, force=False):
        if force:
            return True
        if self._baseline_next:
            self._baseline_next = False
            self._last = signature
            return False
        return signature != self._last

    def applied(self, signature):
        self._last = signature
        self._baseline_next = False


def summary_lines(result):
    """Log lines for a sync result."""
    lines = []
    for row in result.get("rows", []):
        line = "slot %d <- AMS %s (%s): %s" % (
            row["slot_number"],
            row["spool"]["position"],
            describe_spool(row["spool"]),
            row.get("result") or row["action"],
        )
        if row.get("wanted"):
            line += " %r" % row["wanted"]
        if row.get("reason"):
            line += " [%s]" % row["reason"]
        lines.append(line)
    if result.get("missing"):
        lines.append("%d spool(s) have no project slot: add slots with + (the API cannot add them)" % result["missing"])
    if result.get("untouched"):
        lines.append("project slots %s left as they are (the API cannot remove slots)" % result["untouched"])
    return lines


# ---------------------------------------------------------------------------------------------------------
# The OrcaSlicer side. Nothing below runs without the orca module.

WINDOW_HTML = r"""<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font:13px/1.45 var(--orca-font,system-ui,sans-serif);color:var(--orca-fg,#222);background:var(--orca-bg,#fafafa)}
header{display:flex;gap:8px;align-items:center;padding:12px 16px;border-bottom:1px solid rgba(127,127,127,.3)}
h1{font-size:15px;margin:0;flex:1}
button{font:inherit;padding:6px 14px;border-radius:6px;border:1px solid #087f78;background:#087f78;color:#fff;cursor:pointer}
button.q{background:transparent;color:inherit;border-color:rgba(127,127,127,.4)}button:disabled{opacity:.5}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:6px 16px;border-bottom:1px solid rgba(127,127,127,.2)}
.sw{display:inline-block;width:12px;height:12px;border-radius:3px;border:1px solid rgba(127,127,127,.5);vertical-align:middle;margin-right:6px}
#msg{padding:10px 16px;white-space:pre-wrap}.err{color:#c33}
</style></head><body><header><h1 id="t"></h1><button id="s"></button><button class="q" id="c"></button></header>
<div id="msg"></div><table><thead><tr id="h"></tr></thead><tbody id="rows"></tbody></table><script>
const $=id=>document.getElementById(id);let L={};
function esc(x){return String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function busy(b){$('s').disabled=b;if(b)$('msg').textContent=L.working||'...';}
orca.onMessage(m=>{if(m.labels){L=m.labels;$('t').textContent=L.title;$('s').textContent=L.sync;$('c').textContent=L.close;
 $('h').innerHTML=[L.col_slot,L.col_ams,L.col_spool,L.col_preset,L.col_result].map(x=>'<th>'+esc(x)+'</th>').join('')}
 if(m.busy!==undefined)busy(m.busy);if(m.message!==undefined){$('msg').textContent=m.message;$('msg').className=m.error?'err':''}
 if(m.rows)$('rows').innerHTML=m.rows.map(r=>'<tr><td>'+esc(r.slot)+'</td><td>'+esc(r.ams)+'</td><td>'+
  (r.color?'<span class="sw" style="background:'+esc(r.color)+'"></span>':'')+esc(r.spool)+'</td><td>'+esc(r.preset)+
  '</td><td>'+esc(r.result)+'</td></tr>').join('')});
$('s').onclick=()=>{busy(true);orca.postMessage({cmd:'sync'})};$('c').onclick=()=>orca.close();
orca.postMessage({cmd:'ready'});
</script></body></html>"""


def _call_quietly(what, fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except Exception as error:  # a host call failing must not end the plug-in
        log.warning("%s failed: %s", what, error)
        return None


if orca is not None:

    def read_orca_view():
        """The presets as plain data. Call on the UI thread only (the live preset objects belong to it)."""
        bundle = orca.host.preset_bundle()
        printer = bundle.current_printer_preset().name
        assigned = [str(name) for name in bundle.current_filament_preset_names()]
        filaments = bundle.filaments
        catalog = []
        for index in range(filaments.size()):
            preset = filaments.preset(index)
            if preset.is_default:
                continue
            catalog.append(
                make_preset(
                    preset.name,
                    first_config_string(preset.config_value("filament_id")),
                    first_config_string(preset.config_value("filament_type")),
                    user=preset.is_user(),
                    compatible=preset.is_compatible,
                    visible=preset.is_visible,
                )
            )
        return {"printer": printer, "assigned": assigned, "catalog": catalog, "taken_at": time.time()}

    class FilamentSync(orca.script.ScriptPluginCapabilityBase):
        """Script capability: Run opens a status window and syncs; a background poller follows the AMS."""

        def __init__(self):
            super().__init__()
            self._lock = threading.Lock()  # guards the fields below; never held across a host call
            self._view = None  # plain-data presets, taken on the UI thread
            self._ui_thread = None
            self._lang = "en"
            self._force_reason = None
            self._tracker = None
            self._applying = False
            self._apply_lock = threading.Lock()  # poller and Run never select presets at the same time
            self._wake = threading.Event()
            self._stop = threading.Event()
            self._thread = None
            self._last_problem = None
            self._waiting_logged = False
            self._colour_note_logged = False
            self._commands = None
            self._window = None

        # -- identity and config ----------------------------------------------------------------------

        def get_name(self):
            return "Bonzai filament sync"

        def get_default_config(self):
            return dict(DEFAULTS)

        def _settings(self):
            return effective_settings(_call_quietly("get_config", self.get_config) or "{}")

        # -- lifecycle --------------------------------------------------------------------------------

        def on_load(self):
            log.info("loaded, version %s", PLUGIN_VERSION)
            self._start_poller()

        def on_unload(self):
            self._stop.set()
            self._wake.set()
            self._enqueue({"cmd": "close"})

        def on_cancelled(self):
            self._enqueue({"cmd": "close"})

        def on_lifecycle_event(self, event, context):
            # Runs on the thread that fires the event; in 2.5.4 the UI thread for the events used here
            # (Tab::select_preset, Plater::new_project, Plater::load_project). Must stay fast and never wait.
            if not self._on_ui_thread():
                return
            events = orca.LifecycleEvent
            name = getattr(context, "name", "")
            kind = getattr(context, "msg", "")
            if event == events.PresetSelected:
                if self._applying:
                    return  # our own selection; the view is refreshed after the sync
                self._refresh_view("preset selected: %s %r" % (kind, name))
                if kind == "printer":
                    self._request("printer preset selected: %s" % name)
                    self._start_poller()
            elif event == events.NewProject:
                self._refresh_view("new project")
                self._request("new project")
            elif event == events.ProjectOpened:
                self._refresh_view("project opened")
                # An opened project keeps its filament list until the AMS changes or the user runs the sync.
                with self._lock:
                    if self._tracker is None:
                        self._tracker = ChangeTracker(apply_on_start=False)
                    else:
                        self._tracker.take_baseline_next()
            elif event == events.PresetSaved:
                self._refresh_view("preset saved")
            elif self._view is None or self._view.get("stale"):
                self._refresh_view("event %s" % event)

        # -- Run: a small status window; the sync runs on this Script worker -------------------------

        def execute(self):
            if self._window is not None and _call_quietly("window state", self._window.is_open):
                return orca.ExecutionResult.success("The window is already open.")
            commands = queue.Queue()
            self._commands = commands
            try:
                self._start_poller()
                self._window = orca.host.ui.create_window(
                    title="Bonzai filament sync",
                    html=WINDOW_HTML,
                    width=780,
                    height=380,
                    on_message=self._on_window_message,
                    on_close=lambda: self._enqueue({"cmd": "close"}),
                )
                while True:
                    command = commands.get()
                    if command.get("cmd") == "close":
                        return orca.ExecutionResult.success("Bonzai filament sync closed.")
                    lang = command.get("lang", "en")
                    try:
                        result = self.sync(reason="Run")
                        self._post(self._window_payload(result, lang))
                    except Exception as error:
                        log.warning("Run: %s", error)
                        self._post({"busy": False, "error": True, "message": text(lang, "failed", error=error)})
            except Exception as error:
                return orca.ExecutionResult.failure(
                    orca.PluginResult.RecoverableError, "Bonzai filament sync: %s" % error
                )
            finally:
                if self._commands is commands:
                    self._commands = None
                self._window = None

        def _on_window_message(self, message):
            # UI thread: take the view here, hand the network and the selection to the Script worker.
            message = dict(message) if isinstance(message, dict) else {}
            self._refresh_view("Run window")
            if message.get("cmd") == "ready":
                self._post({"labels": TEXTS[self._lang], "busy": True})
            self._enqueue({"cmd": "sync", "lang": self._lang})

        def _enqueue(self, command):
            commands = self._commands
            if commands is not None:
                commands.put(command)

        def _post(self, payload):
            window = self._window
            if window is not None and _call_quietly("window state", window.is_open):
                _call_quietly("window post", window.post, payload)

        @staticmethod
        def _window_payload(result, lang):
            rows = []
            for row in result.get("rows", []):
                spool = row["spool"]
                outcome = row.get("result") or row["action"]
                rows.append(
                    {
                        "slot": row["slot_number"],
                        "ams": spool["position"],
                        "spool": describe_spool(spool),
                        "color": spool.get("color"),
                        "preset": row.get("wanted") or row.get("current") or "",
                        "result": outcome + (" - " + row["reason"] if row.get("reason") else ""),
                    }
                )
            notes = [result["message"]] if result.get("message") else []
            if result.get("missing"):
                notes.append(
                    text(lang, "add_slots", have=result["slots"], want=result["spools"], missing=result["missing"])
                )
            return {"busy": False, "error": False, "message": "\n".join(notes), "rows": rows}

        # -- the background poller --------------------------------------------------------------------

        def _start_poller(self):
            if self._thread is not None and self._thread.is_alive():
                return
            try:
                self._stop.clear()
                thread = threading.Thread(target=self._poll_loop, name="bonzai-filament-sync", daemon=True)
                thread.start()
                self._thread = thread
            except Exception as error:  # threading permission refused
                log.warning("cannot start the background poller (%s); allow threads in Plugins > Permissions", error)

        def _request(self, reason):
            with self._lock:
                self._force_reason = reason
            self._wake.set()

        def _poll_loop(self):
            log.info("background poller started")
            while not self._stop.is_set():
                settings = self._settings()
                try:
                    self._poll_once(settings)
                except Exception as error:  # keep polling; report each new problem once
                    self._problem("poll: %s" % error)
                self._wake.wait(settings["poll_seconds"])
                self._wake.clear()
            log.info("background poller stopped")

        def _poll_once(self, settings):
            if not settings["bridge_url"]:
                self._problem("no bridge_url in the config yet (Plugins > Bonzai Filament Sync > Config)")
                return
            with self._lock:
                if self._tracker is None:
                    self._tracker = ChangeTracker(settings["apply_on_start"])
                view = self._view
            if view is None:
                if not self._waiting_logged:
                    log.info("waiting for OrcaSlicer's preset list: select the printer preset or press Run")
                    self._waiting_logged = True
                return
            if not printer_matches(view["printer"], settings["printer_preset_match"]):
                self._problem(
                    "printer preset %r does not contain %r: not acting"
                    % (view["printer"], settings["printer_preset_match"])
                )
                return
            snapshot = fetch_snapshot(settings["bridge_url"], settings["key"])
            spools = spools_from_snapshot(snapshot, settings["include_external_spool"])
            signature = spools_signature(spools)
            with self._lock:
                reason, self._force_reason = self._force_reason, None
                apply_now = self._tracker.should_apply(signature, force=reason is not None)
            self._last_problem = None
            if apply_now:
                self._apply(spools, view, reason or "the AMS changed", signature, notify=True)

        def _problem(self, message):
            if message != self._last_problem:
                log.info(message)
                self._last_problem = message

        # -- sync -------------------------------------------------------------------------------------

        def sync(self, reason="Run"):
            """One sync now, whatever changed (Run). Returns the result dict; raises BridgeError."""
            settings = self._settings()
            with self._lock:
                view = self._view
                if self._tracker is None:
                    self._tracker = ChangeTracker(settings["apply_on_start"])
            if view is None:
                raise BridgeError("OrcaSlicer's preset list is not read yet; select the printer preset once")
            if not printer_matches(view["printer"], settings["printer_preset_match"]):
                raise BridgeError(
                    "the active printer preset %r does not contain %r (config: printer_preset_match)"
                    % (view["printer"], settings["printer_preset_match"])
                )
            snapshot = fetch_snapshot(settings["bridge_url"], settings["key"])
            spools = spools_from_snapshot(snapshot, settings["include_external_spool"])
            return self._apply(spools, view, reason, spools_signature(spools), notify=False)

        def _apply(self, spools, view, reason, signature, notify):
            with self._apply_lock:
                plan = plan_sync(spools, view["catalog"], view["assigned"])
                result = dict(plan, spools=len(spools), slots=len(view["assigned"]), message="")
                started = time.monotonic()
                log.info(
                    "sync (%s): printer %r, %d spool(s), %d project slot(s), %d preset(s) known",
                    reason,
                    view["printer"],
                    len(spools),
                    len(view["assigned"]),
                    len(view["catalog"]),
                )
                self._applying = True
                try:
                    self._select_presets(result)
                finally:
                    self._applying = False
                with self._lock:
                    if self._tracker is not None:
                        self._tracker.applied(signature)
                    if self._view is not None:
                        # The slot assignment changed; the next UI-thread event reads it again.
                        self._view = dict(self._view, stale=True)
            for line in summary_lines(result):
                log.info("  %s", line)
            log.info("sync done in %.2f s", time.monotonic() - started)
            if notify:
                self._notify(result)
            return result

        def _select_presets(self, result):
            filament = orca.host.preset.filament
            set_colour = getattr(filament, "set_slot_color", None)  # not in 2.5.4; used if a later version has it
            for row in result["rows"]:
                if row["action"] == "unmapped":
                    row["result"] = "unmapped"
                    log.warning(
                        "AMS %s (%s) not mapped: %s", row["spool"]["position"], describe_spool(row["spool"]), row["reason"]
                    )
                    continue
                try:
                    # The slot's preset is selected inside begin_update(); nothing is staged, so the transaction
                    # needs no commit. It blocks this thread while OrcaSlicer's UI settles and may show
                    # OrcaSlicer's own dialog about unsaved changes.
                    filament.begin_update(row["slot_number"], row["wanted"])
                    row["result"] = "kept" if row["action"] == "keep" else "set"
                except IndexError as error:
                    row["result"] = "error"
                    row["reason"] = "slot out of range: %s" % error
                    continue
                except ValueError as error:
                    row["result"] = "error"
                    row["reason"] = "not offered: %s" % error
                    continue
                except RuntimeError as error:
                    row["result"] = "error"
                    row["reason"] = str(error)
                    if "cancel" in str(error).lower():
                        result["message"] = "stopped: the selection was cancelled in OrcaSlicer's dialog"
                        break
                    continue
                colour = row["spool"].get("color")
                if colour and set_colour is not None:
                    try:
                        try:
                            set_colour(row["slot_number"], colour)
                        except TypeError:
                            set_colour(row["slot_number"], [colour])
                        row["result"] += ", colour set"
                    except Exception as error:
                        row["result"] += ", colour failed (%s)" % error
                elif colour and not self._colour_note_logged:
                    log.info("this OrcaSlicer offers plug-ins no way to set a slot's colour; colours stay as they are")
                    self._colour_note_logged = True

        def _notify(self, result):
            levels = orca.host.ui.NotificationLevel
            push = orca.host.ui.push_notification
            lang = self._lang
            done = sum(1 for row in result["rows"] if str(row.get("result", "")).startswith(("set", "kept")))
            _call_quietly("notification", push, levels.RegularNotificationLevel, text(lang, "synced", n=done))
            for row in result["rows"]:
                if row.get("result") in ("unmapped", "error"):
                    message = text(lang, "unmapped", pos=row["spool"]["position"], what=describe_spool(row["spool"]))
                    _call_quietly("notification", push, levels.WarningNotificationLevel, message)
            if result.get("missing"):
                message = text(lang, "add_slots", have=result["slots"], want=result["spools"], missing=result["missing"])
                _call_quietly("notification", push, levels.WarningNotificationLevel, message)

        # -- reading OrcaSlicer's presets (UI thread only) -------------------------------------------

        def _on_ui_thread(self):
            ident = threading.get_ident()
            if self._ui_thread is not None:
                return ident == self._ui_thread
            # app_info() refuses to run off the UI thread in 2.5.4 (require_main_thread): a reliable probe.
            try:
                info = orca.host.app_info()
            except RuntimeError:
                return False
            self._ui_thread = ident
            if isinstance(info, dict):
                self._lang = language(info.get("language"))
                log.info(
                    "OrcaSlicer %s, language %s, stealth mode %s, Bambu network plug-in %r",
                    info.get("version"),
                    info.get("language"),
                    info.get("stealth_mode"),
                    info.get("network_plugin_version"),
                )
            return True

        def _refresh_view(self, why):
            if not self._on_ui_thread():
                return
            try:
                view = read_orca_view()
            except Exception as error:
                log.warning("cannot read OrcaSlicer's presets (%s): %s", why, error)
                return
            with self._lock:
                first = self._view is None
                self._view = view
            if first:
                log.info(
                    "preset list read (%s): printer %r, %d filament preset(s), slots %s",
                    why,
                    view["printer"],
                    len(view["catalog"]),
                    view["assigned"],
                )
                self._wake.set()

    @orca.plugin
    class BonzaiFilamentSyncPackage(orca.base):
        def register_capabilities(self):
            # Threads are asked for at load. The bridge's address is a setting, so network access is asked
            # for at the first request (or granted by hand in Plugins > Permissions).
            orca.request_permissions(threading=True)
            orca.register_capability(FilamentSync)
