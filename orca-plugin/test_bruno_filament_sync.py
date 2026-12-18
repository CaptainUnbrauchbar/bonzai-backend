"""Tests of the plug-in without OrcaSlicer: python -m unittest -v (from orca-plugin/, Python 3.11 or newer).

The plain functions are tested directly. The OrcaSlicer side runs against a small stub of the ``orca`` module
that records what the plug-in calls; the stub knows only the names the plug-in uses (OrcaSlicer 2.5.4 API, as
documented and as spikes E and E2 used it). Fixtures: ``p2s-snapshot.json`` is the AMS of 2026-12-16 as the
bridge's snapshot; ``bridge-mock-snapshot.json`` is what the bridge itself answered for ``GET /api/printer``
with ``MOCK_HARDWARE=true`` (simulation); ``bambu-filament-ids.json`` has the shape of OrcaSlicer's map with
invented OrcaSlicer ids.
"""

import enum
import http.server
import importlib.util
import json
import logging
import os
import sys
import threading
import tomllib
import types
import unittest
import urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import bruno_filament_sync as sync  # noqa: E402

# Only errors in the test output; set to INFO to see what the plug-in logs.
logging.getLogger("bruno_filament_sync").setLevel(logging.ERROR)

PLUGIN_FILE = os.path.join(HERE, "bruno_filament_sync.py")
SNAPSHOT_FILE = os.path.join(HERE, "fixtures", "p2s-snapshot.json")
BRIDGE_SNAPSHOT_FILE = os.path.join(HERE, "fixtures", "bridge-mock-snapshot.json")
ID_MAP_FILE = os.path.join(HERE, "fixtures", "bambu-filament-ids.json")
ID_MAP = {"GFG97": "OFtest001", "GFU98": "OFtest002", "GFN97": "OFtest003"}
KEY = "test-key-0123456789abcdef0123456789abcdef"


def load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def load_snapshot():
    return load_json(SNAPSHOT_FILE)


def two_ams_snapshot():
    """The fixture with a second AMS (unit 1: B1 PLA red, B3 empty) and an AMS HT (unit 128)."""
    snapshot = load_snapshot()
    tray = dict(snapshot["ams"][0]["trays"][0], material="PLA", color_hex="#FF0000FF", filament_id="GFA00")
    empty = dict(snapshot["ams"][0]["trays"][1])
    snapshot["ams"].append(
        {
            "id": 1,
            "humidity_percent": None,
            "temperature": None,
            "firmware": None,
            "trays": [dict(tray, slot=0), dict(empty, slot=2)],
        }
    )
    snapshot["ams"].append({"id": 128, "humidity_percent": None, "temperature": None, "firmware": None, "trays": [dict(tray, slot=0)]})
    return snapshot


P = sync.make_preset
CATALOG = [
    P("Generic PCTG @BBL P2S", "GFG97", "PCTG"),
    P("Generic TPU for AMS @BBL P2S", "GFU98", "TPU"),
    P("Generic TPU @BBL P2S", "GFU99", "TPU"),
    P("Bambu PETG HF @BBL P2S", "GFG02", "PETG", alias="Bambu PETG HF"),
    P("Some PETG @BBL P2S", "GFG03", "PETG"),
    P("My PETG", "GFG03", "PETG", user=True),
    P("Generic PETG @BBL P2S", "GFG99", "PETG"),
    P("Generic PPA-CF @BBL P2S", "GFN97", "PPA-CF", visible=False),
    P("Generic PLA @BBL X1C", "GFL99", "PLA", compatible=False),
    P("Generic PLA @BBL P2S", "GFL99", "PLA"),
]


def spool(**fields):
    base = {"position": "A1", "material": None, "filament_id": None, "slicer_preset": None, "color": None}
    base.update(fields)
    return base


# ---------------------------------------------------------------------------------------------------------
# The file itself


class PluginFileTest(unittest.TestCase):
    def test_header_is_what_orcaslicer_reads(self):
        with open(PLUGIN_FILE, encoding="utf-8") as f:
            lines = f.read().splitlines()
        self.assertEqual(lines[0], "# /// script")
        end = lines.index("# ///")
        header = tomllib.loads("\n".join(line[2:] for line in lines[1:end]))
        plugin = header["tool"]["orcaslicer"]["plugin"]
        self.assertEqual(plugin["name"], "bruno filament sync")
        self.assertEqual(plugin["version"], sync.PLUGIN_VERSION)
        self.assertNotIn(";", plugin["name"])  # reserved in preset references
        self.assertEqual(header["requires-python"], ">=3.11")

    def test_imports_without_orcaslicer(self):
        self.assertIsNone(sync.orca)
        self.assertFalse(hasattr(sync, "FilamentSync"))
        self.assertFalse(hasattr(sync, "BridgeAgent"))

    def test_names_of_the_product(self):
        self.assertEqual((sync.AGENT_ID, sync.AGENT_NAME), ("bruno-bridge", "bruno bridge"))
        for name in (sync.SCRIPT_NAME, sync.AGENT_CAPABILITY_NAME):
            self.assertNotIn(";", name)
        with open(PLUGIN_FILE, encoding="utf-8") as f:
            self.assertNotIn("bonzai", f.read().lower())


# ---------------------------------------------------------------------------------------------------------
# The snapshot


class SnapshotTest(unittest.TestCase):
    def test_spools_in_slot_order_with_external_last(self):
        spools = sync.spools_from_snapshot(load_snapshot())
        self.assertEqual([s["position"] for s in spools], ["A1", "A3", "A4", "Ext"])
        self.assertEqual([s["filament_id"] for s in spools], ["GFG97", "GFU98", "GFG03", "GFN97"])
        self.assertEqual([s["color"] for s in spools], ["#161616", "#161616", "#FFFFFF", "#161616"])
        self.assertEqual(spools[2]["name"], "PETG HF")

    def test_without_external_spool(self):
        spools = sync.spools_from_snapshot(load_snapshot(), include_external=False)
        self.assertEqual([s["position"] for s in spools], ["A1", "A3", "A4"])

    def test_identical_spools_appear_twice(self):
        snapshot = load_snapshot()
        snapshot["ams"][0]["trays"][1] = dict(snapshot["ams"][0]["trays"][0], slot=1)
        spools = sync.spools_from_snapshot(snapshot, include_external=False)
        self.assertEqual([s["position"] for s in spools], ["A1", "A2", "A3", "A4"])
        self.assertEqual(spools[0]["filament_id"], spools[1]["filament_id"])

    def test_snapshot_without_the_optional_fields(self):
        snapshot = load_snapshot()
        for tray in snapshot["ams"][0]["trays"]:
            tray.pop("filament_id")
            tray.pop("slicer_preset")
        spools = sync.spools_from_snapshot(snapshot, include_external=False)
        self.assertEqual([s["filament_id"] for s in spools], [None, None, None])
        self.assertEqual([s["slicer_preset"] for s in spools], [None, None, None])
        self.assertEqual([s["material"] for s in spools], ["PCTG", "TPU-AMS", "PETG"])

    def test_slicer_preset_is_read_per_slot(self):
        snapshot = load_snapshot()
        snapshot["ams"][0]["trays"][0]["slicer_preset"] = " My PCTG "
        snapshot["external_spool"]["slicer_preset"] = "Generic PPA-CF"
        spools = sync.spools_from_snapshot(snapshot)
        self.assertEqual((spools[0]["slicer_preset"], spools[3]["slicer_preset"]), ("My PCTG", "Generic PPA-CF"))

    def test_what_the_real_bridge_answers(self):
        snapshot = load_json(BRIDGE_SNAPSHOT_FILE)
        spools = sync.spools_from_snapshot(snapshot)
        self.assertEqual([s["position"] for s in spools], ["A1", "A2", "A3"])
        self.assertEqual([s["filament_id"] for s in spools], ["GFA00", "GFG99", "GFA01"])
        status = sync.build_print_status(snapshot, True, {}, 1)["print"]
        self.assertEqual(status["ams"]["tray_exist_bits"], "7")
        self.assertEqual(status["vir_slot"], [{"id": "255"}])

    def test_bad_snapshots(self):
        with self.assertRaises(sync.BridgeError) as caught:
            sync.spools_from_snapshot([])
        self.assertEqual(caught.exception.kind, "invalid")
        for snapshot in ({"schema_version": 1}, {"ams": []}, {"schema_version": True, "ams": []}, {"schema_version": "1", "ams": []}):
            with self.assertRaises(sync.BridgeError) as caught:
                sync.spools_from_snapshot(snapshot)
            self.assertEqual(caught.exception.kind, "invalid", snapshot)

    def test_newer_schema_version_is_refused(self):
        snapshot = load_snapshot()
        snapshot["schema_version"] = 2
        with self.assertRaises(sync.BridgeError) as caught:
            sync.spools_from_snapshot(snapshot)
        self.assertEqual(caught.exception.kind, "version")
        self.assertEqual(caught.exception.values, {"version": 2, "known": 1})
        self.assertIn("Version 2", caught.exception.user_text("de"))
        with self.assertRaises(sync.BridgeError):
            sync.build_print_status(snapshot)

    def test_new_fields_do_not_matter(self):
        snapshot = load_snapshot()
        snapshot["some_new_field"] = {"x": 1}
        snapshot["ams"][0]["trays"][0]["another_new_field"] = True
        self.assertEqual(len(sync.spools_from_snapshot(snapshot)), 4)

    def test_second_ams_after_the_first_and_ams_ht_left_out(self):
        spools = sync.spools_from_snapshot(two_ams_snapshot())
        self.assertEqual([s["position"] for s in spools], ["A1", "A3", "A4", "B1", "Ext"])
        self.assertEqual(spools[3]["material"], "PLA")


# ---------------------------------------------------------------------------------------------------------
# Settings, texts, the bridge's address


class SettingsTest(unittest.TestCase):
    def test_defaults_need_no_address_or_key(self):
        settings = sync.effective_settings("")
        self.assertEqual((settings["bridge_url"], settings["key"]), ("", ""))
        self.assertEqual(settings["poll_seconds"], 5)
        self.assertEqual(settings["printer_preset_match"], "Bridge")
        self.assertTrue(settings["include_external_spool"])
        self.assertTrue(settings["upgrade_after_sync"])

    def test_stored_values_and_bad_values(self):
        stored = json.dumps(
            {"bridge_url": " server:8790/ ", "key": "abc", "poll_seconds": "0.5", "include_external_spool": "no"}
        )
        settings = sync.effective_settings(stored)
        self.assertEqual(settings["bridge_url"], "http://server:8790")
        self.assertEqual(settings["key"], "abc")
        self.assertEqual(settings["poll_seconds"], sync.MIN_POLL_SECONDS)
        self.assertTrue(settings["include_external_spool"])
        self.assertEqual(sync.effective_settings({"poll_seconds": 9999})["poll_seconds"], sync.MAX_POLL_SECONDS)
        self.assertEqual(sync.effective_settings("{not json")["poll_seconds"], 5)
        self.assertEqual(sync.effective_settings({"poll_seconds": "x"})["poll_seconds"], 5)
        self.assertEqual(sync.effective_settings([1, 2])["poll_seconds"], 5)

    def test_printer_matches(self):
        self.assertTrue(sync.printer_matches("Bambu Lab P2S Bridge", "bridge"))
        self.assertFalse(sync.printer_matches("Bambu Lab P2S 0.4 nozzle", "Bridge"))
        self.assertTrue(sync.printer_matches("anything", ""))
        self.assertFalse(sync.printer_matches("", "Bridge"))

    def test_texts_in_both_languages(self):
        self.assertEqual(set(sync.TEXTS["en"]), set(sync.TEXTS["de"]))
        self.assertIn("Filamentliste", sync.text("de_DE", "synced", n=3))
        self.assertIn("Filament list", sync.text("en", "synced", n=3))
        self.assertIn("Filament list", sync.text(None, "synced", n=3))

    def test_every_problem_has_a_text_in_both_languages(self):
        values = {"url": "https://bridge.example", "origin": "https://bridge.example", "code": 401, "version": 2, "known": 1}
        for kind in ("no_address", "bad_address", "permission", "refused", "http", "unreachable", "invalid", "version"):
            for lang in ("en", "de"):
                message = sync.BridgeError(kind, "log text", **values).user_text(lang)
                self.assertTrue(message.startswith("bruno: "), (kind, lang))
                self.assertNotIn("{", message)
        self.assertIn("log text", sync.BridgeError("other", "log text").user_text("en"))


class ConnectionTest(unittest.TestCase):
    def test_base_url_from_print_host(self):
        f = sync.base_url_from_print_host
        self.assertEqual(f("https://bridge.example.ts.net"), "https://bridge.example.ts.net")
        self.assertEqual(f(" https://bridge.example.ts.net/ "), "https://bridge.example.ts.net")
        self.assertEqual(f("bridge:8787"), "http://bridge:8787")
        self.assertEqual(f("bridge", "8787"), "http://bridge:8787")
        self.assertEqual(f("bridge", 8787), "http://bridge:8787")
        self.assertEqual(f("bridge:8787", "9000"), "http://bridge:8787")
        self.assertEqual(f("bridge", "", True), "https://bridge")
        self.assertEqual(f("bridge", "0"), "http://bridge")
        self.assertEqual(f("HTTP://Bridge:1/x/"), "http://Bridge:1/x")
        self.assertEqual(f("[::1]:8787"), "http://[::1]:8787")
        self.assertEqual(f("[::1]", "8787"), "http://[::1]:8787")
        self.assertEqual(f(""), "")
        self.assertEqual(f(None), "")
        self.assertEqual(f("https://"), "")

    def test_origin_for_the_permission(self):
        self.assertEqual(sync.origin_of("https://bridge.example:8443/x"), "https://bridge.example")
        self.assertEqual(sync.origin_of("http://[::1]:8787"), "http://[::1]")
        self.assertEqual(sync.origin_of(""), "")

    def test_key_from_access_code(self):
        self.assertEqual(sync.key_from_access_code(sync.DEFAULT_ACCESS_CODE), "")
        self.assertEqual(sync.key_from_access_code(None), "")
        self.assertEqual(sync.key_from_access_code(" abc "), "abc")

    def test_connection_from_params(self):
        params = types.SimpleNamespace(dev_id="bridge.example:443", host="bridge.example", port="", password=KEY, use_ssl=True)
        self.assertEqual(
            sync.connection_from_params(params), {"url": "https://bridge.example", "key": KEY, "dev_id": "bridge.example:443"}
        )
        params = types.SimpleNamespace(dev_id="bridge:8787", host="bridge", port=8787, password="88888888", use_ssl=False)
        self.assertEqual(sync.connection_from_params(params), {"url": "http://bridge:8787", "key": "", "dev_id": "bridge:8787"})
        # An OrcaSlicer that passes only the device id.
        self.assertEqual(sync.connection_from_params(types.SimpleNamespace(dev_id="bridge:8787"))["url"], "http://bridge:8787")
        self.assertEqual(sync.connection_from_params(object()), {"url": "", "key": "", "dev_id": ""})

    def test_connection_from_preset(self):
        conn = sync.connection_from_preset("https://bridge.example.ts.net", "", KEY)
        self.assertEqual(conn, {"url": "https://bridge.example.ts.net", "key": KEY})
        self.assertEqual(sync.connection_from_preset("", "", ""), {"url": "", "key": ""})

    def test_resolve_connection_order(self):
        settings = sync.effective_settings({})
        agent = {"url": "https://agent.example", "key": "agent-key"}
        preset = {"url": "https://preset.example", "key": "preset-key"}
        conn = sync.resolve_connection(settings, agent, preset)
        self.assertEqual((conn["url"], conn["key"]), ("https://agent.example", "agent-key"))
        self.assertEqual(conn["source"], "address from the printer agent's connection, key from the printer agent's connection")
        conn = sync.resolve_connection(settings, {"url": "https://agent.example", "key": ""}, preset)
        self.assertEqual((conn["url"], conn["key"]), ("https://agent.example", "preset-key"))
        conn = sync.resolve_connection(settings, None, preset)
        self.assertEqual((conn["url"], conn["key"]), ("https://preset.example", "preset-key"))
        overridden = sync.effective_settings({"bridge_url": "other:8787", "key": "own"})
        conn = sync.resolve_connection(overridden, agent, preset)
        self.assertEqual((conn["url"], conn["key"]), ("http://other:8787", "own"))
        conn = sync.resolve_connection(settings, None, None)
        self.assertEqual(conn, {"url": "", "key": "", "source": "address from nowhere, no key"})
        for c in (agent, preset):
            self.assertNotIn(c["key"], sync.resolve_connection(settings, agent, preset)["source"])


class ConfigStringsTest(unittest.TestCase):
    def test_forms(self):
        self.assertEqual(sync.parse_config_strings(None), [])
        self.assertEqual(sync.parse_config_strings(""), [])
        self.assertEqual(sync.parse_config_strings("PLA"), ["PLA"])
        self.assertEqual(sync.parse_config_strings("PLA;PETG"), ["PLA", "PETG"])
        self.assertEqual(sync.parse_config_strings('"Bambu PLA @BBL P2S";"x;y"'), ["Bambu PLA @BBL P2S", "x;y"])
        self.assertEqual(sync.parse_config_strings(r'"a \"b\""'), ['a "b"'])
        self.assertEqual(sync.first_config_string('"GFG97"'), "GFG97")

    def test_scalars(self):
        self.assertEqual(sync.config_scalar(None), "")
        self.assertEqual(sync.config_scalar(" https://bridge.example "), "https://bridge.example")
        self.assertEqual(sync.config_scalar('"https://bridge.example"'), "https://bridge.example")
        self.assertEqual(sync.config_scalar("a;b"), "a;b")  # one value, never split
        self.assertEqual(sync.config_scalar('"a;b"'), "a;b")


# ---------------------------------------------------------------------------------------------------------
# The choice of a preset


class ChoosePresetTest(unittest.TestCase):
    def test_rule_1_preset_named_by_the_bridge(self):
        name, rule, _ = sync.choose_preset(spool(slicer_preset="My PETG", filament_id="GFG97"), CATALOG)
        self.assertEqual((name, rule), ("My PETG", "slicer_preset"))

    def test_rule_1_without_the_printer_suffix_and_by_alias(self):
        name, rule, _ = sync.choose_preset(spool(slicer_preset="generic pctg"), CATALOG)
        self.assertEqual((name, rule), ("Generic PCTG @BBL P2S", "slicer_preset"))
        name, rule, _ = sync.choose_preset(spool(slicer_preset="Bambu PETG HF"), CATALOG)
        self.assertEqual((name, rule), ("Bambu PETG HF @BBL P2S", "slicer_preset"))
        # The incompatible X1C preset is never chosen, the offered P2S one is.
        name, _, _ = sync.choose_preset(spool(slicer_preset="Generic PLA"), CATALOG)
        self.assertEqual(name, "Generic PLA @BBL P2S")

    def test_rule_1_exact_name_before_the_short_form(self):
        catalog = [P("Generic PCTG", "GFG97", "PCTG", user=True), P("Generic PCTG @BBL P2S", "GFG97", "PCTG")]
        self.assertEqual(sync.find_named_preset("Generic PCTG", catalog)["name"], "Generic PCTG")
        self.assertIsNone(sync.find_named_preset("", catalog))
        self.assertIsNone(sync.find_named_preset("Nothing", catalog))

    def test_rule_1_falls_through_when_the_preset_is_missing(self):
        name, rule, _ = sync.choose_preset(spool(slicer_preset="Gone", filament_id="GFG97"), CATALOG)
        self.assertEqual((name, rule), ("Generic PCTG @BBL P2S", "filament_id"))
        _, _, reason = sync.choose_preset(spool(slicer_preset="Gone"), CATALOG)
        self.assertIn("does not exist", reason)
        _, _, reason = sync.choose_preset(spool(slicer_preset="Generic PPA-CF", material="PEEK"), CATALOG)
        self.assertIn("hidden or not compatible", reason)

    def test_rule_2_filament_id_prefers_the_users_preset(self):
        name, rule, reason = sync.choose_preset(spool(filament_id="GFG03", material="PETG"), CATALOG)
        self.assertEqual((name, rule), ("My PETG", "filament_id"))
        self.assertIn("2 candidates", reason)

    def test_rule_2_keeps_the_current_preset_among_equals(self):
        name, _, _ = sync.choose_preset(spool(filament_id="GFG03"), CATALOG, current="Some PETG @BBL P2S")
        self.assertEqual(name, "Some PETG @BBL P2S")

    def test_rule_2_skips_incompatible_presets(self):
        name, _, _ = sync.choose_preset(spool(filament_id="gfl99"), CATALOG)
        self.assertEqual(name, "Generic PLA @BBL P2S")

    def test_hidden_presets_are_reported(self):
        name, rule, reason = sync.choose_preset(spool(filament_id="GFN97", material="PPA-CF"), CATALOG)
        self.assertIsNone(name)
        self.assertIsNone(rule)
        self.assertIn("hidden or incompatible", reason)
        self.assertIn("Generic PPA-CF @BBL P2S", reason)

    def test_rule_3_generic_by_material(self):
        name, rule, _ = sync.choose_preset(spool(material="PETG"), CATALOG)
        self.assertEqual((name, rule), ("Generic PETG @BBL P2S", "material"))
        name, rule, _ = sync.choose_preset(spool(filament_id="GFXXX", material="PCTG"), CATALOG)
        self.assertEqual((name, rule), ("Generic PCTG @BBL P2S", "material"))

    def test_rule_3_tpu_for_ams(self):
        name, _, _ = sync.choose_preset(spool(material="TPU-AMS"), CATALOG)
        self.assertEqual(name, "Generic TPU for AMS @BBL P2S")
        name, _, _ = sync.choose_preset(spool(material="TPU"), CATALOG)
        self.assertEqual(name, "Generic TPU @BBL P2S")

    def test_nothing_known(self):
        name, rule, reason = sync.choose_preset(spool(), CATALOG)
        self.assertIsNone(name)
        self.assertIn("no material", reason)
        name, _, reason = sync.choose_preset(spool(material="PEEK"), CATALOG)
        self.assertIsNone(name)
        self.assertIn("Generic PEEK", reason)


class InheritedPresetTest(unittest.TestCase):
    def test_user_preset_takes_the_id_of_its_parent(self):
        catalog = [
            P("Generic PCTG @BBL P2S", "OFtest001", "PCTG", system=True),
            P("My PCTG", None, None, user=True, inherits="Generic PCTG @BBL P2S"),
            P("My PCTG fast", None, "PCTG", user=True, inherits="My PCTG"),
            P("Orphan", None, None, user=True, inherits="Gone"),
            P("Loop A", None, None, user=True, inherits="Loop B"),
            P("Loop B", None, None, user=True, inherits="Loop A"),
        ]
        sync.resolve_inherited(catalog)
        by_name = {p["name"]: p for p in catalog}
        self.assertEqual((by_name["My PCTG"]["filament_id"], by_name["My PCTG"]["filament_type"]), ("OFtest001", "PCTG"))
        self.assertEqual(by_name["My PCTG fast"]["filament_id"], "OFtest001")
        self.assertIsNone(by_name["Orphan"]["filament_id"])
        self.assertIsNone(by_name["Loop A"]["filament_id"])  # a cycle ends, it does not hang
        name, rule, _ = sync.choose_preset(spool(filament_id="GFG97", material="PCTG"), catalog, id_map=ID_MAP)
        self.assertEqual((name, rule), ("My PCTG", "filament_id"))


class PlanTest(unittest.TestCase):
    def setUp(self):
        self.spools = sync.spools_from_snapshot(load_snapshot())  # A1 PCTG, A3 TPU, A4 PETG, Ext PPA-CF (hidden)

    def test_same_number_of_slots(self):
        plan = sync.plan_sync(self.spools, CATALOG, ["Generic PCTG @BBL P2S", "Generic PLA @BBL P2S", "x", "y"])
        actions = [(r["slot_number"], r["action"], r["wanted"]) for r in plan["rows"]]
        self.assertEqual(
            actions,
            [
                (1, "keep", "Generic PCTG @BBL P2S"),
                (2, "select", "Generic TPU for AMS @BBL P2S"),
                (3, "select", "My PETG"),
                (4, "unmapped", None),
            ],
        )
        self.assertEqual((plan["missing"], plan["untouched"]), (0, []))

    def test_more_spools_than_slots(self):
        plan = sync.plan_sync(self.spools, CATALOG, ["Generic PLA @BBL P2S"])
        self.assertEqual(len(plan["rows"]), 1)
        self.assertEqual(plan["missing"], 3)

    def test_more_slots_than_spools(self):
        plan = sync.plan_sync(self.spools[:2], CATALOG, ["a", "b", "c", "d", "e"])
        self.assertEqual(plan["untouched"], [3, 4, 5])
        lines = sync.summary_lines(plan)
        self.assertIn("cannot remove", lines[-1])


class IdMapTest(unittest.TestCase):
    def test_parse_and_load(self):
        id_map, path = sync.load_bambu_id_map(["/nonexistent/x.json", ID_MAP_FILE])
        self.assertEqual(path, ID_MAP_FILE)
        self.assertEqual(id_map, ID_MAP)
        self.assertEqual(sync.parse_bambu_id_map({"filaments": {"OFx": {"bambu_id": " gfa00 "}, "OFy": {}}}), {"GFA00": "OFx"})
        self.assertEqual(sync.parse_bambu_id_map([]), {})
        self.assertEqual(sync.load_bambu_id_map(["/nonexistent/x.json"]), ({}, None))

    def test_swap_on_hit_only(self):
        self.assertEqual(sync.orca_filament_id("GFG97", ID_MAP), "OFtest001")
        self.assertEqual(sync.orca_filament_id("gfg97", ID_MAP), "OFtest001")
        self.assertEqual(sync.orca_filament_id("GFG03", ID_MAP), "GFG03")
        self.assertEqual(sync.orca_filament_id("OFtest001", ID_MAP), "OFtest001")
        self.assertIsNone(sync.orca_filament_id(None, ID_MAP))
        self.assertEqual(sync.orca_filament_id("GFG97", {}), "GFG97")

    def test_paths_next_to_the_bundled_python(self):
        install = os.path.join("C:" + os.sep, "Apps", "OrcaSlicer")
        paths = sync.bambu_id_map_paths(os.path.join(install, "python"), os.path.join(install, "python", "python.exe"), "x.json")
        self.assertEqual(paths[0], "x.json")
        self.assertIn(os.path.join(install, "resources", "printers", "bambu_filament_ids.json"), paths)
        self.assertEqual(len(paths), len(set(paths)))

    def test_rule_2_matches_orcaslicer_ids(self):
        catalog = [P("Generic PCTG @BBL P2S", "OFtest001", "PCTG"), P("Generic PLA @BBL P2S", "OFpla", "PLA")]
        name, rule, reason = sync.choose_preset(spool(filament_id="GFG97", material="PCTG"), catalog, id_map=ID_MAP)
        self.assertEqual((name, rule), ("Generic PCTG @BBL P2S", "filament_id"))
        self.assertIn("OrcaSlicer OFtest001", reason)
        name, rule, _ = sync.choose_preset(spool(filament_id="GFG97", material="PCTG"), catalog)
        self.assertEqual(rule, "material")  # without the map only the Generic preset is found


# ---------------------------------------------------------------------------------------------------------
# After OrcaSlicer's own sync


class PlanUpgradeTest(unittest.TestCase):
    """After OrcaSlicer's own sync of A1 PCTG, A3 TPU-AMS, A4 PETG, Ext PPA-CF (ids from ID_MAP)."""

    CATALOG = [
        P("Generic PCTG @BBL P2S", "OFtest001", "PCTG", system=True),
        P("My PCTG", "OFtest001", "PCTG", user=True),
        P("Generic TPU for AMS @BBL P2S", "OFtest002", "TPU", system=True),
        P("Generic PETG @BBL P2S", "GFG99", "PETG", system=True),
        P("My PETG", "GFG03", "PETG", user=True),
        P("Generic PPA-CF @BBL P2S", "OFtest003", "PPA-CF", system=True),
        P("Hand-picked PLA", "GFL99", "PLA", user=True),
    ]
    NATIVE = ["Generic PCTG @BBL P2S", "Generic TPU for AMS @BBL P2S", "Generic PETG @BBL P2S", "Generic PPA-CF @BBL P2S"]
    COLOURS = ["#161616", "#161616", "#ffffff", "#161616"]

    def setUp(self):
        self.spools = sync.spools_from_snapshot(load_snapshot())

    def test_upgrades_only_orcaslicers_own_picks_to_user_presets(self):
        plan = sync.plan_upgrade(self.spools, self.CATALOG, list(self.NATIVE), self.COLOURS, ID_MAP)
        self.assertTrue(plan["aligned"])
        self.assertTrue(plan["ready"])
        actions = [(r["slot_number"], r["action"], r["wanted"]) for r in plan["rows"]]
        self.assertEqual(
            actions,
            # A4 PETG GFG03 has no row in the map: OrcaSlicer fell back to Generic PETG (its own pick), and
            # the user's preset with Bambu's id GFG03 takes the slot.
            [(1, "select", "My PCTG"), (2, "leave", None), (3, "select", "My PETG"), (4, "leave", None)],
        )
        self.assertEqual(plan["rows"][1]["reason"], "already the best preset")
        self.assertEqual(sync.upgrade_targets(plan), ((1, "My PCTG"), (3, "My PETG")))

    def test_no_user_preset_leaves_orcaslicers_pick(self):
        catalog = [p for p in self.CATALOG if not p["user"]]
        plan = sync.plan_upgrade(self.spools, catalog, list(self.NATIVE), self.COLOURS, ID_MAP)
        self.assertEqual([r["action"] for r in plan["rows"]], ["leave"] * 4)
        self.assertEqual(sync.upgrade_targets(plan), ())

    def test_a_slot_changed_by_hand_is_left(self):
        assigned = list(self.NATIVE)
        assigned[0] = "Hand-picked PLA"
        plan = sync.plan_upgrade(self.spools, self.CATALOG, assigned, self.COLOURS, ID_MAP)
        self.assertEqual(plan["rows"][0]["action"], "leave")
        self.assertIn("left as chosen", plan["rows"][0]["reason"])
        self.assertFalse(plan["ready"])
        assigned[0], assigned[2] = "My PCTG", "My PETG"  # already upgraded: idempotent
        plan = sync.plan_upgrade(self.spools, self.CATALOG, assigned, self.COLOURS, ID_MAP)
        self.assertEqual([r["action"] for r in plan["rows"]], ["leave"] * 4)
        self.assertFalse(plan["ready"])

    def test_slicer_preset_wins(self):
        self.spools[1]["slicer_preset"] = "Generic PCTG @BBL P2S"
        plan = sync.plan_upgrade(self.spools, self.CATALOG, list(self.NATIVE), self.COLOURS, ID_MAP)
        self.assertEqual((plan["rows"][1]["action"], plan["rows"][1]["rule"]), ("select", "slicer_preset"))

    def test_waits_until_the_slots_line_up(self):
        plan = sync.plan_upgrade(self.spools, self.CATALOG, self.NATIVE[:3], self.COLOURS, ID_MAP)
        self.assertFalse(plan["aligned"])
        self.assertFalse(plan["ready"])
        self.assertIn("3 filament slot(s), the AMS 4", plan["reason"])
        colours = list(self.COLOURS)
        colours[2] = "#FF0000"
        plan = sync.plan_upgrade(self.spools, self.CATALOG, list(self.NATIVE), colours, ID_MAP)
        self.assertFalse(plan["aligned"])
        self.assertIn("slot 3", plan["reason"])
        plan = sync.plan_upgrade(self.spools, self.CATALOG, list(self.NATIVE), None, ID_MAP)
        self.assertTrue(plan["aligned"])  # colours unknown: not checked
        self.assertFalse(sync.plan_upgrade([], self.CATALOG, [], None, ID_MAP)["aligned"])


class UpgradeTriggerTest(unittest.TestCase):
    T1 = ((1, "My PCTG"),)

    def test_fires_once_when_the_list_becomes_orcaslicers_sync(self):
        trigger = sync.UpgradeTrigger()
        self.assertFalse(trigger.should_fire(False, ()))  # before the sync
        self.assertTrue(trigger.should_fire(True, self.T1))  # right after it
        self.assertFalse(trigger.should_fire(True, self.T1))  # nothing changed (e.g. the selection failed)
        self.assertFalse(trigger.should_fire(False, ()))  # upgraded, or changed by hand
        self.assertTrue(trigger.should_fire(True, self.T1))  # OrcaSlicer's sync button again

    def test_fires_when_the_targets_change_and_never_without_targets(self):
        trigger = sync.UpgradeTrigger()
        self.assertFalse(trigger.should_fire(True, ()))  # nothing to upgrade
        self.assertTrue(trigger.should_fire(True, self.T1))  # e.g. the user saved a preset of their own
        self.assertTrue(trigger.should_fire(True, self.T1 + ((2, "My PETG"),)))
        self.assertFalse(trigger.should_fire(True, self.T1 + ((2, "My PETG"),)))


class AgentMessagesTest(unittest.TestCase):
    def test_device_id_and_colour(self):
        self.assertEqual(sync.device_id_from_url("http://bridge.local:8790/"), "bridge.local:8790")
        self.assertEqual(sync.device_id_from_url("https://bridge:8787/api"), "bridge:8787")
        self.assertEqual(sync.device_id_from_url("bridge"), "bridge")
        self.assertEqual(sync.printer_colour("#161616FF"), "161616FF")
        self.assertEqual(sync.printer_colour("#ffffff"), "FFFFFFFF")
        self.assertEqual(sync.printer_colour(None), "")
        self.assertEqual(sync.printer_colour("#XYZ123"), "")

    def test_print_status_in_the_shape_of_a_p2s(self):
        message = sync.build_print_status(load_snapshot(), True, ID_MAP, 7)
        status = message["print"]
        self.assertEqual((status["command"], status["msg"], status["sequence_id"]), ("push_status", 0, "7"))
        self.assertEqual(status["gcode_state"], "IDLE")
        ams = status["ams"]
        self.assertEqual((ams["ams_exist_bits"], ams["tray_exist_bits"]), ("1", "d"))
        unit = ams["ams"][0]
        self.assertEqual((unit["id"], unit["humidity_raw"], unit["temp"]), ("0", "21", "23.5"))
        self.assertEqual([t["id"] for t in unit["tray"]], ["0", "1", "2", "3"])
        self.assertEqual(unit["tray"][1], {"id": "1"})
        first = unit["tray"][0]
        self.assertEqual(
            (first["tray_type"], first["tray_info_idx"], first["tray_color"], first["cols"], first["remain"]),
            ("PCTG", "OFtest001", "161616FF", ["161616FF"], -1),
        )
        self.assertEqual(unit["tray"][3]["tray_info_idx"], "GFG03")  # no row in the map: unchanged
        self.assertEqual(unit["tray"][3]["tray_sub_brands"], "PETG HF")
        self.assertEqual(unit["tray"][3]["remain"], 74)
        self.assertEqual(status["vir_slot"][0]["id"], "255")
        self.assertEqual(status["vir_slot"][0]["tray_info_idx"], "OFtest003")
        self.assertEqual((status["nozzle_temper"], status["bed_target_temper"]), (26, 0))
        json.dumps(message)  # serializable

    def test_print_status_with_a_second_ams(self):
        status = sync.build_print_status(two_ams_snapshot(), True, ID_MAP)["print"]
        self.assertEqual([u["id"] for u in status["ams"]["ams"]], ["0", "1"])  # the AMS HT (128) is left out
        self.assertEqual((status["ams"]["ams_exist_bits"], status["ams"]["tray_exist_bits"]), ("3", "1d"))
        self.assertIn("B1 PLA/GFA00/FF0000FF", sync.describe_status({"print": status}))
        self.assertIn("B3 empty", sync.describe_status({"print": status}))

    def test_print_status_variants(self):
        snapshot = load_snapshot()
        self.assertNotIn("vir_slot", sync.build_print_status(snapshot, False)["print"])
        snapshot["external_spool"] = None
        self.assertEqual(sync.build_print_status(snapshot)["print"]["vir_slot"], [{"id": "255"}])
        snapshot["state"] = "printing"
        self.assertEqual(sync.build_print_status(snapshot)["print"]["gcode_state"], "RUNNING")
        self.assertEqual(sync.build_print_status(snapshot)["print"]["ams"]["ams"][0]["tray"][0]["tray_info_idx"], "GFG97")
        with self.assertRaises(sync.BridgeError):
            sync.build_print_status({})

    def test_signature_ignores_the_sequence_id(self):
        snapshot = load_snapshot()
        a = sync.status_signature(sync.build_print_status(snapshot, sequence_id=1))
        self.assertEqual(a, sync.status_signature(sync.build_print_status(snapshot, sequence_id=2)))
        snapshot["ams"][0]["trays"][0]["color_hex"] = "#FF0000FF"
        self.assertNotEqual(a, sync.status_signature(sync.build_print_status(snapshot, sequence_id=1)))
        self.assertIn("A1 PCTG/GFG97/FF0000FF", sync.describe_status(sync.build_print_status(snapshot)))
        self.assertIn("A2 empty", sync.describe_status(sync.build_print_status(snapshot)))

    def test_version_info_and_discovery(self):
        info = sync.build_version_info(load_snapshot(), "12")["info"]
        self.assertEqual((info["command"], info["sequence_id"]), ("get_version", "12"))
        self.assertEqual(info["module"][0]["name"], "ota")
        self.assertEqual(info["module"][0]["sw_ver"], "00.00.00.00")
        snapshot = load_snapshot()
        snapshot["firmware"]["printer"] = "01.03.00.00"
        self.assertEqual(sync.build_version_info(snapshot)["info"]["module"][0]["sw_ver"], "01.03.00.00")
        record = json.loads(sync.build_ssdp_message("bridge:8790", "N7"))
        for key in ("dev_name", "dev_id", "dev_ip", "dev_type", "dev_signal", "connect_type", "bind_state"):
            self.assertIsInstance(record[key], str)
        self.assertEqual((record["dev_id"], record["dev_ip"], record["dev_type"]), ("bridge:8790", "bridge:8790", "N7"))

    def test_printer_commands(self):
        commands = sync.parse_printer_commands('{"pushing": {"command": "pushall", "sequence_id": "3"}}')
        self.assertEqual(commands, [("pushing", "pushall", "3")])
        self.assertEqual(sync.parse_printer_commands("not json"), [])
        self.assertEqual(sync.parse_printer_commands("[]"), [])


class SharedStateTest(unittest.TestCase):
    def test_snapshot_ages_and_agent_connection(self):
        shared = sync.SharedState()
        self.assertFalse(shared.agent_live())
        shared.set_agent_device("bridge:8790", {"url": "http://bridge:8790", "key": "k"})
        self.assertTrue(shared.agent_live())
        self.assertEqual(shared.connection(sync.effective_settings({}))["url"], "http://bridge:8790")
        shared.set_agent_device(None, {"url": "x"})
        self.assertIsNone(shared.agent_connection())
        shared.store_snapshot({"a": 1}, now=100.0)
        self.assertEqual(shared.recent_snapshot(10, now=105.0), {"a": 1})
        self.assertIsNone(shared.recent_snapshot(10, now=111.0))

    def test_problems_are_reported_once(self):
        problems = sync.ProblemReporter()
        down = sync.BridgeError("unreachable", "cannot reach: timed out", url="http://bridge")
        self.assertTrue(problems.report(down))
        self.assertFalse(problems.report(sync.BridgeError("unreachable", "cannot reach: refused", url="http://bridge")))
        self.assertTrue(problems.report(sync.BridgeError("refused", "401", code=401)))
        self.assertTrue(problems.clear())
        self.assertFalse(problems.clear())
        self.assertTrue(problems.report(down))
        self.assertTrue(problems.report(ValueError("other")))


# ---------------------------------------------------------------------------------------------------------
# The request to the bridge


class _Handler(http.server.BaseHTTPRequestHandler):
    seen = []
    body = b"{}"
    status = 200

    def do_GET(self):  # noqa: N802
        type(self).seen.append((self.path, self.headers.get("X-API-Key"), self.headers.get("Authorization")))
        self.send_response(self.status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):
        pass


class FetchTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = "http://127.0.0.1:%d" % cls.server.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        _Handler.seen.clear()
        _Handler.status = 200
        with open(SNAPSHOT_FILE, "rb") as f:
            _Handler.body = f.read()
        self.real_opener = sync._build_opener

    def tearDown(self):
        sync._build_opener = self.real_opener

    def kind_of(self, url, key="", **kwargs):
        with self.assertRaises(sync.BridgeError) as caught:
            sync.fetch_snapshot(url, key, **kwargs)
        return caught.exception.kind

    def test_sends_the_key_as_orcaslicer_does(self):
        snapshot = sync.fetch_snapshot(self.url, KEY)
        self.assertEqual(snapshot["schema_version"], 1)
        self.assertEqual(_Handler.seen, [("/api/printer", KEY, None)])
        sync.fetch_snapshot(self.url + "/prefix", "")
        self.assertEqual(_Handler.seen[-1], ("/prefix/api/printer", None, None))

    def test_refused_key(self):
        for status in (401, 403):
            _Handler.status = status
            self.assertEqual(self.kind_of(self.url, "nope"), "refused")

    def test_other_http_status(self):
        _Handler.status = 500
        with self.assertRaises(sync.BridgeError) as caught:
            sync.fetch_snapshot(self.url, KEY)
        self.assertEqual((caught.exception.kind, caught.exception.values), ("http", {"code": 500}))

    def test_answers_that_are_no_snapshot(self):
        _Handler.body = b"<html>"
        self.assertEqual(self.kind_of(self.url), "invalid")
        _Handler.body = json.dumps({"error": "x"}).encode()
        self.assertEqual(self.kind_of(self.url), "invalid")
        _Handler.body = b" " * (sync.MAX_RESPONSE_BYTES + 10)
        self.assertEqual(self.kind_of(self.url), "invalid")

    def test_newer_snapshot(self):
        _Handler.body = json.dumps(dict(load_snapshot(), schema_version=2)).encode()
        self.assertEqual(self.kind_of(self.url, KEY), "version")

    def test_unreachable_unset_and_unusable(self):
        self.assertEqual(self.kind_of("http://127.0.0.1:1", timeout=1), "unreachable")
        self.assertEqual(self.kind_of(""), "no_address")
        self.assertEqual(self.kind_of("nonsense"), "bad_address")

    def test_refused_by_orcaslicers_permission_check(self):
        for raised in (
            PermissionError("blocked by the plug-in permissions"),
            urllib.error.URLError(PermissionError("blocked")),
            RuntimeError("network access denied for plugin"),
        ):
            sync._build_opener = lambda raised=raised: types.SimpleNamespace(open=lambda *a, **k: (_ for _ in ()).throw(raised))
            with self.assertRaises(sync.BridgeError) as caught:
                sync.fetch_snapshot("https://bridge.example:8443", KEY)
            self.assertEqual(caught.exception.kind, "permission", raised)
            self.assertEqual(caught.exception.values, {"origin": "https://bridge.example"})
        sync._build_opener = lambda: types.SimpleNamespace(open=lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
        self.assertEqual(self.kind_of("https://bridge.example"), "unreachable")


# ---------------------------------------------------------------------------------------------------------
# The OrcaSlicer side, against a stub of the orca module


class _FakePreset:
    def __init__(self, name, filament_id, filament_type, user=False, compatible=True, visible=True, inherits=None, alias=""):
        self.name = name
        self._config = {"filament_id": filament_id, "filament_type": '"%s"' % filament_type if filament_type else None}
        if inherits:
            self._config["inherits"] = inherits
        self._user = user
        self.alias = alias
        self.is_compatible = compatible
        self.is_visible = visible
        self.is_default = False
        self.is_system = not user

    def is_user(self):
        return self._user

    def config_value(self, key):
        return self._config.get(key)


class _FakePrinterPreset:
    def __init__(self, name, config):
        self.name = name
        self.config = config

    def config_value(self, key):
        return self.config.get(key)


class _FakeCollection:
    def __init__(self, presets):
        self._presets = presets

    def size(self):
        return len(self._presets)

    def preset(self, index):
        return self._presets[index]


class _FakeBundle:
    def __init__(self, printer, assigned, presets, printer_config=None):
        self.printer = _FakePrinterPreset(printer, printer_config or {})
        self.assigned = assigned
        self.colours = ["#FFFFFF"] * len(assigned)
        self.filaments = _FakeCollection(presets)
        self.full = {}

    def full_config_value(self, key):
        if key == "filament_colour":  # serialized like OrcaSlicer's config: quoted items separated by ';'
            return ";".join('"%s"' % c for c in self.colours)
        return self.full.get(key)

    def current_printer_preset(self):
        return self.printer

    def current_filament_preset_names(self):
        return list(self.assigned)


def make_orca_stub(bundle, ui_thread):
    """A stand-in for the orca module with the 2.5.4 names the plug-in uses; records the calls."""
    calls = []
    refuse_threads = set()  # names of threads begin_update() refuses, like a host that allows only its worker
    orca = types.ModuleType("orca")

    class LifecycleEvent(enum.Enum):
        NewProject = 1
        ProjectOpened = 2
        PresetSelected = 3
        PresetSaved = 4
        ObjectAdded = 5

    class Level(enum.Enum):
        RegularNotificationLevel = 1
        WarningNotificationLevel = 2

    class Base:
        def __init__(self):
            self.config = "{}"

        def get_config(self):
            return self.config

    def app_info():
        if threading.get_ident() != ui_thread:
            raise RuntimeError("app_info() must be called from the UI thread")
        return {"version": "2.5.4", "language": "de_DE", "stealth_mode": True, "network_plugin_version": ""}

    def begin_update(slot_number, preset_name=""):
        if threading.get_ident() == ui_thread:
            raise AssertionError("begin_update() on the UI thread")
        if threading.current_thread().name in refuse_threads:
            raise RuntimeError("begin_update() is valid only on the Script worker")
        if slot_number > len(bundle.assigned):
            raise IndexError("Filament slot %d is out of range" % slot_number)
        if preset_name == "Forbidden":
            raise ValueError("not offered by the slot selector")
        calls.append(("begin_update", slot_number, preset_name))
        bundle.assigned[slot_number - 1] = preset_name
        return types.SimpleNamespace(selection_changed=True)

    class FilamentSyncMode(enum.Enum):
        None_ = 0
        Subscription = 1
        Pull = 2

    class CameraStreamMode(enum.Enum):
        None_ = 0
        HTTP = 1

    class AgentInfo:
        def __init__(self, id, name, version, description):  # noqa: A002 - the binding's argument names
            self.id, self.name, self.version, self.description = id, name, version, description

    orca.LifecycleEvent = LifecycleEvent
    orca.script = types.SimpleNamespace(ScriptPluginCapabilityBase=Base)
    orca.printer_agent = types.SimpleNamespace(
        PrinterAgentBase=type("PrinterAgentBase", (Base,), {}),
        FilamentSyncMode=FilamentSyncMode,
        CameraStreamMode=CameraStreamMode,
        AgentInfo=AgentInfo,
    )
    orca.base = type("base", (), {})
    orca.plugin = lambda cls: cls
    orca.request_permissions = lambda **kw: calls.append(("request_permissions", kw))
    orca.register_capability = lambda cls: calls.append(("register_capability", cls.__name__))
    orca.ExecutionResult = types.SimpleNamespace(success=lambda m="": ("ok", m), failure=lambda s, m: ("fail", m))
    orca.PluginResult = types.SimpleNamespace(RecoverableError="RecoverableError")
    orca.host = types.SimpleNamespace(
        app_info=app_info,
        preset_bundle=lambda: bundle,
        preset=types.SimpleNamespace(filament=types.SimpleNamespace(begin_update=begin_update)),
        ui=types.SimpleNamespace(
            NotificationLevel=Level,
            push_notification=lambda level, message, *a: calls.append(("notify", level.name, message)),
        ),
    )
    orca.refuse_threads = refuse_threads
    return orca, calls


def load_plugin_with(orca_stub):
    sys.modules["orca"] = orca_stub
    try:
        spec = importlib.util.spec_from_file_location("bruno_with_orca", PLUGIN_FILE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.log.setLevel(logging.CRITICAL)
        return module
    finally:
        del sys.modules["orca"]


def run_on_worker(fn, *args, name=None):
    """Runs fn on another thread (OrcaSlicer's Script worker or the plug-in's own thread) and returns its result."""
    box = {}

    def target():
        try:
            box["result"] = fn(*args)
        except Exception as error:  # surfaced by the assertions
            box["error"] = error

    worker = threading.Thread(target=target, name=name or "script-worker")
    worker.start()
    worker.join(10)
    if "error" in box:
        raise box["error"]
    return box.get("result")


BRIDGE_PRINTER = {
    "print_host": "https://bridge.example.ts.net",
    "printhost_apikey": '"%s"' % KEY,
    "printer_agent": "bruno-bridge",
}
EVENT = types.SimpleNamespace(name="", msg="")


class OrcaSideTest(unittest.TestCase):
    """The script capability without the printer agent: the view, Run, nothing by itself."""

    def setUp(self):
        presets = [
            _FakePreset("Generic PCTG @BBL P2S", "GFG97", "PCTG"),
            _FakePreset("Generic TPU for AMS @BBL P2S", "GFU98", "TPU"),
            _FakePreset("Generic PETG @BBL P2S", "GFG99", "PETG"),
            _FakePreset("My PETG", None, None, user=True, inherits="Some PETG @BBL P2S"),
            _FakePreset("Some PETG @BBL P2S", "GFG03", "PETG"),
            _FakePreset("Generic PLA @BBL P2S", "GFL99", "PLA"),
        ]
        printer = dict(BRIDGE_PRINTER, printer_agent="")
        self.bundle = _FakeBundle("Bambu Lab P2S Bridge", ["Generic PLA @BBL P2S"] * 3, presets, printer)
        self.orca, self.calls = make_orca_stub(self.bundle, threading.get_ident())
        self.module = load_plugin_with(self.orca)
        self.cap = self.module.FilamentSync()
        self.cap._start_thread = lambda: None
        self.snapshot = load_snapshot()
        self.fetched = []

        def fetch(url, key, timeout=3):
            self.fetched.append((url, key))
            return self.snapshot

        self.module.fetch_snapshot = fetch
        # The id map from the fixture, so the run does not depend on an installed OrcaSlicer.
        self.cap.config = json.dumps({"bambu_filament_ids": ID_MAP_FILE})

    def selected(self):
        return [c for c in self.calls if c[0] == "begin_update"]

    def test_registration_asks_for_threads(self):
        self.module.BrunoFilamentSyncPackage().register_capabilities()
        self.assertIn(("request_permissions", {"threading": True}), self.calls)
        self.assertIn(("register_capability", "FilamentSync"), self.calls)
        self.assertIn(("register_capability", "BridgeAgent"), self.calls)

    def test_view_is_read_only_on_the_ui_thread(self):
        run_on_worker(self.cap._refresh_view, "worker")
        self.assertIsNone(self.cap._view)
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.ObjectAdded, EVENT)
        view = self.cap._view
        self.assertEqual(view["printer"], "Bambu Lab P2S Bridge")
        self.assertEqual(view["connection"], {"url": "https://bridge.example.ts.net", "key": KEY})
        self.assertEqual(self.module.SHARED.preset_connection(), view["connection"])
        self.assertEqual(len(view["catalog"]), 6)
        self.assertEqual(view["catalog"][1]["filament_type"], "TPU")
        self.assertEqual(view["catalog"][3]["filament_id"], "GFG03")  # inherited from its parent
        self.assertEqual(self.cap._lang, "de")

    def test_view_falls_back_to_the_full_config(self):
        self.bundle.printer.config = {}
        self.bundle.full = {"print_host": "bridge:8787", "printhost_apikey": KEY}
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.ObjectAdded, EVENT)
        self.assertEqual(self.cap._view["connection"], {"url": "http://bridge:8787", "key": KEY})

    def test_nothing_happens_by_itself_without_the_printer_agent(self):
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.NewProject, EVENT)
        run_on_worker(self.cap._poll_safely, self.cap._settings(), name="bruno-filament-sync")
        self.assertEqual(self.selected(), [])
        self.assertEqual(self.fetched, [])

    def test_run_syncs_the_bridge_preset_with_its_print_host_and_key(self):
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.ObjectAdded, EVENT)
        result = run_on_worker(self.cap.run_sync)
        self.assertEqual(self.fetched, [("https://bridge.example.ts.net", KEY)])
        self.assertEqual(
            self.selected(),
            [
                ("begin_update", 1, "Generic PCTG @BBL P2S"),
                ("begin_update", 2, "Generic TPU for AMS @BBL P2S"),
                ("begin_update", 3, "My PETG"),
            ],
        )
        payload = self.module.FilamentSync._window_payload(result, "de")
        self.assertEqual(payload["rows"][0]["ams"], "A1")
        self.assertIn("hinzufügen", payload["message"])  # 4 spools, 3 slots

    def test_run_leaves_another_printer_alone(self):
        self.bundle.printer.name = "Bambu Lab P2S 0.4 nozzle"
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.ObjectAdded, EVENT)
        result = run_on_worker(self.cap.run_sync)
        self.assertEqual((self.fetched, self.selected()), ([], []))
        self.assertIn("nutzt die bruno-Bridge nicht", self.module.FilamentSync._window_payload(result, "de")["message"])

    def test_run_reports_errors_per_slot(self):
        self.bundle.filaments._presets[0].name = "Forbidden"
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.ObjectAdded, EVENT)
        result = run_on_worker(self.cap.run_sync)
        self.assertEqual(result["rows"][0]["result"], "error")
        self.assertIn("not offered", result["rows"][0]["reason"])
        self.assertEqual(result["rows"][1]["result"], "set")

    def test_run_before_the_view(self):
        with self.assertRaises(ValueError):
            run_on_worker(self.cap.run_sync)


class AgentSideTest(unittest.TestCase):
    """The printer agent and the script capability together, against the orca stub."""

    NATIVE = ["Generic PCTG @BBL P2S", "Generic TPU for AMS @BBL P2S", "Generic PETG @BBL P2S", "Generic PPA-CF @BBL P2S"]

    def setUp(self):
        presets = [
            _FakePreset("Generic PCTG @BBL P2S", "OFtest001", "PCTG"),
            _FakePreset("My PCTG", None, None, user=True, inherits="Generic PCTG @BBL P2S"),
            _FakePreset("Generic TPU for AMS @BBL P2S", "OFtest002", "TPU"),
            _FakePreset("Generic PETG @BBL P2S", "GFG99", "PETG"),
            _FakePreset("My PETG", "GFG03", "PETG", user=True),
            _FakePreset("Generic PPA-CF @BBL P2S", "OFtest003", "PPA-CF"),
            _FakePreset("Hand-picked PLA", "GFL99", "PLA", user=True),
        ]
        self.bundle = _FakeBundle("Bambu Lab P2S Bridge", list(self.NATIVE), presets, dict(BRIDGE_PRINTER))
        self.bundle.colours = ["#161616", "#161616", "#FFFFFF", "#161616"]
        self.orca, self.calls = make_orca_stub(self.bundle, threading.get_ident())
        self.module = load_plugin_with(self.orca)
        self.snapshot = load_snapshot()
        self.fetched = []
        self.failure = None

        def fetch(url, key, timeout=3):
            self.fetched.append((url, key))
            if self.failure is not None:
                raise self.failure
            return self.snapshot

        self.module.fetch_snapshot = fetch
        self.cap = self.module.FilamentSync()
        self.cap.config = json.dumps({"bambu_filament_ids": ID_MAP_FILE})
        self.cap._start_thread = lambda: None
        self.agent = self.module.BridgeAgent()
        self.agent._start_thread = lambda: None
        self.sent = []
        self.agent.set_on_local_connect_fn(lambda state, dev_id, msg: self.sent.append(("connect", state, dev_id, msg)))
        self.agent.set_on_local_message_fn(lambda dev_id, msg: self.sent.append(("message", dev_id, json.loads(msg))))
        self.agent.set_on_ssdp_msg_fn(lambda msg: self.sent.append(("ssdp", json.loads(msg))))
        self.settings = self.cap._settings()
        self.params = types.SimpleNamespace(dev_id="bridge.example.ts.net:443", host="bridge.example.ts.net", port="", password=KEY, use_ssl=True)

    def messages(self, section):
        return [m[2][section] for m in self.sent if m[0] == "message" and section in m[2]]

    def selected(self):
        return [c for c in self.calls if c[0] == "begin_update"]

    def notes(self):
        return [c[2] for c in self.calls if c[0] == "notify"]

    def event(self, kind, name="", msg=""):
        self.cap.on_lifecycle_event(getattr(self.orca.LifecycleEvent, kind), types.SimpleNamespace(name=name, msg=msg))

    def poll(self):
        run_on_worker(self.cap._poll_safely, self.settings, name="bruno-filament-sync")

    def test_identity(self):
        info = self.agent.get_agent_info()
        self.assertEqual((info.id, info.name), ("bruno-bridge", "bruno bridge"))
        self.assertIs(self.agent.get_filament_sync_mode(), self.orca.printer_agent.FilamentSyncMode.Subscription)
        self.assertEqual(self.agent.get_default_config(), {})
        self.cap.config = json.dumps({"poll_seconds": 7})
        self.assertEqual(self.agent._settings()["poll_seconds"], 7)  # the script's config
        self.assertFalse(self.agent.fetch_filament_info("d"))
        self.assertFalse(self.agent.fetch_filament_info("d", 1))

    def test_connects_with_the_print_host_and_key_orcaslicer_passes(self):
        self.assertEqual(self.agent.connect_printer(self.params), 0)
        self.assertTrue(self.module.SHARED.agent_live())
        self.agent._tick(self.settings, now=1000.0)
        self.assertEqual(self.fetched, [("https://bridge.example.ts.net", KEY)])
        self.assertEqual(self.sent[0], ("connect", 0, "bridge.example.ts.net:443", ""))
        status = self.messages("print")
        self.assertEqual(len(status), 1)
        self.assertEqual(status[0]["ams"]["ams"][0]["tray"][0]["tray_info_idx"], "OFtest001")  # map from the config

    def test_falls_back_to_the_printer_preset_then_honours_the_config(self):
        self.event("ObjectAdded")  # the script reads the preset's print host and key
        self.agent.connect_printer(types.SimpleNamespace(dev_id="bridge.example.ts.net:443"))
        self.agent._tick(self.settings, now=1000.0)
        # The device id alone gives http://; the preset's key fills in.
        self.assertEqual(self.fetched[-1], ("http://bridge.example.ts.net:443", KEY))
        self.agent.connect_printer(types.SimpleNamespace(dev_id=""))
        self.agent._tick(self.settings, now=1001.0)
        self.assertEqual(self.fetched[-1], ("https://bridge.example.ts.net", KEY))
        overridden = self.module.effective_settings({"bridge_url": "http://other:8787", "key": "own-key"})
        self.agent._tick(overridden, now=1002.0)
        self.assertEqual(self.fetched[-1], ("http://other:8787", "own-key"))

    def test_status_on_change_on_request_and_as_keep_alive(self):
        self.agent.connect_printer(self.params)
        self.agent._tick(self.settings, now=1000.0)
        self.assertEqual(self.agent.send_message_to_printer("d", '{"pushing": {"command": "pushall"}}', 0, 0), 0)
        self.agent.send_message_to_printer("d", '{"info": {"command": "get_version", "sequence_id": "9"}}', 0, 0)
        self.agent._tick(self.settings, now=1001.0)
        self.assertEqual(len(self.messages("print")), 2)
        self.assertEqual(self.messages("info")[0]["sequence_id"], "9")
        self.assertEqual(len([m for m in self.sent if m[0] == "connect"]), 1)  # reported once
        self.agent._tick(self.settings, now=1002.0)  # nothing changed, nothing asked
        self.assertEqual(len(self.messages("print")), 2)
        self.snapshot["ams"][0]["trays"][1].update(present=True, material="PLA", color_hex="#FF0000FF", filament_id="GFL99")
        self.agent._tick(self.settings, now=1003.0)
        self.assertEqual(len(self.messages("print")), 3)
        self.assertEqual(self.messages("print")[-1]["ams"]["tray_exist_bits"], "f")
        self.agent._tick(self.settings, now=1003.0 + self.module.KEEPALIVE_SECONDS)
        self.assertEqual(len(self.messages("print")), 4)

    def test_problems_with_the_bridge_are_shown_once_and_their_end(self):
        self.agent.connect_printer(self.params)
        self.failure = self.module.BridgeError("unreachable", "cannot reach: timed out", url="https://bridge.example.ts.net")
        self.agent._tick_safely(self.settings, now=1000.0)
        self.agent._tick_safely(self.settings, now=1005.0)
        self.assertEqual(self.notes(), ["bruno: die Bridge unter https://bridge.example.ts.net ist nicht erreichbar; "
                                        "die AMS-Liste bleibt, wie sie ist."])
        self.assertEqual(self.sent, [])  # no connect, no status while the bridge is away
        self.failure = None
        self.agent._tick_safely(self.settings, now=1010.0)
        self.assertEqual(self.notes()[-1], "bruno: die Bridge antwortet wieder.")
        self.assertEqual(self.sent[0][0], "connect")
        self.failure = self.module.BridgeError("version", "newer", version=2, known=1)
        self.agent._tick_safely(self.settings, now=1015.0)
        self.assertIn("Version 2", self.notes()[-1])
        self.failure = ZeroDivisionError("unexpected")
        self.agent._tick_safely(self.settings, now=1020.0)  # logged, never raised

    def test_a_failing_notification_never_raises(self):
        def refuse(*args):
            raise RuntimeError("no notifications now")

        self.orca.host.ui.push_notification = refuse
        self.agent.connect_printer(self.params)
        self.failure = self.module.BridgeError("refused", "401", code=401)
        self.agent._tick_safely(self.settings, now=1000.0)
        self.module.notify(False, "x")

    def test_other_commands_are_accepted_and_printing_is_refused(self):
        self.assertEqual(self.agent.send_message_to_printer("d", '{"print": {"command": "gcode_line"}}', 0, 0), 0)
        self.assertEqual(self.agent.send_message("d", '{"system": {"command": "get_access_code"}}', 0, 0), 0)
        self.assertEqual(self.agent.start_local_print(None, None, None), self.module.NETWORK_CMD_NOT_SUPPORTED)
        self.assertEqual(self.agent.start_print(None, None, None, None), self.module.NETWORK_CMD_NOT_SUPPORTED)
        self.assertEqual(self.agent.check_cert(), 0)

    def test_disconnect_stops_the_messages(self):
        self.agent.connect_printer(self.params)
        self.agent._tick(self.settings, now=1000.0)
        count = len(self.sent)
        self.assertEqual(self.agent.disconnect_printer(), 0)
        self.assertFalse(self.module.SHARED.agent_live())
        self.agent._tick(self.settings, now=2000.0)
        self.assertEqual(len(self.sent), count)
        self.agent.set_on_local_message_fn(None)  # OrcaSlicer removes its callbacks with None
        self.agent.connect_printer(self.params)
        self.agent._tick(self.settings, now=3000.0)
        self.assertEqual(len(self.messages("print")), 1)

    def test_announces_the_bridge_while_nothing_is_connected(self):
        self.event("ObjectAdded")
        self.agent.start_discovery(True, False)
        self.agent._tick(self.settings, now=1000.0)
        self.agent._tick(self.settings, now=1001.0)  # not again so soon
        ssdp = [m[1] for m in self.sent if m[0] == "ssdp"]
        self.assertEqual(len(ssdp), 1)
        self.assertEqual((ssdp[0]["dev_id"], ssdp[0]["dev_type"]), ("bridge.example.ts.net", "N7"))
        self.agent.start_discovery(False, False)
        self.agent._tick(self.settings, now=2000.0)
        self.assertEqual(len([m for m in self.sent if m[0] == "ssdp"]), 1)

    def test_unload_clears_everything(self):
        self.agent.connect_printer(self.params)
        self.agent.on_unload()
        self.assertFalse(self.module.SHARED.agent_live())
        self.assertTrue(self.agent._stop.is_set())

    def connect(self):
        self.agent.connect_printer(self.params)
        self.agent._tick(self.settings, now=1000.0)  # stores the snapshot the script reuses

    def test_upgrade_after_orcaslicers_sync(self):
        self.connect()
        fetches = len(self.fetched)
        # OrcaSlicer's sync ends with selecting slot 1's preset in the filament tab.
        self.event("PresetSelected", "Generic PCTG @BBL P2S", "filament")
        self.poll()
        self.assertEqual(self.selected(), [("begin_update", 1, "My PCTG"), ("begin_update", 3, "My PETG")])
        self.assertEqual(len(self.fetched), fetches)  # the agent's snapshot was fresh
        self.assertIn("Nach dem AMS-Abgleich: 2 Slot(s) auf dein eigenes Filament-Profil gesetzt.", self.notes())

        # The view is stale after our own selection: nothing happens until OrcaSlicer reports it.
        self.calls.clear()
        self.poll()
        self.event("ObjectAdded")
        self.poll()
        self.assertEqual(self.selected(), [])  # slot 1 and 3 hold the user's presets: left

        # The user changes slot 3 back to OrcaSlicer's pick by hand: it stays.
        self.bundle.assigned[2] = "Generic PETG @BBL P2S"
        self.event("PresetSaved")
        self.poll()
        self.assertEqual(self.selected(), [])

        # A new click on OrcaSlicer's sync button sets OrcaSlicer's picks again: the upgrade follows.
        self.bundle.assigned[:] = list(self.NATIVE)
        self.event("PresetSelected", "Generic PCTG @BBL P2S", "filament")
        self.poll()
        self.assertEqual(self.selected(), [("begin_update", 1, "My PCTG"), ("begin_update", 3, "My PETG")])

    def test_slot_changed_by_hand_before_the_upgrade_survives(self):
        self.bundle.assigned[0] = "Hand-picked PLA"
        self.connect()
        self.event("PresetSelected", "Hand-picked PLA", "filament")
        self.poll()
        self.assertEqual(self.selected(), [])

    def test_waits_for_orcaslicers_sync(self):
        self.bundle.assigned[:] = ["Hand-picked PLA"] * 3  # before OrcaSlicer's sync: wrong count
        self.bundle.colours = ["#FFFFFF"] * 3
        self.connect()
        self.event("PresetSelected", "Bambu Lab P2S Bridge", "printer")
        self.poll()
        self.assertEqual(self.selected(), [])
        result = run_on_worker(self.cap.run_sync)  # Run says what to do
        self.assertIn("AMS-Abgleich-Knopf", self.module.FilamentSync._window_payload(result, "de")["message"])

    def test_upgrade_by_itself_can_be_switched_off(self):
        self.cap.config = json.dumps({"bambu_filament_ids": ID_MAP_FILE, "upgrade_after_sync": False})
        self.settings = self.cap._settings()
        self.connect()
        self.event("PresetSelected", "Generic PCTG @BBL P2S", "filament")
        self.poll()
        self.assertEqual(self.selected(), [])
        run_on_worker(self.cap.run_sync)  # Run still does it
        self.assertEqual(len(self.selected()), 2)

    def test_a_host_that_refuses_the_plugins_thread_leaves_it_to_run(self):
        self.orca.refuse_threads.add("bruno-filament-sync")
        self.connect()
        self.event("PresetSelected", "Generic PCTG @BBL P2S", "filament")
        self.poll()
        self.assertEqual(self.selected(), [])
        self.assertEqual([n for n in self.notes() if "Run" in n], [self.module.text("de", "auto_blocked")])
        self.bundle.assigned[:] = list(self.NATIVE)
        self.event("NewProject")
        self.event("PresetSelected", "Generic PCTG @BBL P2S", "filament")
        self.poll()  # not tried again by itself
        self.assertEqual(len([n for n in self.notes() if "Run" in n]), 1)
        result = run_on_worker(self.cap.run_sync)  # on the Script worker it works
        self.assertEqual(self.selected(), [("begin_update", 1, "My PCTG"), ("begin_update", 3, "My PETG")])
        self.assertEqual([r.get("result") for r in result["rows"]], ["set", "left", "set", "left"])

    def test_problem_during_the_upgrade_is_reported(self):
        self.agent.connect_printer(self.params)  # no snapshot stored yet: the script fetches itself
        self.failure = self.module.BridgeError("refused", "the bridge refused the key (HTTP 401)", code=401)
        self.event("PresetSelected", "Generic PCTG @BBL P2S", "filament")
        self.poll()
        self.assertEqual(self.notes(), [self.module.text("de", "problem_refused", code=401)])


if __name__ == "__main__":
    unittest.main()
