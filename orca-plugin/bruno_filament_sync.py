# /// script
# requires-python = ">=3.11"
#
# [tool.orcaslicer.plugin]
# name = "bruno filament sync"
# version = "0.3.0"
# description = "The filament list of the bruno bridge's printer preset follows the AMS: OrcaSlicer's own AMS sync through a printer agent, then your own filament presets per slot."
# author = "bruno"
# ///
# SPDX-License-Identifier: MIT
"""bruno filament sync: the filament list of the bruno bridge's printer preset follows the AMS.

OrcaSlicer shows no AMS for a printer preset that sends through a third-party print host. This plug-in reads the
AMS from the bruno bridge (``GET <print host>/api/printer``) and offers it to OrcaSlicer in two ways:

- ``BridgeAgent`` (capability "printer connection", ``orca.printer_agent.PrinterAgentBase``), chosen as the
  printer agent "bruno bridge" of the bridge's printer preset: it feeds OrcaSlicer's own device model with
  status messages in the printer's shape, so OrcaSlicer's AMS sync button appears and sets the number of filament
  slots and their colours on click.
- ``FilamentSync`` (capability "script"): after OrcaSlicer's sync it moves the slots that still hold
  OrcaSlicer's own pick to the filament preset the bridge names for the spool (``slicer_preset``), or else to
  the user's own preset with the spool's filament ID; the colours stay. Its *Run* opens a small window with the
  plan per slot and a *Sync now* button.

The address of the bridge and its key are the print host and the API key of the printer preset, the same ones
OrcaSlicer's upload uses: the agent gets them from OrcaSlicer when it connects, and the script reads them from the
active printer preset. The plug-in's config can override both, but needs nothing.

Everything that does not need the ``orca`` module (the snapshot, the address, the preset choice, the plans, the
printer-shaped messages, the HTTP request) is plain functions, tested without OrcaSlicer by
test_bruno_filament_sync.py. Threads (OrcaSlicer 2.5.4):

- OrcaSlicer calls the agent and fires lifecycle events on its UI thread: those only read presets, record and
  wake a thread, never wait for the network.
- The bridge is fetched by the agent's own thread; the script's own thread runs the upgrade after OrcaSlicer's
  sync, and *Run* runs on OrcaSlicer's Script worker. ``begin_update()`` blocks only those threads.

Licence: MIT, like the repository. Written against OrcaSlicer's documented plug-in API; no OrcaSlicer code is
copied. The background-thread shape follows the MIT example plug-in orca-creality-cfs-sync.
"""

import http.client
import json
import logging
import os
import queue
import sys
import threading
import time
import urllib.error
import urllib.request

try:  # OrcaSlicer provides the module; the tests and a plain import run without it.
    import orca
except ImportError:
    orca = None

PLUGIN_VERSION = "0.3.0"
SNAPSHOT_VERSION = 1  # the bridge's PRINTER_SNAPSHOT_VERSION this plug-in reads (src/shared/printer.ts)

AGENT_ID = "bruno-bridge"  # stored in the printer preset's printer_agent; never change it lightly
AGENT_NAME = "bruno bridge"  # the label in the preset's Printer Agent dropdown
AGENT_DEVICE_NAME = "bruno bridge"
SCRIPT_NAME = "bruno filament sync"
AGENT_CAPABILITY_NAME = "bruno bridge printer agent"

DEFAULTS = {
    # Empty: the print host of the printer preset. Set only to talk to another address than the upload.
    "bridge_url": "",
    # Empty: the API key of the printer preset (the bridge's slicer key). Set only to use another key.
    "key": "",
    # Run on a printer preset that does not use the printer agent: acts only if its name contains this.
    "printer_preset_match": "Bridge",
    # Seconds between two requests to the bridge while the printer agent is connected (2 to 60).
    "poll_seconds": 5,
    # The spool on the holder at the back becomes the last filament.
    "include_external_spool": True,
    # After OrcaSlicer's AMS sync, move the slots to your own presets by itself (otherwise only through Run).
    "upgrade_after_sync": True,
    # OrcaSlicer's model id of the printer, announced only when the preset has no print host.
    "model_id": "N7",
    # Path of OrcaSlicer's resources/printers/bambu_filament_ids.json; empty: found next to the bundled Python.
    "bambu_filament_ids": "",
}

MIN_POLL_SECONDS = 2
MAX_POLL_SECONDS = 60
FETCH_TIMEOUT_SECONDS = 3
MAX_RESPONSE_BYTES = 1_000_000
# What OrcaSlicer passes as the printer agent's password when the print host has no API key.
DEFAULT_ACCESS_CODE = "88888888"
USER_AGENT = "bruno-filament-sync/" + PLUGIN_VERSION

# ---------------------------------------------------------------------------------------------------------
# Logging: OrcaSlicer tees sys.stderr to its log folder (python_<date>_<pid>.log). Never log the key.


class _StderrHandler(logging.Handler):
    """Writes to whatever sys.stderr is at the moment of the record (OrcaSlicer replaces it)."""

    def emit(self, record):
        try:
            sys.stderr.write(self.format(record) + "\n")
            sys.stderr.flush()
        except Exception:  # never let logging break the plug-in
            pass


log = logging.getLogger("bruno_filament_sync")
if not log.handlers:
    _handler = _StderrHandler()
    _handler.setFormatter(logging.Formatter("%(asctime)s [bruno-filament-sync] %(levelname)s %(message)s"))
    log.addHandler(_handler)
    log.setLevel(logging.INFO)
    log.propagate = False

# ---------------------------------------------------------------------------------------------------------
# Texts the user sees, in English and German (OrcaSlicer's language from app_info). Log lines stay English.

TEXTS = {
    "en": {
        "synced": "Filament list set from the AMS: {n} slot(s).",
        "upgraded": "After the AMS sync: {n} slot(s) set to your own filament preset.",
        "nothing_to_upgrade": "Nothing to change: every slot already has the best preset.",
        "press_sync": "The project's filament list does not match the AMS yet: press OrcaSlicer's AMS sync "
        "button first.",
        "auto_blocked": "bruno: your own filament presets could not be set by themselves. Open Plugins > "
        "bruno filament sync and press Run.",
        "not_bridge_preset": "The active printer preset does not use the bruno bridge.",
        "unmapped": "AMS {pos}: no matching filament preset ({what}).",
        "add_slots": "The project has {have} filament slot(s), the AMS {want} spool(s): "
        "add {missing} with + and sync again.",
        "failed": "Filament sync: {error}",
        "problem_no_address": "bruno: the printer preset has no print host. Enter the bridge's address in the "
        "print host settings.",
        "problem_bad_address": "bruno: the print host {url} is not an address the plug-in can use.",
        "problem_permission": "bruno: OrcaSlicer blocked the network access to {origin}. Allow it under "
        "Plugins > bruno filament sync > Permissions.",
        "problem_refused": "bruno: the bridge refused the API key (HTTP {code}). Enter the bridge's slicer key "
        "as the API key of the print host.",
        "problem_http": "bruno: the bridge answered HTTP {code}; the AMS list is not updated.",
        "problem_unreachable": "bruno: cannot reach the bridge at {url}; the AMS list is not updated.",
        "problem_invalid": "bruno: the bridge's answer could not be read; the AMS list is not updated.",
        "problem_version": "bruno: the bridge sends a newer printer snapshot (version {version}). Update the "
        "plug-in; this one reads version {known}.",
        "back": "bruno: the bridge answers again.",
        "title": "bruno filament sync",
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
        "nothing_to_upgrade": "Nichts zu ändern: jeder Slot hat schon das beste Profil.",
        "press_sync": "Die Filamentliste des Projekts passt noch nicht zum AMS: drück zuerst OrcaSlicers "
        "AMS-Abgleich-Knopf.",
        "auto_blocked": "bruno: deine eigenen Filament-Profile ließen sich nicht von selbst setzen. Öffne "
        "Plugins > bruno filament sync und drück Run.",
        "not_bridge_preset": "Das aktive Druckerprofil nutzt die bruno-Bridge nicht.",
        "unmapped": "AMS {pos}: kein passendes Filament-Profil ({what}).",
        "add_slots": "Das Projekt hat {have} Filament-Slot(s), das AMS {want} Spule(n): "
        "{missing} mit + hinzufügen und erneut abgleichen.",
        "failed": "Filament-Abgleich: {error}",
        "problem_no_address": "bruno: das Druckerprofil hat keinen Druck-Host. Trag die Adresse der Bridge in "
        "den Druck-Host-Einstellungen ein.",
        "problem_bad_address": "bruno: der Druck-Host {url} ist keine Adresse, die das Plug-in nutzen kann.",
        "problem_permission": "bruno: OrcaSlicer hat den Netzwerkzugriff auf {origin} blockiert. Erlaube ihn "
        "unter Plugins > bruno filament sync > Permissions.",
        "problem_refused": "bruno: die Bridge hat den API-Schlüssel abgelehnt (HTTP {code}). Trag den "
        "Slicer-Schlüssel der Bridge als API-Schlüssel des Druck-Hosts ein.",
        "problem_http": "bruno: die Bridge hat mit HTTP {code} geantwortet; die AMS-Liste bleibt, wie sie ist.",
        "problem_unreachable": "bruno: die Bridge unter {url} ist nicht erreichbar; die AMS-Liste bleibt, wie "
        "sie ist.",
        "problem_invalid": "bruno: die Antwort der Bridge ist nicht lesbar; die AMS-Liste bleibt, wie sie ist.",
        "problem_version": "bruno: die Bridge schickt einen neueren Drucker-Snapshot (Version {version}). "
        "Aktualisiere das Plug-in; dieses liest Version {known}.",
        "back": "bruno: die Bridge antwortet wieder.",
        "title": "bruno Filament-Abgleich",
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
    return base_url_from_print_host(value)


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
                settings[key] = min(MAX_POLL_SECONDS, max(MIN_POLL_SECONDS, float(value)))
            except (TypeError, ValueError):
                settings[key] = float(default)
        else:
            settings[key] = value.strip() if isinstance(value, str) else default
    settings["bridge_url"] = normalize_base_url(settings["bridge_url"])
    return settings


def printer_matches(printer_name, pattern):
    """True when the printer preset's name contains the pattern (case-insensitive); an empty pattern matches all."""
    if not printer_name:
        return False
    pattern = (pattern or "").strip()
    return pattern.lower() in printer_name.lower() if pattern else True


# ---------------------------------------------------------------------------------------------------------
# Where the bridge is: the print host and the API key of the printer preset


def _has_port(hostport):
    if hostport.startswith("["):  # IPv6 literal
        return "]:" in hostport
    return ":" in hostport


def base_url_from_print_host(print_host, port="", use_ssl=None):
    """The bridge's base URL from a print host as OrcaSlicer keeps it: 'https://bridge.example' stays,
    'bridge:8787' becomes 'http://bridge:8787' ('https://' with use_ssl), a separate port is added when the
    address has none, a trailing slash goes. '' when there is no host."""
    value = (print_host or "").strip()
    if not value:
        return ""
    scheme = None
    for prefix in ("http://", "https://"):
        if value.lower().startswith(prefix):
            scheme, value = prefix[:-3], value[len(prefix):]
            break
    if scheme is None:
        scheme = "https" if use_ssl else "http"
    hostport, _, path = value.partition("/")
    hostport = hostport.strip()
    if not hostport:
        return ""
    port = str(port or "").strip()
    if port and port != "0" and not _has_port(hostport):
        hostport += ":" + port
    path = path.strip().strip("/")
    return scheme + "://" + hostport + ("/" + path if path else "")


def origin_of(url):
    """'https://bridge.example:8443/x' -> 'https://bridge.example': what OrcaSlicer's network permission names."""
    scheme, _, rest = (url or "").partition("://")
    hostport = rest.split("/", 1)[0]
    if hostport.startswith("["):
        host = hostport.split("]", 1)[0] + "]"
    else:
        host = hostport.split(":", 1)[0]
    return "%s://%s" % (scheme, host) if scheme and host else url or ""


def key_from_access_code(value):
    """The printer agent's password -> the bridge's key; '' for none (OrcaSlicer passes 88888888 for none)."""
    value = (value or "").strip() if isinstance(value, str) else ""
    return "" if value == DEFAULT_ACCESS_CODE else value


def connection_from_params(params):
    """What OrcaSlicer hands connect_printer (PrinterConnectionParams: dev_id, host, port, password, use_ssl)
    -> {'url', 'key', 'dev_id'}. A field this OrcaSlicer does not pass is simply empty."""
    dev_id = str(getattr(params, "dev_id", "") or "").strip()
    host = str(getattr(params, "host", "") or "").strip()
    port = getattr(params, "port", "")
    use_ssl = bool(getattr(params, "use_ssl", False))
    url = base_url_from_print_host(host, port, use_ssl) if host else base_url_from_print_host(dev_id, "", use_ssl)
    return {"url": url, "key": key_from_access_code(getattr(params, "password", "")), "dev_id": dev_id}


def connection_from_preset(print_host, port, api_key):
    """The printer preset's print_host, printhost_port and printhost_apikey -> {'url', 'key'}."""
    return {"url": base_url_from_print_host(print_host, port), "key": key_from_access_code(api_key)}


def resolve_connection(settings, agent=None, preset=None):
    """The address and key to use, each from the first place that has one: the plug-in's config (an override),
    the printer agent's connection, the active printer preset. Returns {'url', 'key', 'source'}; 'source' says
    where both came from and never contains the key."""
    url, url_from = settings.get("bridge_url") or "", "the plug-in config"
    key, key_from = settings.get("key") or "", "the plug-in config"
    for conn, name in ((agent, "the printer agent's connection"), (preset, "the printer preset")):
        if not conn:
            continue
        if not url and conn.get("url"):
            url, url_from = conn["url"], name
        if not key and conn.get("key"):
            key, key_from = conn["key"], name
    source = "address from %s, %s" % (url_from if url else "nowhere", "key from " + key_from if key else "no key")
    return {"url": url, "key": key, "source": source}


# ---------------------------------------------------------------------------------------------------------
# The bridge's snapshot (GET /api/printer; contract in src/shared/printer.ts of the bridge)


class BridgeError(Exception):
    """A problem with the bridge. ``kind`` picks the text the user sees (TEXTS 'problem_<kind>'), ``values``
    fill it; the message itself is for the log."""

    def __init__(self, kind, message, **values):
        super().__init__(message)
        self.kind = kind
        self.values = values

    def user_text(self, lang):
        try:
            return text(lang, "problem_" + self.kind, **self.values)
        except (KeyError, IndexError):
            return text(lang, "failed", error=str(self))


def _build_opener():
    # No proxy: the bridge is in the local network or the tailnet, and Windows' system proxy must not get in
    # between. A function of its own so that the tests can stand in for the network.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _refused_by_orcaslicer(error):
    """True when OrcaSlicer's permission check stopped the request: a PermissionError, raised directly or
    wrapped by urllib, or a RuntimeError of the audit hook that says so."""
    for candidate in (error, getattr(error, "reason", None)):
        if isinstance(candidate, PermissionError):
            return True
        if isinstance(candidate, RuntimeError) and any(
            word in str(candidate).lower() for word in ("permission", "denied", "not allowed", "blocked")
        ):
            return True
    return False


def check_snapshot(snapshot):
    """The parsed answer, if it is a printer snapshot this plug-in can read; raises BridgeError otherwise."""
    if not isinstance(snapshot, dict):
        raise BridgeError("invalid", "the answer is not a printer snapshot (not a JSON object)")
    version = snapshot.get("schema_version")
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        raise BridgeError("invalid", "the answer is not a printer snapshot (schema_version %r)" % (version,))
    if version > SNAPSHOT_VERSION:
        raise BridgeError(
            "version",
            "the bridge sends snapshot version %d, this plug-in reads version %d: update the plug-in"
            % (version, SNAPSHOT_VERSION),
            version=version,
            known=SNAPSHOT_VERSION,
        )
    if not isinstance(snapshot.get("ams"), list):
        raise BridgeError("invalid", "the snapshot has no 'ams' list")
    return snapshot


def fetch_snapshot(base_url, key, timeout=FETCH_TIMEOUT_SECONDS):
    """GET <base_url>/api/printer with the key as X-API-Key (as OrcaSlicer's upload sends it); returns the
    checked snapshot. Raises BridgeError."""
    if not base_url:
        raise BridgeError("no_address", "no address of the bridge: the printer preset has no print host")
    url = base_url + "/api/printer"
    headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
    if key:
        headers["X-API-Key"] = key
    try:
        request = urllib.request.Request(url, headers=headers, method="GET")
        with _build_opener().open(request, timeout=timeout) as response:
            body = response.read(MAX_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as error:
        try:
            error.close()  # it holds the connection
        except Exception:
            pass
        if error.code in (401, 403):
            raise BridgeError("refused", "the bridge refused the key (HTTP %d)" % error.code, code=error.code) from error
        raise BridgeError("http", "the bridge answered HTTP %d for /api/printer" % error.code, code=error.code) from error
    except ValueError as error:  # urllib: no host, unknown scheme
        raise BridgeError("bad_address", "%s is not a usable address (%s)" % (base_url, error), url=base_url) from error
    except (urllib.error.URLError, OSError, http.client.HTTPException, RuntimeError) as error:
        if _refused_by_orcaslicer(error):  # OrcaSlicer's audit hook refused the request
            origin = origin_of(base_url)
            raise BridgeError(
                "permission",
                "OrcaSlicer denied the network access to %s (%s); allow it in the plug-in's Permissions"
                % (origin, getattr(error, "reason", None) or error),
                origin=origin,
            ) from error
        reason = getattr(error, "reason", None) or error
        raise BridgeError("unreachable", "cannot reach the bridge at %s: %s" % (base_url, reason), url=base_url) from error
    if len(body) > MAX_RESPONSE_BYTES:
        raise BridgeError("invalid", "the answer of the bridge is too large")
    try:
        document = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as error:
        raise BridgeError("invalid", "the bridge did not answer with JSON") from error
    return check_snapshot(document)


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
        # Bambu's filament ID of the slot (tray_info_idx); in the snapshot since step 1.7 of the bridge.
        "filament_id": _str_or_none(raw.get("filament_id")),
        # The OrcaSlicer filament preset the bridge names for the spool (to-do bridge-orca-preset-per-slot).
        "slicer_preset": _str_or_none(raw.get("slicer_preset")),
        "color": _rgb(raw.get("color_hex")),
    }


def unit_letter(unit_id):
    """AMS 0 -> 'A', 1 -> 'B', ... as the printer's screen names them; other ids stay numbers."""
    return chr(ord("A") + unit_id) if isinstance(unit_id, int) and 0 <= unit_id < 26 else "#%s" % unit_id


def _unit_sort_key(unit):
    unit_id = unit.get("id")
    return unit_id if isinstance(unit_id, int) and not isinstance(unit_id, bool) else 1_000_000


def _slot_sort_key(tray):
    slot = tray.get("slot")
    return slot if isinstance(slot, int) and not isinstance(slot, bool) else 1_000_000


def _below(value, limit):
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value < limit


def ams_units(snapshot):
    """[(unit, [trays])] of the AMS positions OrcaSlicer is shown, in order: units 0-3 by id (an AMS HT reports
    128 and up, which the printer-shaped status of this plug-in does not carry), slots 0-3 by number."""
    result = []
    for unit in sorted((u for u in snapshot["ams"] if isinstance(u, dict)), key=_unit_sort_key):
        if not _below(unit.get("id"), 4):
            continue
        trays = unit.get("trays") if isinstance(unit.get("trays"), list) else []
        trays = [t for t in sorted((t for t in trays if isinstance(t, dict)), key=_slot_sort_key) if _below(t.get("slot"), 4)]
        result.append((unit, trays))
    return result


def spools_from_snapshot(snapshot, include_external=True):
    """The occupied filament positions in slot order: AMS units by id, slots by number, then the external spool;
    the same positions the printer agent shows OrcaSlicer (ams_units).

    A position counts as occupied when ``present`` is true: an empty slot is skipped (as OrcaSlicer's own sync
    does), and two identical spools are two entries. Raises BridgeError for a snapshot it cannot read.
    """
    check_snapshot(snapshot)
    spools = []
    for unit, trays in ams_units(snapshot):
        for tray in trays:
            if tray.get("present") is True:
                position = "%s%d" % (unit_letter(unit["id"]), tray["slot"] + 1)
                spools.append(_spool(position, unit["id"], tray["slot"], tray))
    external = snapshot.get("external_spool")
    if include_external and isinstance(external, dict) and external.get("present") is True:
        spools.append(_spool("Ext", None, None, external))
    return spools


def describe_spool(spool):
    parts = [spool.get("material") or "material unknown"]
    if spool.get("filament_id"):
        parts.append(spool["filament_id"])
    if spool.get("color"):
        parts.append(spool["color"])
    return ", ".join(parts)


# ---------------------------------------------------------------------------------------------------------
# OrcaSlicer's presets as plain data (the "view", taken on the UI thread) and the choice of a preset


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


def config_scalar(value):
    """One serialized string value -> the string: quotes and C escapes removed if it is quoted, never split
    at ';' (an address or a key is one value). None -> ''."""
    if value is None:
        return ""
    value = str(value).strip()
    if len(value) >= 2 and value.startswith('"') and value.endswith('"'):
        items = parse_config_strings(value)
        return items[0] if len(items) == 1 else value[1:-1]
    return value


def make_preset(
    name,
    filament_id=None,
    filament_type=None,
    user=False,
    compatible=True,
    visible=True,
    system=False,
    alias=None,
    inherits=None,
):
    """One filament preset as the choice sees it."""
    return {
        "name": name,
        "filament_id": (filament_id or "").strip() or None,
        "filament_type": (filament_type or "").strip() or None,
        "user": bool(user),
        "compatible": bool(compatible),
        "visible": bool(visible),
        "system": bool(system),
        "alias": (alias or "").strip() or None,
        "inherits": (inherits or "").strip() or None,
    }


def resolve_inherited(catalog, depth=5):
    """Fills a preset's missing filament id and type from the presets it inherits from (a user preset keeps
    only its differences to its parent). Changes and returns the catalog."""
    by_name = {p["name"]: p for p in catalog}
    for preset in catalog:
        parent_name, seen = preset.get("inherits"), 0
        while parent_name and seen < depth and (preset["filament_id"] is None or preset["filament_type"] is None):
            parent = by_name.get(parent_name)
            if parent is None:
                break
            preset["filament_id"] = preset["filament_id"] or parent["filament_id"]
            preset["filament_type"] = preset["filament_type"] or parent["filament_type"]
            parent_name, seen = parent.get("inherits"), seen + 1
    return catalog


def _offered(preset):
    """What a slot's dropdown can offer: compatible with the printer and visible."""
    return preset["compatible"] and preset["visible"]


def _norm(value):
    return (value or "").strip().upper()


def base_name(name):
    """A preset's name without OrcaSlicer's printer suffix: 'Generic PCTG @BBL P2S' -> 'Generic PCTG'."""
    return (name or "").split(" @", 1)[0].strip()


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


def find_named_preset(wanted, presets, current=None):
    """The preset the bridge names: by its exact name, else by its alias, else by its name without the printer
    suffix (' @BBL P2S'), case-insensitive. Among several, the slot's current one, then the user's own."""
    if not wanted:
        return None
    for match in (
        lambda p: p["name"] == wanted,
        lambda p: p.get("alias") == wanted,
        lambda p: base_name(p["name"]).lower() == wanted.strip().lower()
        or (p.get("alias") or "").lower() == wanted.strip().lower(),
    ):
        hits = sorted((p for p in presets if match(p)), key=lambda p: _rank(p, current))
        if hits:
            return hits[0]
    return None


def choose_preset(spool, catalog, current=None, id_map=None):
    """Picks the filament preset for one spool.

    Returns (preset name or None, rule, reason). Rules, in order:
      1. 'slicer_preset': the preset the bridge names for the spool, if the slot's dropdown offers it
         (find_named_preset);
      2. 'filament_id': presets with the spool's filament id (Bambu's tray_info_idx, or OrcaSlicer's id for
         it from id_map), the user's own first;
      3. 'material': a 'Generic <TYPE>' preset for the spool's material.
    A slot's dropdown offers only presets that are compatible with the active printer and visible.
    """
    offered = [p for p in catalog if _offered(p)]
    notes = []

    wanted = spool.get("slicer_preset")
    if wanted:
        hit = find_named_preset(wanted, offered, current)
        if hit:
            return hit["name"], "slicer_preset", "named by the bridge"
        hidden = find_named_preset(wanted, catalog, current)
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
    """What a full sync through Run does without the printer agent: one preset per project slot, in AMS order.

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
# After OrcaSlicer's own AMS sync: which slots the script moves to the user's presets, and when


def is_native_pick(spool, preset, id_map=None):
    """True when a slot's preset is what OrcaSlicer's own sync picks for the spool: a preset (not the user's)
    with the spool's filament id, or a 'Generic <material>' preset. OrcaSlicer's sync matches only root presets
    by filament id and falls back to 'Generic <type>', so it never picks a derived user preset."""
    if preset is None or preset["user"]:
        return False
    if _norm(preset["filament_id"]) in spool_filament_ids(spool, id_map):
        return True
    return any(_is_generic_for(preset, base) for base in _material_bases(spool.get("material")))


def plan_upgrade(spools, catalog, assigned, colours=None, id_map=None):
    """What the script changes after OrcaSlicer's own AMS sync set count, order and colours.

    Acts only when the project's slots line up with the spools (same count, same colours where known), and
    only on a slot that still holds OrcaSlicer's own pick (is_native_pick), moving it to the preset the bridge
    names (rule 'slicer_preset') or to the user's own preset with the spool's filament id. Every other slot,
    and a slot the user changed by hand, is left. Returns plan_sync's shape plus 'aligned', 'ready' (aligned
    and every slot OrcaSlicer's own pick: the list is what OrcaSlicer's sync has just set) and 'reason';
    rows: action 'select' or 'leave'.
    """
    result = {"rows": [], "missing": 0, "untouched": [], "aligned": False, "ready": False, "reason": ""}
    if len(assigned) != len(spools) or not spools:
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
    all_native = True
    for index, spool in enumerate(spools):
        current = assigned[index]
        row = {"slot_number": index + 1, "spool": spool, "current": current, "wanted": None, "rule": None}
        wanted, rule, reason = choose_preset(spool, catalog, None, id_map)
        if not is_native_pick(spool, by_name.get(current), id_map):
            all_native = False
            row.update(action="leave", reason="not OrcaSlicer's own pick: left as chosen")
        elif wanted is None or wanted == current:
            row.update(action="leave", reason=reason if wanted is None else "already the best preset")
        elif rule == "slicer_preset" or by_name.get(wanted, {}).get("user"):
            row.update(action="select", wanted=wanted, rule=rule, reason=reason)
        else:
            row.update(action="leave", reason="OrcaSlicer's pick stands (no user preset or slicer_preset)")
        result["rows"].append(row)
    result["ready"] = all_native
    return result


def upgrade_targets(plan):
    """The (slot, preset) pairs a plan selects, as a comparable tuple."""
    return tuple((row["slot_number"], row["wanted"]) for row in plan.get("rows", []) if row["action"] == "select")


class UpgradeTrigger:
    """When the automatic upgrade runs: when the project's list has just become OrcaSlicer's own sync result
    (the plan is 'ready': lined up with the spools, every slot OrcaSlicer's pick), or what it would select
    changed while it stays so. A slot the user changes by hand afterwards leaves that state, so it stays; a new
    click on OrcaSlicer's sync button enters it again."""

    def __init__(self):
        self._ready = False
        self._targets = None

    def should_fire(self, ready, targets):
        fire = bool(ready and targets and (not self._ready or targets != self._targets))
        self._ready, self._targets = bool(ready), (targets if ready else None)
        return fire


# ---------------------------------------------------------------------------------------------------------
# The printer agent's messages: the snapshot in the printer-shaped JSON OrcaSlicer's device model reads
# (OrcaSlicer 2.5.4: print.ams, print.vir_slot, the answer to info/get_version).

VIRTUAL_TRAY_ID = "255"
EMPTY_TAG_UID = "0000000000000000"
CONNECT_OK = 0  # on_local_connect status: 0 ok, 1 failed, 2 lost
NETWORK_CMD_NOT_SUPPORTED = -7010
KEEPALIVE_SECONDS = 10  # OrcaSlicer counts a device as disconnected after 30 s without a message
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
    """'http://host:port/path' -> 'host:port', as OrcaSlicer derives a device id from a print host."""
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
            # OrcaSlicer reads tray_info_idx only together with tray_type, and its sync skips a position
            # whose filament id is empty.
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
    check_snapshot(snapshot)
    units, ams_bits, tray_bits = [], 0, 0
    for unit, unit_trays in ams_units(snapshot):  # the bit fields cover AMS 0-3, slots 0-3
        unit_id = unit["id"]
        ams_bits |= 1 << unit_id
        trays = []
        for tray in unit_trays:
            if tray.get("present") is True:
                tray_bits |= 1 << (unit_id * 4 + tray["slot"])
            trays.append(bambu_tray(tray["slot"], tray, id_map))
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
    """The answer to 'get_version': one 'ota' module, enough for OrcaSlicer to count the device as ready."""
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
    """A discovery record with every key OrcaSlicer's device list reads."""
    return json.dumps(
        {
            "dev_name": AGENT_DEVICE_NAME,
            "dev_id": dev_id,
            "dev_ip": dev_id,  # host:port; OrcaSlicer takes host and port from it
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


def _describe_tray(tray):
    if "tray_type" not in tray:
        return "empty"
    return "%s/%s/%s" % (tray.get("tray_type"), tray.get("tray_info_idx"), tray.get("tray_color"))


def describe_status(message):
    """One log line per AMS position of a status message."""
    status = message.get("print", {})
    parts = []
    for unit in status.get("ams", {}).get("ams", []):
        for tray in unit.get("tray", []):
            parts.append("%s%d %s" % (unit_letter(int(unit["id"])), int(tray["id"]) + 1, _describe_tray(tray)))
    for tray in status.get("vir_slot", []):
        parts.append("Ext %s" % _describe_tray(tray))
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


# ---------------------------------------------------------------------------------------------------------
# What the two capabilities share


class ProblemReporter:
    """Each new problem with the bridge is reported once (log and notification), and once that it is over."""

    def __init__(self):
        self._lock = threading.Lock()
        self._current = None

    def report(self, error):
        """True when the problem is new: the caller logs and shows it. A BridgeError counts as the same problem
        while its kind and values stay (the reason of an unreachable bridge may vary from try to try)."""
        values = getattr(error, "values", None)
        if isinstance(values, dict):
            key = (getattr(error, "kind", "other"), tuple(sorted((k, str(v)) for k, v in values.items())))
        else:
            key = (getattr(error, "kind", "other"), str(error))
        with self._lock:
            if key == self._current:
                return False
            self._current = key
        return True

    def clear(self):
        """True when a problem had been reported: the caller says that the bridge answers again."""
        with self._lock:
            had, self._current = self._current is not None, None
        return had


class SharedState:
    """What the two capabilities share: whether the agent is live and where it connects, the address the
    printer preset names, the bridge's latest snapshot, and the problems reported."""

    def __init__(self):
        self._lock = threading.Lock()
        self.script = None  # the FilamentSync instance; its config is the plug-in's config
        self.problems = ProblemReporter()
        self._agent_device = None
        self._agent_connection = None
        self._preset_connection = None
        self._snapshot = None
        self._snapshot_at = 0.0
        self._source = None

    def set_agent_device(self, dev_id, connection=None):
        with self._lock:
            self._agent_device = dev_id
            self._agent_connection = connection if dev_id is not None else None

    def agent_live(self):
        with self._lock:
            return self._agent_device is not None

    def agent_connection(self):
        with self._lock:
            return self._agent_connection

    def set_preset_connection(self, connection):
        with self._lock:
            self._preset_connection = connection

    def preset_connection(self):
        with self._lock:
            return self._preset_connection

    def connection(self, settings):
        """resolve_connection over what is known now; logs once whenever the address or its source changes."""
        conn = resolve_connection(settings, self.agent_connection(), self.preset_connection())
        with self._lock:
            changed = (conn["url"], conn["source"]) != self._source
            self._source = (conn["url"], conn["source"])
        if changed and conn["url"]:
            log.info("bridge at %s (%s)", conn["url"], conn["source"])
        return conn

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

    def _lang():
        script = SHARED.script
        return script._lang if script is not None else "en"

    def notify(warning, message):
        """A notification in OrcaSlicer's 3D view; never raises."""
        try:
            levels = orca.host.ui.NotificationLevel
            level = levels.WarningNotificationLevel if warning else levels.RegularNotificationLevel
            orca.host.ui.push_notification(level, message)
        except Exception as error:  # a host call failing must not end the plug-in
            log.warning("notification failed: %s", error)

    def report_problem(error):
        """A problem with the bridge: logged and shown once, until the bridge answers again."""
        if SHARED.problems.report(error):
            log.warning("%s", error)
            notify(True, error.user_text(_lang()))

    def report_answer():
        """The bridge answered: say so once if a problem had been shown."""
        if SHARED.problems.clear():
            log.info("the bridge answers again")
            notify(False, text(_lang(), "back"))

    def read_orca_view():
        """The presets as plain data. Call on the UI thread only (the live preset objects belong to it).
        The view holds the printer preset's API key: never log it whole."""
        bundle = orca.host.preset_bundle()
        printer_preset = bundle.current_printer_preset()

        def printer_value(key):
            try:
                value = config_scalar(printer_preset.config_value(key))
            except Exception:
                value = ""
            if not value:
                try:  # the flattened config of the whole bundle, should the preset not set it itself
                    value = config_scalar(bundle.full_config_value(key))
                except Exception:
                    value = ""
            return value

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
                    alias=getattr(preset, "alias", None),
                    inherits=first_config_string(preset.config_value("inherits")),
                )
            )
        resolve_inherited(catalog)
        # The slots' colours live in the project config (filament_colour), part of the full config.
        try:
            colours = parse_config_strings(bundle.full_config_value("filament_colour"))
        except Exception:  # not offered: the upgrade then checks no colours
            colours = None
        return {
            "printer": printer_preset.name,
            "printer_agent": printer_value("printer_agent"),
            "connection": connection_from_preset(
                printer_value("print_host"), printer_value("printhost_port"), printer_value("printhost_apikey")
            ),
            "assigned": assigned,
            "catalog": catalog,
            "colours": colours,
            "taken_at": time.time(),
        }

    def uses_bridge(view, settings):
        """The active printer preset is the bridge's: it uses the printer agent, or its name matches."""
        return view.get("printer_agent") == AGENT_ID or printer_matches(view["printer"], settings["printer_preset_match"])

    class FilamentSync(orca.script.ScriptPluginCapabilityBase):
        """Script capability: the upgrade after OrcaSlicer's AMS sync (own thread), and Run (a status window)."""

        def __init__(self):
            super().__init__()
            SHARED.script = self  # the printer agent reads the plug-in's settings from here
            self._lock = threading.Lock()  # guards the fields below; never held across a host call
            self._view = None  # plain-data presets, taken on the UI thread
            self._ui_thread = None
            self._lang = "en"
            self._force_reason = None
            self._trigger = UpgradeTrigger()
            self._applying = False
            self._apply_lock = threading.Lock()  # the thread and Run never select presets at the same time
            self._auto_blocked = False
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
            return SCRIPT_NAME

        def get_default_config(self):
            return dict(DEFAULTS)

        def _settings(self):
            return effective_settings(_call_quietly("get_config", self.get_config) or "{}")

        # -- lifecycle --------------------------------------------------------------------------------

        def on_load(self):
            log.info("loaded, version %s, Python %s", PLUGIN_VERSION, sys.version.split()[0])
            self._start_thread()

        def on_unload(self):
            self._stop.set()
            self._wake.set()
            self._enqueue({"cmd": "close"})

        def on_cancelled(self):
            self._enqueue({"cmd": "close"})

        def on_lifecycle_event(self, event, context):
            # Runs on the thread that fires the event; in 2.5.4 the UI thread for the events used here. Must
            # stay fast and never wait: it reads the presets and wakes the thread.
            if not self._on_ui_thread():
                return
            events = orca.LifecycleEvent
            name = getattr(context, "name", "")
            kind = getattr(context, "msg", "")
            if event == events.PresetSelected:
                if self._applying:
                    return  # our own selection; the view is read again at the next event
                self._refresh_view("preset selected: %s %r" % (kind, name))
                if kind == "filament":
                    # OrcaSlicer's own AMS sync ends with selecting slot 1's preset in the filament tab.
                    self._request("filament preset selected")
                elif kind == "printer":
                    self._request("printer preset selected: %s" % name)
                    self._start_thread()
            elif event == events.NewProject:
                self._refresh_view("new project")
                self._request("new project")
            elif event == events.ProjectOpened:
                self._refresh_view("project opened")
                self._request("project opened")
            elif event == events.PresetSaved:
                self._refresh_view("preset saved")
                self._request("preset saved")
            elif self._view is None or self._view.get("stale"):
                self._refresh_view("event %s" % event)

        # -- Run: a small status window; the work runs on this Script worker -------------------------

        def execute(self):
            if self._window is not None and _call_quietly("window state", self._window.is_open):
                return orca.ExecutionResult.success("The window is already open.")
            commands = queue.Queue()
            self._commands = commands
            try:
                self._start_thread()
                self._window = orca.host.ui.create_window(
                    title=TEXTS[self._lang]["title"],
                    html=WINDOW_HTML,
                    width=780,
                    height=380,
                    on_message=self._on_window_message,
                    on_close=lambda: self._enqueue({"cmd": "close"}),
                )
                while not self._stop.is_set():
                    try:
                        command = commands.get(timeout=1.0)
                    except queue.Empty:
                        continue
                    if command.get("cmd") == "close":
                        break
                    lang = command.get("lang", "en")
                    try:
                        result = self.run_sync()
                        self._post(self._window_payload(result, lang))
                    except BridgeError as error:
                        log.warning("Run: %s", error)
                        self._post({"busy": False, "error": True, "message": error.user_text(lang)})
                    except Exception as error:
                        log.warning("Run: %s", error)
                        self._post({"busy": False, "error": True, "message": text(lang, "failed", error=error)})
                return orca.ExecutionResult.success("bruno filament sync closed.")
            except Exception as error:
                return orca.ExecutionResult.failure(orca.PluginResult.RecoverableError, "bruno filament sync: %s" % error)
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
            notes = [text(lang, result["note"])] if result.get("note") else []
            if result.get("message"):
                notes.append(result["message"])
            if result.get("missing"):
                notes.append(
                    text(lang, "add_slots", have=result["slots"], want=result["spools"], missing=result["missing"])
                )
            return {"busy": False, "error": False, "message": "\n".join(notes), "rows": rows}

        def run_sync(self):
            """Run's 'Sync now' (Script worker): with the printer agent live the upgrade, whatever changed;
            without it a full sync of the presets per slot for the bridge's printer preset. Raises BridgeError."""
            settings = self._settings()
            with self._lock:
                view = self._view
            if view is None:
                raise ValueError("OrcaSlicer's preset list is not read yet; select the printer preset once")
            if SHARED.agent_live():
                return self._upgrade(settings, view, "Run", force=True)
            if not uses_bridge(view, settings):
                return {"rows": [], "note": "not_bridge_preset"}
            spools = spools_from_snapshot(self._fetch(settings), settings["include_external_spool"])
            id_map = ID_MAPS.get(settings["bambu_filament_ids"])
            plan = plan_sync(spools, view["catalog"], view["assigned"], id_map)
            return self._apply(plan, spools, view, "Run without the printer agent", notify_user=False)

        # -- the thread: the upgrade after OrcaSlicer's own sync --------------------------------------

        def _start_thread(self):
            if self._thread is not None and self._thread.is_alive():
                return
            try:
                self._stop.clear()
                thread = threading.Thread(target=self._loop, name="bruno-filament-sync", daemon=True)
                thread.start()
                self._thread = thread
            except Exception as error:  # threading permission refused
                log.warning("cannot start the plug-in's thread (%s); allow threads in Plugins > Permissions", error)

        def _request(self, reason):
            with self._lock:
                self._force_reason = reason
            self._wake.set()

        def _loop(self):
            log.info("upgrade thread started")
            while not self._stop.is_set():
                settings = self._settings()
                self._poll_safely(settings)
                self._wake.wait(settings["poll_seconds"])
                self._wake.clear()
            log.info("upgrade thread stopped")

        def _poll_safely(self, settings):
            try:
                self._poll_once(settings)
            except BridgeError as error:
                report_problem(error)
            except Exception as error:  # keep going; report each new problem once
                self._problem("upgrade: %s" % error)

        def _poll_once(self, settings):
            with self._lock:
                view = self._view
                reason, self._force_reason = self._force_reason, None
            if view is None:
                if not self._waiting_logged:
                    log.info("waiting for OrcaSlicer's preset list: select the printer preset or press Run")
                    self._waiting_logged = True
                return
            if not SHARED.agent_live() or not settings["upgrade_after_sync"]:
                return  # without the printer agent nothing happens by itself: Run syncs on request
            if view.get("stale"):
                return  # our own selection is not read back yet; the next UI event reads the view again
            self._upgrade(settings, view, reason or "the view or the AMS changed", force=False)

        def _fetch(self, settings):
            conn = SHARED.connection(settings)
            snapshot = fetch_snapshot(conn["url"], conn["key"])
            SHARED.store_snapshot(snapshot)
            report_answer()
            return snapshot

        def _upgrade(self, settings, view, reason, force):
            """Printer agent live: OrcaSlicer's own sync sets count, order and colours on the user's click; this
            moves the slots that still hold OrcaSlicer's pick to the bridge's slicer_preset or the user's own
            preset (plan_upgrade). Automatically only when UpgradeTrigger says so; with force (Run) always."""
            snapshot = SHARED.recent_snapshot(2 * settings["poll_seconds"]) or self._fetch(settings)
            spools = spools_from_snapshot(snapshot, settings["include_external_spool"])
            id_map = ID_MAPS.get(settings["bambu_filament_ids"])
            plan = plan_upgrade(spools, view["catalog"], view["assigned"], view.get("colours"), id_map)
            targets = upgrade_targets(plan)
            if not force:
                if not self._trigger.should_fire(plan["ready"], targets):
                    if not plan["aligned"]:
                        self._problem("upgrade after OrcaSlicer's AMS sync waits: %s" % plan["reason"])
                    return plan
                if self._auto_blocked:
                    self._problem("upgrade by itself is off for this session: press Run to apply")
                    return plan
            self._last_problem = None
            if not plan["aligned"]:
                return dict(plan, note="press_sync")
            if not targets:
                log.info("after OrcaSlicer's AMS sync: nothing to upgrade (%s)", reason)
                return dict(plan, note="nothing_to_upgrade")
            return self._apply(plan, spools, view, reason, notify_user=not force, automatic=not force)

        def _problem(self, message):
            if message != self._last_problem:
                log.info(message)
                self._last_problem = message

        # -- selecting presets ------------------------------------------------------------------------

        def _apply(self, plan, spools, view, reason, notify_user, automatic=False):
            with self._apply_lock:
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
                    if self._view is not None:
                        # The slot assignment changed; the next UI-thread event reads it again.
                        self._view = dict(self._view, stale=True)
            for line in summary_lines(result):
                log.info("  %s", line)
            log.info("sync done in %.2f s", time.monotonic() - started)
            if automatic and result.get("refused_here"):
                # begin_update() refused this thread (its documented place is the Script worker): Run instead.
                self._auto_blocked = True
                log.warning("begin_update() refused the plug-in's own thread; the upgrade needs Run from now on")
                notify(True, text(self._lang, "auto_blocked"))
            elif notify_user:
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
                    result["refused_here"] = True  # e.g. not the Script worker; Run can do it
                    continue
                except Exception as error:  # never let an unexpected answer end the plug-in
                    row["result"] = "error"
                    row["reason"] = "%s: %s" % (type(error).__name__, error)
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
                elif colour and not self._colour_note_logged and "aligned" not in result:
                    log.info(
                        "this OrcaSlicer offers script plug-ins no way to set a slot's colour; colours stay as they "
                        "are (OrcaSlicer's own AMS sync sets them while the bruno bridge printer agent is selected)"
                    )
                    self._colour_note_logged = True

        def _notify(self, result):
            lang = self._lang
            if "aligned" in result:  # an upgrade after OrcaSlicer's own sync
                done = sum(1 for row in result["rows"] if str(row.get("result", "")).startswith("set"))
                notify(False, text(lang, "upgraded", n=done))
            else:
                done = sum(1 for row in result["rows"] if str(row.get("result", "")).startswith(("set", "kept")))
                notify(False, text(lang, "synced", n=done))
            for row in result["rows"]:
                if row.get("result") in ("unmapped", "error"):
                    notify(True, text(lang, "unmapped", pos=row["spool"]["position"], what=describe_spool(row["spool"])))
            if result.get("missing"):
                notify(True, text(lang, "add_slots", have=result["slots"], want=result["spools"], missing=result["missing"]))

        # -- reading OrcaSlicer's presets (UI thread only) -------------------------------------------

        def _on_ui_thread(self):
            ident = threading.get_ident()
            if self._ui_thread is not None:
                return ident == self._ui_thread
            # app_info() refuses to run off the UI thread in 2.5.4 (require_main_thread): a reliable probe.
            try:
                info = orca.host.app_info()
            except Exception:  # RuntimeError off the UI thread; anything else: not usable either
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
            SHARED.set_preset_connection(view["connection"])
            with self._lock:
                first = self._view is None
                self._view = view
            if first:
                log.info(
                    "preset list read (%s): printer %r (printer agent %r, print host %s, API key %s), "
                    "%d filament preset(s), slots %s",
                    why,
                    view["printer"],
                    view["printer_agent"] or "default",
                    view["connection"]["url"] or "not readable",
                    "set" if view["connection"]["key"] else "not readable or empty",
                    len(view["catalog"]),
                    view["assigned"],
                )
            self._wake.set()

    if getattr(orca, "printer_agent", None) is not None:
        _agent_api = orca.printer_agent

        class BridgeAgent(_agent_api.PrinterAgentBase):
            """Printer agent "bruno bridge": OrcaSlicer's device model sees the bridge as a LAN printer whose
            status messages come from GET <print host>/api/printer, so OrcaSlicer's own AMS sync works for the
            preset.

            How OrcaSlicer 2.5.4 drives it: selecting the agent in the printer preset makes this object the live
            agent and hands it the callbacks (set_on_*_fn); the preset's print host becomes a LAN device, whose
            selection calls connect_printer(params) with the print host and the API key. The agent answers with
            on_local_connect(0, ...); OrcaSlicer then asks for 'pushall' and 'get_version' through
            send_message_to_printer(), and every status message sent to on_local_message() reaches OrcaSlicer's
            device model and the sidebar's AMS list.

            Calls from OrcaSlicer arrive on its UI thread holding the GIL: they only record and wake. The bridge
            is fetched and messages are sent by this agent's own thread. Printing is not handled here: with the
            preset's 'third-party print host' option the upload keeps going through the print host.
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
                return AGENT_CAPABILITY_NAME

            def get_default_config(self):
                return {}  # the agent uses the config of "bruno filament sync"

            def get_agent_info(self):
                return _agent_api.AgentInfo(
                    AGENT_ID, AGENT_NAME, PLUGIN_VERSION, "AMS slots and colours from the bruno bridge"
                )

            def get_filament_sync_mode(self):
                return _agent_api.FilamentSyncMode.Subscription

            def get_camera_stream_mode(self):
                return _agent_api.CameraStreamMode.None_

            def fetch_filament_info(self, dev_id, sync_mode=None):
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
                    thread = threading.Thread(target=self._loop, name="bruno-bridge-agent", daemon=True)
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
                # UI thread: record the print host and the key OrcaSlicer passes, wake the thread, return.
                script = SHARED.script
                if script is not None:
                    script._on_ui_thread()  # learns OrcaSlicer's language for the notifications, if not yet
                connection = connection_from_params(params)
                dev_id = connection["dev_id"] or device_id_from_url(connection["url"])
                with self._lock:
                    self._dev_id = dev_id
                    self._connect_reported = False
                    self._push_requested = True
                    self._last_signature = None
                SHARED.set_agent_device(dev_id, connection)
                log.info(
                    "printer agent: connect_printer for device %s (print host %s, API key %s)",
                    dev_id,
                    connection["url"] or "not passed",
                    "passed" if connection["key"] else "not passed or empty",
                )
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
                    self._tick_safely(settings)
                    self._wake.wait(min(settings["poll_seconds"], KEEPALIVE_SECONDS))
                    self._wake.clear()
                log.info("printer agent thread stopped")

            def _tick_safely(self, settings, now=None):
                try:
                    self._tick(settings, now)
                except BridgeError as error:
                    report_problem(error)
                except Exception as error:  # keep going; report each new problem once
                    self._problem("printer agent: %s" % error)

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
                conn = SHARED.connection(settings)
                snapshot = fetch_snapshot(conn["url"], conn["key"])
                SHARED.store_snapshot(snapshot)
                report_answer()
                self._last_problem = None
                if dev_id is None:
                    # No device connected yet: announce the bridge, for a preset without a print host.
                    if now - self._last_ssdp >= SSDP_SECONDS:
                        self._last_ssdp = now
                        announced = device_id_from_url(conn["url"])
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
    class BrunoFilamentSyncPackage(orca.base):
        def register_capabilities(self):
            # Threads are asked for at load. The bridge's address is the printer preset's print host, unknown
            # here, so network access is asked for at the first request (or granted by hand in Permissions).
            orca.request_permissions(threading=True)
            orca.register_capability(FilamentSync)
            if getattr(orca, "printer_agent", None) is not None:
                # Selectable as Printer Agent "bruno bridge" in the printer preset.
                orca.register_capability(BridgeAgent)
