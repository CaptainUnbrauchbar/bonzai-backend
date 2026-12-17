# /// script
# requires-python = ">=3.12"
#
# [tool.orcaslicer.plugin]
# id = "bonzai-filament-sync"
# name = "Bonzai Filament Sync"
# description = "Sets the filament list of the bridge printer preset from the AMS slots the bridge reports."
# author = "bye-bye-bambu"
# version = "0.2.0"
# type = "script"
# ///
"""Bonzai Filament Sync: the filament list of the bridge printer preset follows the AMS (spike E).

OrcaSlicer shows no AMS data for a printer preset that sends through a third-party print host. This plug-in
reads the AMS slots from the bridge (``GET <bridge>/api/printer``) and selects a filament preset per
occupied slot, in slot order, through OrcaSlicer's plug-in API (2.5.4).

Two capabilities (spike E2 added the second):
- ``FilamentSync`` (script): selects presets per slot through ``begin_update()``; it cannot add or remove
  slots or set colours.
- ``BridgeAgent`` (printer agent, ``orca.printer_agent.PrinterAgentBase``): selected as the printer agent of
  the bridge printer preset, it feeds OrcaSlicer's own device model with Bambu-shaped status messages built
  from the same snapshot, so OrcaSlicer's native AMS sync button appears and sets the number of slots and
  their colours on click. While the agent is live, ``FilamentSync`` stops syncing on its own and only
  upgrades, after OrcaSlicer's sync, the slots that still hold OrcaSlicer's own pick to the user's preset
  or to the bridge's ``slicer_preset`` (colours stay untouched).

Everything that does not need the ``orca`` module (reading the snapshot, the mapping rules, change
detection, the HTTP request, the Bambu-shaped messages) is plain functions, tested without OrcaSlicer by
test_bonzai_filament_sync.py.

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
import os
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

PLUGIN_VERSION = "0.2.0"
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
    # Printer agent (spike E2): OrcaSlicer's model id of the printer, announced when no print host is set.
    "model_id": "N7",
    # Path of OrcaSlicer's resources/printers/bambu_filament_ids.json; empty: found next to the bundled Python.
    "bambu_filament_ids": "",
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
        "upgraded": "After the AMS sync: {n} slot(s) set to your own filament preset.",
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
        "upgraded": "Nach dem AMS-Abgleich: {n} Slot(s) auf dein eigenes Filament-Profil gesetzt.",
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


def make_preset(name, filament_id=None, filament_type=None, user=False, compatible=True, visible=True, system=False):
    """One filament preset as the mapping rules see it."""
    return {
        "name": name,
        "filament_id": (filament_id or "").strip() or None,
        "filament_type": (filament_type or "").strip() or None,
        "user": bool(user),
        "compatible": bool(compatible),
        "visible": bool(visible),
        "system": bool(system),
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


def spool_filament_ids(spool, id_map=None):
    """The ids a preset may carry for this spool: Bambu's id as the printer reports it and, if OrcaSlicer's
    Bambu catalog map has a row for it, OrcaSlicer's own id (2.5.4 profiles carry minted 'OF...' ids)."""
    raw = spool.get("filament_id")
    return {i for i in (_norm(raw), _norm(orca_filament_id(raw, id_map))) if i}


def choose_preset(spool, catalog, current=None, id_map=None):
    """Picks the filament preset for one spool.

    Returns (preset name or None, rule, reason). Rules, in order:
      1. 'slicer_preset': the name the bridge sends for the slot, if such a preset is offered;
      2. 'filament_id': presets with the spool's filament id (Bambu's tray_info_idx, or OrcaSlicer's id for
         it from id_map), the user's own first;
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
    ids = spool_filament_ids(spool, id_map)
    if filament_id:
        hits = sorted((p for p in offered if _norm(p["filament_id"]) in ids), key=lambda p: _rank(p, current))
        if hits:
            reason = "filament id %s" % filament_id
            translated = orca_filament_id(spool.get("filament_id"), id_map)
            if _norm(translated) != filament_id:
                reason += " (OrcaSlicer %s)" % translated
            if len(hits) > 1:
                reason += " (%d candidates)" % len(hits)
            return hits[0]["name"], "filament_id", reason
        hidden = [p["name"] for p in catalog if _norm(p["filament_id"]) in ids]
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


def plan_sync(spools, catalog, assigned, id_map=None):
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
        wanted, rule, reason = choose_preset(spool, catalog, current, id_map)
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
# OrcaSlicer's Bambu catalog map (2.5.4): Bambu's filament ids ('GFG97') <-> OrcaSlicer's minted ids ('OF...').
# OrcaSlicer's own Bambu agent swaps them at its boundary; a Python agent cannot override that hook, so the
# plug-in reads the map OrcaSlicer ships (resources/printers/bambu_filament_ids.json, inside OrcaSlicer's
# read-only allowed root for plug-ins) and swaps on a hit, leaving every other id untouched. Nothing of the
# file is copied into this repository.

BAMBU_ID_MAP_PARTS = ("resources", "printers", "bambu_filament_ids.json")


def bambu_id_map_paths(base_prefix, executable, override=""):
    """Where the map may lie: the configured path, else next to the bundled Python (Windows: <install>/python
    is the Python home, <install>/resources the resources) or next to the executable."""
    candidates = []
    if override:
        candidates.append(override)
    for root in (base_prefix, os.path.dirname(executable or "")):
        if not root:
            continue
        for folder in (root, os.path.dirname(root)):
            path = os.path.join(folder, *BAMBU_ID_MAP_PARTS)
            if path not in candidates:
                candidates.append(path)
    return candidates


def parse_bambu_id_map(document):
    """The parsed map file -> {Bambu id (upper case): OrcaSlicer id}; {} for anything it cannot read."""
    rows = document.get("filaments") if isinstance(document, dict) else None
    if not isinstance(rows, dict):
        return {}
    result = {}
    for orca_id, row in rows.items():
        bambu_id = row.get("bambu_id") if isinstance(row, dict) else None
        if isinstance(orca_id, str) and orca_id.strip() and isinstance(bambu_id, str) and bambu_id.strip():
            result[bambu_id.strip().upper()] = orca_id.strip()
    return result


def load_bambu_id_map(paths):
    """(map, path) of the first readable file of paths; ({}, None) if there is none."""
    for path in paths:
        try:
            with open(path, encoding="utf-8") as f:
                id_map = parse_bambu_id_map(json.load(f))
        except (OSError, ValueError):
            continue
        if id_map:
            return id_map, path
    return {}, None


def orca_filament_id(filament_id, id_map):
    """Bambu's id -> OrcaSlicer's id when the map has a row for it; anything else unchanged."""
    if not isinstance(filament_id, str) or not filament_id.strip() or not id_map:
        return filament_id
    return id_map.get(filament_id.strip().upper(), filament_id.strip())


class IdMapCache:
    """Loads the map once per configured path; logs where it came from."""

    def __init__(self):
        self._lock = threading.Lock()
        self._loaded = {}

    def get(self, override=""):
        with self._lock:
            if override not in self._loaded:
                id_map, path = load_bambu_id_map(
                    bambu_id_map_paths(getattr(sys, "base_prefix", ""), getattr(sys, "executable", ""), override)
                )
                if path:
                    log.info("Bambu filament id map: %d row(s) from %s", len(id_map), path)
                else:
                    log.warning("Bambu filament id map not found; Bambu ids stay as they are (set 'bambu_filament_ids')")
                self._loaded[override] = id_map
            return self._loaded[override]


ID_MAPS = IdMapCache()

# ---------------------------------------------------------------------------------------------------------
# After OrcaSlicer's own AMS sync (printer agent live): which slots the script capability upgrades


def is_native_pick(spool, preset, id_map=None):
    """True when a slot's preset is what OrcaSlicer's own sync picks for the spool: a preset (not the user's)
    with the spool's filament id, or a 'Generic <material>' preset. PresetBundle::sync_ams_list matches only
    root presets by filament id and falls back to 'Generic <type>', so it never picks a derived user preset."""
    if preset is None or preset["user"]:
        return False
    if _norm(preset["filament_id"]) in spool_filament_ids(spool, id_map):
        return True
    return any(_is_generic_for(preset, base) for base in _material_bases(spool.get("material")))


def plan_upgrade(spools, catalog, assigned, colours=None, id_map=None):
    """What the script capability changes after OrcaSlicer's own AMS sync set count, order and colours.

    Acts only when the project's slots line up with the spools (same count, same colours where known), and
    only on a slot that still holds OrcaSlicer's own pick (is_native_pick), moving it to the preset the bridge
    names (rule 'slicer_preset') or to the user's own preset with the spool's filament id. Every other slot,
    and a slot the user changed by hand, is left. Returns plan_sync's shape plus 'aligned' and 'reason';
    rows: action 'select' or 'leave'.
    """
    result = {"rows": [], "missing": 0, "untouched": [], "aligned": False, "reason": ""}
    if len(assigned) != len(spools):
        result["reason"] = "the project has %d filament slot(s), the AMS %d spool(s)" % (len(assigned), len(spools))
        return result
    if colours is not None:
        for index, spool in enumerate(spools):
            have = _rgb(colours[index]) if index < len(colours) else None
            if spool.get("color") and have and have != spool["color"]:
                result["reason"] = "slot %d has colour %s, AMS %s has %s" % (index + 1, have, spool["position"], spool["color"])
                return result
    result["aligned"] = True
    by_name = {p["name"]: p for p in catalog}
    for index, spool in enumerate(spools):
        current = assigned[index]
        row = {"slot_number": index + 1, "spool": spool, "current": current, "wanted": None, "rule": None}
        wanted, rule, reason = choose_preset(spool, catalog, None, id_map)
        if not is_native_pick(spool, by_name.get(current), id_map):
            row.update(action="leave", reason="not OrcaSlicer's own pick: left as chosen")
        elif wanted is None or wanted == current:
            row.update(action="leave", reason=reason if wanted is None else "already the best preset")
        elif rule == "slicer_preset" or by_name.get(wanted, {}).get("user"):
            row.update(action="select", wanted=wanted, rule=rule, reason=reason)
        else:
            row.update(action="leave", reason="OrcaSlicer's pick stands (no user preset or slicer_preset)")
        result["rows"].append(row)
    return result


# ---------------------------------------------------------------------------------------------------------
# The printer agent's messages: the snapshot in the Bambu-shaped JSON MachineObject::parse_json reads
# (OrcaSlicer 2.5.4: DevFilaSystemParser::ParseV1_0 for print.ams, MachineObject::parse_vt_tray for
# print.vir_slot, the info/get_version branch for module versions).

AGENT_ID = "bonzai-bridge"
AGENT_NAME = "Bonzai Bridge"
AGENT_DEVICE_NAME = "Bonzai bridge"
VIRTUAL_TRAY_ID = "255"
EMPTY_TAG_UID = "0000000000000000"
CONNECT_OK = 0  # bambu_networking.hpp ConnectStatusOk
NETWORK_CMD_NOT_SUPPORTED = -7010  # IPrinterAgent.hpp ORCA_NETWORK_ERR_CMD_NOT_SUPPORTED
KEEPALIVE_SECONDS = 10  # MachineObject::is_connected() gives up after 30 s without a message
SSDP_SECONDS = 15
GCODE_STATES = {
    "idle": "IDLE",
    "preparing": "PREPARE",
    "printing": "RUNNING",
    "paused": "PAUSE",
    "finished": "FINISH",
    "failed": "FAILED",
}


def device_id_from_url(url):
    """'http://host:port/path' -> 'host:port', as OrcaSlicer derives a device id from a print host
    (MachineObject::dev_id_from_address with no separate port)."""
    value = (url or "").strip()
    for scheme in ("http://", "https://"):
        if value.startswith(scheme):
            value = value[len(scheme):]
            break
    return value.split("/", 1)[0]


def printer_colour(color_hex):
    """'#RRGGBB' or '#RRGGBBAA' -> 'RRGGBBAA' as the printer sends tray_color; '' for anything else."""
    if not isinstance(color_hex, str):
        return ""
    value = color_hex.strip().lstrip("#").upper()
    if len(value) not in (6, 8) or any(c not in "0123456789ABCDEF" for c in value):
        return ""
    return value if len(value) == 8 else value + "FF"


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def bambu_tray(tray_id, raw, id_map=None):
    """One filament position as the printer reports it; only the id for an empty position."""
    tray = {"id": str(tray_id)}
    if not isinstance(raw, dict) or raw.get("present") is not True:
        return tray
    colour = printer_colour(raw.get("color_hex"))
    remain = _number(raw.get("remain_percent"))
    tray.update(
        {
            # MachineObject reads tray_info_idx only together with tray_type; OrcaSlicer's sync skips a
            # position whose filament id is empty.
            "tray_type": _str_or_none(raw.get("material")) or "",
            "tray_info_idx": orca_filament_id(_str_or_none(raw.get("filament_id")), id_map) or "",
            "tray_sub_brands": _str_or_none(raw.get("name")) or "",
            "tray_color": colour,
            "cols": [colour] if colour else [],
            "remain": int(remain) if remain is not None else -1,
            "tag_uid": EMPTY_TAG_UID,
        }
    )
    return tray


def build_print_status(snapshot, include_external=True, id_map=None, sequence_id=0):
    """The snapshot as a full 'push_status' message (msg 0, like a printer's answer to pushall)."""
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("ams"), list):
        raise BridgeError("the snapshot has no 'ams' list")
    units, ams_bits, tray_bits = [], 0, 0
    for unit in sorted((u for u in snapshot["ams"] if isinstance(u, dict)), key=lambda u: u.get("id", 0)):
        unit_id = unit.get("id")
        if not isinstance(unit_id, int) or not 0 <= unit_id < 4:
            continue  # the bit fields cover AMS 0-3; others are not shown
        ams_bits |= 1 << unit_id
        trays = []
        for tray in sorted((t for t in unit.get("trays") or [] if isinstance(t, dict)), key=lambda t: t.get("slot", 0)):
            slot = tray.get("slot")
            if not isinstance(slot, int) or not 0 <= slot < 4:
                continue
            if tray.get("present") is True:
                tray_bits |= 1 << (unit_id * 4 + slot)
            trays.append(bambu_tray(slot, tray, id_map))
        entry = {"id": str(unit_id), "tray": trays}
        if _number(unit.get("humidity_percent")) is not None:
            entry["humidity_raw"] = str(int(unit["humidity_percent"]))
        if _number(unit.get("temperature")) is not None:
            entry["temp"] = str(unit["temperature"])
        units.append(entry)
    status = {
        "command": "push_status",
        "msg": 0,
        "sequence_id": str(sequence_id),
        "gcode_state": GCODE_STATES.get(snapshot.get("state"), "IDLE"),
        "ams": {"ams": units, "ams_exist_bits": "%x" % ams_bits, "tray_exist_bits": "%x" % tray_bits},
    }
    if include_external:
        status["vir_slot"] = [bambu_tray(VIRTUAL_TRAY_ID, snapshot.get("external_spool"), id_map)]
    temperatures = snapshot.get("temperatures") if isinstance(snapshot.get("temperatures"), dict) else {}
    for key, name in (("nozzle", "nozzle"), ("bed", "bed")):
        reading = temperatures.get(key) if isinstance(temperatures.get(key), dict) else {}
        if _number(reading.get("current")) is not None:
            status[name + "_temper"] = reading["current"]
        if _number(reading.get("target")) is not None:
            status[name + "_target_temper"] = reading["target"]
    return {"print": status}


def build_version_info(snapshot, sequence_id="0"):
    """The answer to 'get_version': one 'ota' module, enough for MachineObject::is_info_ready()."""
    firmware = snapshot.get("firmware") if isinstance(snapshot, dict) else None
    version = firmware.get("printer") if isinstance(firmware, dict) else None
    module = {
        "name": "ota",
        "product_name": AGENT_DEVICE_NAME,
        "sw_ver": version if isinstance(version, str) and version.strip() else "00.00.00.00",
        "hw_ver": "",
        "sn": "",
    }
    return {"info": {"command": "get_version", "sequence_id": str(sequence_id), "result": "success", "module": [module]}}


def build_ssdp_message(dev_id, model_id):
    """A discovery record as DeviceManager::on_machine_alive reads it (every key is required)."""
    return json.dumps(
        {
            "dev_name": AGENT_DEVICE_NAME,
            "dev_id": dev_id,
            "dev_ip": dev_id,  # host:port; MachineObject::connect() takes host and port from it
            "dev_type": model_id,
            "dev_signal": "-50",
            "connect_type": "lan",
            "bind_state": "free",
            "sec_link": "",
            "ssdp_version": "",
            "connection_name": "",
        }
    )


def status_signature(message):
    """Changes whenever a status message says something new (the sequence id does not count)."""
    status = dict(message.get("print", {}))
    status.pop("sequence_id", None)
    return json.dumps(status, sort_keys=True, separators=(",", ":"))


def describe_status(message):
    """One log line per AMS position of a status message."""
    status = message.get("print", {})
    parts = []
    for unit in status.get("ams", {}).get("ams", []):
        for tray in unit.get("tray", []):
            position = "%s%d" % (unit_letter(int(unit["id"])), int(tray["id"]) + 1)
            parts.append("%s %s" % (position, "%s/%s/%s" % (tray.get("tray_type"), tray.get("tray_info_idx"), tray.get("tray_color")) if "tray_type" in tray else "empty"))
    for tray in status.get("vir_slot", []):
        parts.append("Ext %s" % ("%s/%s/%s" % (tray.get("tray_type"), tray.get("tray_info_idx"), tray.get("tray_color")) if "tray_type" in tray else "empty"))
    return ", ".join(parts)


def parse_printer_commands(json_str):
    """What OrcaSlicer asks the printer: [(section, command, sequence_id)], e.g. ('pushing', 'pushall', '7')."""
    try:
        document = json.loads(json_str)
    except (TypeError, ValueError):
        return []
    if not isinstance(document, dict):
        return []
    commands = []
    for section, body in document.items():
        if isinstance(body, dict):
            commands.append((section, str(body.get("command", "")), str(body.get("sequence_id", "0"))))
    return commands


class SharedState:
    """What the two capabilities share: whether the agent is live, and the bridge's latest snapshot."""

    def __init__(self):
        self._lock = threading.Lock()
        self.script = None  # the FilamentSync instance; its config is the plug-in's config
        self._agent_device = None
        self._snapshot = None
        self._snapshot_at = 0.0

    def set_agent_device(self, dev_id):
        with self._lock:
            self._agent_device = dev_id

    def agent_live(self):
        with self._lock:
            return self._agent_device is not None

    def store_snapshot(self, snapshot, now=None):
        with self._lock:
            self._snapshot = snapshot
            self._snapshot_at = time.monotonic() if now is None else now

    def recent_snapshot(self, max_age, now=None):
        now = time.monotonic() if now is None else now
        with self._lock:
            if self._snapshot is not None and now - self._snapshot_at <= max_age:
                return self._snapshot
        return None


SHARED = SharedState()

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
                    system=getattr(preset, "is_system", False),
                )
            )
        # The slots' colours live in the project config (filament_colour), part of the full config.
        try:
            colours = parse_config_strings(bundle.full_config_value("filament_colour"))
        except Exception:  # not offered: the upgrade then checks no colours
            colours = None
        return {"printer": printer, "assigned": assigned, "catalog": catalog, "colours": colours, "taken_at": time.time()}

    class FilamentSync(orca.script.ScriptPluginCapabilityBase):
        """Script capability: Run opens a status window and syncs; a background poller follows the AMS."""

        def __init__(self):
            super().__init__()
            SHARED.script = self  # the printer agent reads the plug-in's settings from here
            self._last_upgrade_key = None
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
                if kind == "filament" and SHARED.agent_live():
                    # OrcaSlicer's own AMS sync ends with selecting slot 1's preset in the filament tab
                    # (Sidebar::sync_ams_list); look whether there are slots to upgrade.
                    self._request("filament preset selected while the printer agent is live")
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
            if SHARED.agent_live():
                self._upgrade_after_native_sync(settings, view)
                return
            snapshot = fetch_snapshot(settings["bridge_url"], settings["key"])
            SHARED.store_snapshot(snapshot)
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

        def _upgrade_after_native_sync(self, settings, view):
            """Printer agent live: OrcaSlicer's own sync sets count, order and colours on the user's click; this
            only moves slots that still hold OrcaSlicer's pick to the user's preset or the bridge's
            slicer_preset (plan_upgrade). Runs when the view or the AMS changed, never on a stale view."""
            with self._lock:
                reason, self._force_reason = self._force_reason, None
            if view.get("stale"):
                return  # our own selection is not read back yet; the next UI event refreshes the view
            snapshot = SHARED.recent_snapshot(2 * settings["poll_seconds"])
            if snapshot is None:
                snapshot = fetch_snapshot(settings["bridge_url"], settings["key"])
                SHARED.store_snapshot(snapshot)
            spools = spools_from_snapshot(snapshot, settings["include_external_spool"])
            signature = spools_signature(spools)
            key = (signature, tuple(view["assigned"]), tuple(view.get("colours") or ()))
            if key == self._last_upgrade_key and reason is None:
                return
            self._last_upgrade_key = key
            self._last_problem = None
            id_map = ID_MAPS.get(settings["bambu_filament_ids"])
            plan = plan_upgrade(spools, view["catalog"], view["assigned"], view.get("colours"), id_map)
            if not plan["aligned"]:
                self._problem("upgrade after OrcaSlicer's AMS sync waits: %s (press OrcaSlicer's sync button)" % plan["reason"])
                return
            if not any(row["action"] == "select" for row in plan["rows"]):
                log.info("after OrcaSlicer's AMS sync: nothing to upgrade (%s)", reason or "view or AMS changed")
                return
            self._apply(spools, view, reason or "upgrade after OrcaSlicer's AMS sync", signature, notify=True, plan=plan)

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

        def _apply(self, spools, view, reason, signature, notify, plan=None):
            with self._apply_lock:
                if plan is None:
                    id_map = ID_MAPS.get(self._settings()["bambu_filament_ids"])
                    plan = plan_sync(spools, view["catalog"], view["assigned"], id_map)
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
                if row["action"] == "leave":
                    row["result"] = "left"
                    continue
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
                    log.info(
                        "this OrcaSlicer offers script plug-ins no way to set a slot's colour; colours stay as they "
                        "are (OrcaSlicer's own AMS sync sets them while the Bonzai Bridge printer agent is selected)"
                    )
                    self._colour_note_logged = True

        def _notify(self, result):
            levels = orca.host.ui.NotificationLevel
            push = orca.host.ui.push_notification
            lang = self._lang
            if "aligned" in result:  # an upgrade after OrcaSlicer's own sync
                done = sum(1 for row in result["rows"] if str(row.get("result", "")).startswith("set"))
                _call_quietly("notification", push, levels.RegularNotificationLevel, text(lang, "upgraded", n=done))
            else:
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

    if getattr(orca, "printer_agent", None) is not None:
        _agent_api = orca.printer_agent

        class BridgeAgent(_agent_api.PrinterAgentBase):
            """Printer agent (spike E2): OrcaSlicer's device model sees the bridge as a LAN printer whose status
            messages come from GET <bridge>/api/printer, so OrcaSlicer's own AMS sync works for the preset.

            How OrcaSlicer 2.5.4 drives it (GUI_App::switch_printer_agent, select_machine, DeviceManager):
            selecting the agent in the printer preset installs this object as the live agent and hands it the
            callbacks (set_on_*_fn); the preset's print host becomes a LAN device with id 'host:port', whose
            selection calls connect_printer(). The agent answers with on_local_connect(0, ...); OrcaSlicer then
            asks for 'pushall' and 'get_version' through send_message_to_printer(), and every status message
            sent to on_local_message() reaches MachineObject::parse_json() and the sidebar's AMS list.

            Calls from OrcaSlicer arrive on its UI thread holding the GIL: they only record and wake. The
            bridge is fetched and messages are sent by this agent's own thread. Printing is not handled here:
            with the preset's 'third-party print host' option the upload keeps going through the print host.
            """

            def __init__(self):
                super().__init__()
                self._lock = threading.Lock()  # guards the fields below; never held across a call into OrcaSlicer
                self._callbacks = {}
                self._dev_id = None
                self._connect_reported = False
                self._push_requested = False
                self._version_requests = []
                self._discovery = False
                self._last_signature = None
                self._last_push = 0.0
                self._last_ssdp = 0.0
                self._sequence = 0
                self._ignored = set()
                self._last_problem = None
                self._wake = threading.Event()
                self._stop = threading.Event()
                self._thread = None

            # -- identity and config ------------------------------------------------------------------

            def get_name(self):
                return "Bonzai bridge printer agent"

            def get_default_config(self):
                return {}  # the agent uses the config of "Bonzai filament sync"

            def get_agent_info(self):
                return _agent_api.AgentInfo(
                    AGENT_ID, AGENT_NAME, PLUGIN_VERSION, "AMS slots and colours from the Bonzai bridge (spike E2)"
                )

            def get_filament_sync_mode(self):
                return _agent_api.FilamentSyncMode.Subscription

            def get_camera_stream_mode(self):
                return _agent_api.CameraStreamMode.None_

            def fetch_filament_info(self, dev_id, sync_mode):
                return False  # subscription mode: the status messages carry the AMS

            def _settings(self):
                script = SHARED.script
                if script is not None:
                    return script._settings()
                return effective_settings(_call_quietly("get_config", self.get_config) or "{}")

            # -- lifecycle ------------------------------------------------------------------------------

            def on_load(self):
                log.info("printer agent '%s' loaded", AGENT_ID)

            def on_unload(self):
                self._stop.set()
                self._wake.set()
                with self._lock:
                    self._dev_id = None
                    self._callbacks = {}
                SHARED.set_agent_device(None)

            def _start_thread(self):
                if self._thread is not None and self._thread.is_alive():
                    return
                try:
                    self._stop.clear()
                    thread = threading.Thread(target=self._loop, name="bonzai-bridge-agent", daemon=True)
                    thread.start()
                    self._thread = thread
                except Exception as error:  # threading permission refused
                    log.warning("printer agent cannot start its thread (%s); allow threads in Plugins > Permissions", error)

            # -- callbacks OrcaSlicer hands over (None removes one) -------------------------------------

            def _set_callback(self, name, fn):
                with self._lock:
                    self._callbacks[name] = fn
                return 0

            def set_on_ssdp_msg_fn(self, fn):
                return self._set_callback("ssdp", fn)

            def set_on_printer_connected_fn(self, fn):
                return self._set_callback("printer_connected", fn)

            def set_on_subscribe_failure_fn(self, fn):
                return self._set_callback("subscribe_failure", fn)

            def set_on_message_fn(self, fn):
                return self._set_callback("message", fn)

            def set_on_user_message_fn(self, fn):
                return self._set_callback("user_message", fn)

            def set_on_local_connect_fn(self, fn):
                return self._set_callback("local_connect", fn)

            def set_on_local_message_fn(self, fn):
                return self._set_callback("local_message", fn)

            def set_queue_on_main_fn(self, fn):
                return self._set_callback("queue_on_main", fn)

            def set_server_callback(self, fn):
                return self._set_callback("server", fn)

            def _call(self, name, *args):
                with self._lock:
                    fn = self._callbacks.get(name)
                if fn is None:
                    return False
                fn(*args)
                return True

            # -- connection -----------------------------------------------------------------------------

            def connect_printer(self, params):
                dev_id = getattr(params, "dev_id", "") or device_id_from_url(self._settings()["bridge_url"])
                with self._lock:
                    self._dev_id = dev_id
                    self._connect_reported = False
                    self._push_requested = True
                    self._last_signature = None
                SHARED.set_agent_device(dev_id)
                log.info("printer agent: connect_printer for device %s", dev_id)
                self._start_thread()
                self._wake.set()
                return 0

            def disconnect_printer(self):
                # Never wait here: OrcaSlicer's UI thread holds the GIL the agent's thread may need.
                with self._lock:
                    dev_id, self._dev_id = self._dev_id, None
                SHARED.set_agent_device(None)
                if dev_id:
                    log.info("printer agent: disconnect_printer for device %s", dev_id)
                self._wake.set()
                return 0

            def start_discovery(self, start, sending):
                with self._lock:
                    self._discovery = bool(start)
                if start:
                    self._start_thread()
                    self._wake.set()
                return True

            def get_user_selected_machine(self):
                with self._lock:
                    return self._dev_id or ""

            def set_user_selected_machine(self, dev_id):
                return 0

            def send_message(self, dev_id, json_str, qos, flag):
                return self.send_message_to_printer(dev_id, json_str, qos, flag)

            def send_message_to_printer(self, dev_id, json_str, qos, flag):
                for section, command, sequence_id in parse_printer_commands(json_str):
                    with self._lock:
                        if section == "pushing" and command in ("pushall", "start"):
                            self._push_requested = True
                            continue
                        if section == "info" and command == "get_version":
                            self._version_requests.append(sequence_id)
                            continue
                        first = (section, command) not in self._ignored
                        self._ignored.add((section, command))
                    if first:
                        # Accepted and ignored: an error code would make OrcaSlicer show a dialog for its
                        # own background requests. The printer is controlled by the bridge, not from here.
                        log.info("printer agent: ignoring the printer command %s/%s", section, command)
                self._wake.set()
                return 0

            # -- what this agent does not do ------------------------------------------------------------

            def _not_supported(self, what):
                log.warning("printer agent: %s is not supported; the upload goes through the print host", what)
                return NETWORK_CMD_NOT_SUPPORTED

            def start_print(self, params, update_fn, cancel_fn, wait_fn):
                return self._not_supported("start_print")

            def start_local_print_with_record(self, params, update_fn, cancel_fn, wait_fn):
                return self._not_supported("start_local_print_with_record")

            def start_send_gcode_to_sdcard(self, params, update_fn, cancel_fn, wait_fn):
                return self._not_supported("start_send_gcode_to_sdcard")

            def start_local_print(self, params, update_fn, cancel_fn):
                return self._not_supported("start_local_print")

            def start_sdcard_print(self, params, update_fn, cancel_fn):
                return self._not_supported("start_sdcard_print")

            def bind_detect(self, dev_ip, sec_link, detect):
                return self._not_supported("bind_detect")

            def ping_bind(self, ping_code):
                return self._not_supported("ping_bind")

            def bind(self, dev_ip, dev_id, dev_model, sec_link, timezone, improved, update_fn):
                return self._not_supported("bind")

            def unbind(self, dev_id):
                return self._not_supported("unbind")

            def check_cert(self):
                return 0

            def install_device_cert(self, dev_id, lan_only):
                return None

            # -- the agent's thread ---------------------------------------------------------------------

            def _loop(self):
                log.info("printer agent thread started")
                while not self._stop.is_set():
                    settings = self._settings()
                    try:
                        self._tick(settings)
                    except Exception as error:  # keep going; report each new problem once
                        self._problem("printer agent: %s" % error)
                    self._wake.wait(min(settings["poll_seconds"], KEEPALIVE_SECONDS))
                    self._wake.clear()
                log.info("printer agent thread stopped")

            def _problem(self, message):
                if message != self._last_problem:
                    log.info(message)
                    self._last_problem = message

            def _next_sequence(self):
                self._sequence += 1
                return self._sequence

            def _tick(self, settings, now=None):
                now = time.monotonic() if now is None else now
                with self._lock:
                    dev_id, discovery = self._dev_id, self._discovery
                if dev_id is None and not discovery:
                    return
                if not settings["bridge_url"]:
                    self._problem("printer agent: no bridge_url in the config of Bonzai Filament Sync yet")
                    return
                snapshot = fetch_snapshot(settings["bridge_url"], settings["key"])
                SHARED.store_snapshot(snapshot)
                self._last_problem = None
                if dev_id is None:
                    # No device connected yet: announce the bridge, for a preset without a print host.
                    if now - self._last_ssdp >= SSDP_SECONDS:
                        self._last_ssdp = now
                        announced = device_id_from_url(settings["bridge_url"])
                        if self._call("ssdp", build_ssdp_message(announced, settings["model_id"])):
                            log.info("printer agent: announced device %s (model %s)", announced, settings["model_id"])
                    return
                with self._lock:
                    report_connect = not self._connect_reported
                    self._connect_reported = True
                    versions, self._version_requests = self._version_requests, []
                    push_requested, self._push_requested = self._push_requested, False
                if report_connect and self._call("local_connect", CONNECT_OK, dev_id, ""):
                    log.info("printer agent: device %s connected (bridge reachable)", dev_id)
                for sequence_id in versions:
                    self._call("local_message", dev_id, json.dumps(build_version_info(snapshot, sequence_id)))
                id_map = ID_MAPS.get(settings["bambu_filament_ids"])
                message = build_print_status(snapshot, settings["include_external_spool"], id_map, self._next_sequence())
                signature = status_signature(message)
                changed = signature != self._last_signature
                if push_requested or changed or now - self._last_push >= KEEPALIVE_SECONDS:
                    if self._call("local_message", dev_id, json.dumps(message)):
                        self._last_push = now
                        self._last_signature = signature
                        if changed:
                            log.info("printer agent: status to %s: %s", dev_id, describe_status(message))

    @orca.plugin
    class BonzaiFilamentSyncPackage(orca.base):
        def register_capabilities(self):
            # Threads are asked for at load. The bridge's address is a setting, so network access is asked
            # for at the first request (or granted by hand in Plugins > Permissions).
            orca.request_permissions(threading=True)
            orca.register_capability(FilamentSync)
            if getattr(orca, "printer_agent", None) is not None:
                # Selectable as Printer Agent "Bonzai Bridge" in the printer preset (spike E2).
                orca.register_capability(BridgeAgent)
