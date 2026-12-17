"""Tests of the plug-in without OrcaSlicer: py -3 -m unittest -v (from spikes/orca-plugin, Python >= 3.12).

The plain functions are tested directly. The OrcaSlicer side runs against a small stub of the ``orca`` module
that records what the plug-in calls; the stub only knows the names the plug-in uses (OrcaSlicer 2.5.4 API),
including orca.printer_agent for the printer agent of spike E2.
"""

import enum
import http.server
import importlib.util
import json
import logging
import os
import sys
import threading
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import bonzai_filament_sync as sync  # noqa: E402

# Only warnings in the test output; set to INFO to see what the plug-in logs.
logging.getLogger("bonzai_filament_sync").setLevel(logging.WARNING)

SNAPSHOT_FILE = os.path.join(HERE, "fixtures", "p2s-snapshot.json")


def load_snapshot():
    with open(SNAPSHOT_FILE, encoding="utf-8") as f:
        return json.load(f)


P = sync.make_preset
CATALOG = [
    P("Generic PCTG @BBL P2S", "GFG97", "PCTG"),
    P("Generic TPU for AMS @BBL P2S", "GFU98", "TPU"),
    P("Generic TPU @BBL P2S", "GFU99", "TPU"),
    P("Bambu PETG HF @BBL P2S", "GFG02", "PETG"),
    P("Some PETG @BBL P2S", "GFG03", "PETG"),
    P("My PETG", "GFG03", "PETG", user=True),
    P("Generic PETG @BBL P2S", "GFG99", "PETG"),
    P("Generic PPA-CF @BBL P2S", "GFN97", "PPA-CF", visible=False),
    P("Generic PLA @BBL X1C", "GFL99", "PLA", compatible=False),
    P("Generic PLA @BBL P2S", "GFL99", "PLA"),
]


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

    def test_snapshot_of_the_bridge_without_proposed_fields(self):
        snapshot = load_snapshot()
        for tray in snapshot["ams"][0]["trays"]:
            tray.pop("filament_id")
            tray.pop("slicer_preset")
        spools = sync.spools_from_snapshot(snapshot, include_external=False)
        self.assertEqual([s["filament_id"] for s in spools], [None, None, None])
        self.assertEqual([s["material"] for s in spools], ["PCTG", "TPU-AMS", "PETG"])

    def test_bad_snapshots(self):
        with self.assertRaises(sync.BridgeError):
            sync.spools_from_snapshot([])
        with self.assertRaises(sync.BridgeError):
            sync.spools_from_snapshot({"schema_version": 1})
        with self.assertLogs("bonzai_filament_sync", "WARNING"):
            self.assertEqual(sync.spools_from_snapshot({"schema_version": 2, "ams": []}), [])

    def test_signature_follows_the_ams(self):
        snapshot = load_snapshot()
        first = sync.spools_signature(sync.spools_from_snapshot(snapshot))
        self.assertEqual(first, sync.spools_signature(sync.spools_from_snapshot(load_snapshot())))
        snapshot["ams"][0]["trays"][3]["color_hex"] = "#FF0000FF"
        self.assertNotEqual(first, sync.spools_signature(sync.spools_from_snapshot(snapshot)))
        snapshot = load_snapshot()
        snapshot["ams"][0]["trays"][1].update(present=True, material="PLA")
        self.assertNotEqual(first, sync.spools_signature(sync.spools_from_snapshot(snapshot)))

    def test_generated_at_does_not_change_the_signature(self):
        snapshot = load_snapshot()
        first = sync.spools_signature(sync.spools_from_snapshot(snapshot))
        snapshot["generated_at"] = "2030-01-01T00:00:00Z"
        snapshot["ams"][0]["humidity_percent"] = 55
        self.assertEqual(first, sync.spools_signature(sync.spools_from_snapshot(snapshot)))


class SettingsTest(unittest.TestCase):
    def test_defaults(self):
        settings = sync.effective_settings("")
        self.assertEqual(settings["bridge_url"], "")
        self.assertEqual(settings["poll_seconds"], 5)
        self.assertEqual(settings["printer_preset_match"], "Bridge")
        self.assertTrue(settings["include_external_spool"])

    def test_stored_values_and_bad_values(self):
        stored = json.dumps(
            {"bridge_url": " server:8790/ ", "key": "abc", "poll_seconds": "0.5", "include_external_spool": "no"}
        )
        settings = sync.effective_settings(stored)
        self.assertEqual(settings["bridge_url"], "http://server:8790")
        self.assertEqual(settings["key"], "abc")
        self.assertEqual(settings["poll_seconds"], sync.MIN_POLL_SECONDS)
        self.assertTrue(settings["include_external_spool"])
        self.assertEqual(sync.effective_settings("{not json")["poll_seconds"], 5)
        self.assertEqual(sync.effective_settings({"poll_seconds": "x"})["poll_seconds"], 5)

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


class ConfigStringsTest(unittest.TestCase):
    def test_forms(self):
        self.assertEqual(sync.parse_config_strings(None), [])
        self.assertEqual(sync.parse_config_strings(""), [])
        self.assertEqual(sync.parse_config_strings("PLA"), ["PLA"])
        self.assertEqual(sync.parse_config_strings("PLA;PETG"), ["PLA", "PETG"])
        self.assertEqual(sync.parse_config_strings('"Bambu PLA @BBL P2S";"x;y"'), ["Bambu PLA @BBL P2S", "x;y"])
        self.assertEqual(sync.parse_config_strings(r'"a \"b\""'), ['a "b"'])
        self.assertEqual(sync.first_config_string('"GFG97"'), "GFG97")


def spool(**fields):
    base = {"position": "A1", "material": None, "filament_id": None, "slicer_preset": None, "color": None}
    base.update(fields)
    return base


class ChoosePresetTest(unittest.TestCase):
    def test_rule_1_preset_named_by_the_bridge(self):
        name, rule, _ = sync.choose_preset(spool(slicer_preset="My PETG", filament_id="GFG97"), CATALOG)
        self.assertEqual((name, rule), ("My PETG", "slicer_preset"))

    def test_rule_1_falls_through_when_the_preset_is_missing(self):
        name, rule, _ = sync.choose_preset(spool(slicer_preset="Gone", filament_id="GFG97"), CATALOG)
        self.assertEqual((name, rule), ("Generic PCTG @BBL P2S", "filament_id"))
        _, _, reason = sync.choose_preset(spool(slicer_preset="Gone"), CATALOG)
        self.assertIn("does not exist", reason)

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


class ChangeTrackerTest(unittest.TestCase):
    def test_applies_on_start_then_only_on_change(self):
        tracker = sync.ChangeTracker(apply_on_start=True)
        self.assertTrue(tracker.should_apply("a"))
        tracker.applied("a")
        self.assertFalse(tracker.should_apply("a"))
        self.assertTrue(tracker.should_apply("b"))
        self.assertTrue(tracker.should_apply("a", force=True))

    def test_baseline_without_applying(self):
        tracker = sync.ChangeTracker(apply_on_start=False)
        self.assertFalse(tracker.should_apply("a"))
        self.assertFalse(tracker.should_apply("a"))
        self.assertTrue(tracker.should_apply("b"))
        tracker.applied("b")
        tracker.take_baseline_next()  # a project was opened
        self.assertFalse(tracker.should_apply("c"))
        self.assertFalse(tracker.should_apply("c"))
        self.assertTrue(tracker.should_apply("d"))


class _Handler(http.server.BaseHTTPRequestHandler):
    seen = []
    body = b"{}"
    status = 200

    def do_GET(self):  # noqa: N802
        type(self).seen.append((self.path, self.headers.get("Authorization")))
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

    def test_sends_the_bearer_token(self):
        snapshot = sync.fetch_snapshot(self.url, "k3y")
        self.assertEqual(snapshot["schema_version"], 1)
        self.assertEqual(_Handler.seen, [("/api/printer", "Bearer k3y")])

    def test_refused_key(self):
        _Handler.status = 401
        with self.assertRaisesRegex(sync.BridgeError, "refused the key"):
            sync.fetch_snapshot(self.url, "nope")

    def test_not_json(self):
        _Handler.body = b"<html>"
        with self.assertRaisesRegex(sync.BridgeError, "JSON"):
            sync.fetch_snapshot(self.url, "")

    def test_unreachable_and_unset(self):
        with self.assertRaisesRegex(sync.BridgeError, "cannot reach"):
            sync.fetch_snapshot("http://127.0.0.1:1", "", timeout=1)
        with self.assertRaisesRegex(sync.BridgeError, "no bridge URL"):
            sync.fetch_snapshot("", "")


# ---------------------------------------------------------------------------------------------------------
# Spike E2: OrcaSlicer's Bambu catalog map, the upgrade after OrcaSlicer's own sync, the agent's messages

ID_MAP_FILE = os.path.join(HERE, "fixtures", "bambu-filament-ids.json")
ID_MAP = {"GFG97": "OFtest001", "GFU98": "OFtest002", "GFN97": "OFtest003"}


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
        actions = [(r["slot_number"], r["action"], r["wanted"]) for r in plan["rows"]]
        self.assertEqual(
            actions,
            # A4 PETG GFG03 has no row in the map: OrcaSlicer fell back to Generic PETG (its own pick), and
            # the user's preset with Bambu's id GFG03 takes the slot.
            [(1, "select", "My PCTG"), (2, "leave", None), (3, "select", "My PETG"), (4, "leave", None)],
        )
        self.assertEqual(plan["rows"][1]["reason"], "already the best preset")

    def test_no_user_preset_leaves_orcaslicers_pick(self):
        catalog = [p for p in self.CATALOG if not p["user"]]
        plan = sync.plan_upgrade(self.spools, catalog, list(self.NATIVE), self.COLOURS, ID_MAP)
        self.assertEqual([r["action"] for r in plan["rows"]], ["leave"] * 4)

    def test_a_slot_changed_by_hand_is_left(self):
        assigned = list(self.NATIVE)
        assigned[0] = "Hand-picked PLA"
        plan = sync.plan_upgrade(self.spools, self.CATALOG, assigned, self.COLOURS, ID_MAP)
        self.assertEqual(plan["rows"][0]["action"], "leave")
        self.assertIn("left as chosen", plan["rows"][0]["reason"])
        assigned[0], assigned[2] = "My PCTG", "My PETG"  # already upgraded: idempotent
        plan = sync.plan_upgrade(self.spools, self.CATALOG, assigned, self.COLOURS, ID_MAP)
        self.assertEqual([r["action"] for r in plan["rows"]], ["leave"] * 4)

    def test_slicer_preset_wins(self):
        self.spools[1]["slicer_preset"] = "Generic PCTG @BBL P2S"
        plan = sync.plan_upgrade(self.spools, self.CATALOG, list(self.NATIVE), self.COLOURS, ID_MAP)
        self.assertEqual((plan["rows"][1]["action"], plan["rows"][1]["rule"]), ("select", "slicer_preset"))

    def test_waits_until_the_slots_line_up(self):
        plan = sync.plan_upgrade(self.spools, self.CATALOG, self.NATIVE[:3], self.COLOURS, ID_MAP)
        self.assertFalse(plan["aligned"])
        self.assertIn("3 filament slot(s), the AMS 4", plan["reason"])
        colours = list(self.COLOURS)
        colours[2] = "#FF0000"
        plan = sync.plan_upgrade(self.spools, self.CATALOG, list(self.NATIVE), colours, ID_MAP)
        self.assertFalse(plan["aligned"])
        self.assertIn("slot 3", plan["reason"])
        plan = sync.plan_upgrade(self.spools, self.CATALOG, list(self.NATIVE), None, ID_MAP)
        self.assertTrue(plan["aligned"])  # colours unknown: not checked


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

    def test_shared_snapshot_ages(self):
        shared = sync.SharedState()
        self.assertFalse(shared.agent_live())
        shared.set_agent_device("bridge:8790")
        self.assertTrue(shared.agent_live())
        shared.store_snapshot({"a": 1}, now=100.0)
        self.assertEqual(shared.recent_snapshot(10, now=105.0), {"a": 1})
        self.assertIsNone(shared.recent_snapshot(10, now=111.0))


# ---------------------------------------------------------------------------------------------------------
# The OrcaSlicer side, against a stub of the orca module


class _FakePreset:
    def __init__(self, name, filament_id, filament_type, user=False, compatible=True, visible=True):
        self.name = name
        self._config = {"filament_id": filament_id, "filament_type": '"%s"' % filament_type}
        self._user = user
        self.is_compatible = compatible
        self.is_visible = visible
        self.is_default = False
        self.is_system = not user

    def is_user(self):
        return self._user

    def config_value(self, key):
        return self._config.get(key)


class _FakeCollection:
    def __init__(self, presets):
        self._presets = presets

    def size(self):
        return len(self._presets)

    def preset(self, index):
        return self._presets[index]


class _FakeBundle:
    def __init__(self, printer, assigned, presets):
        self._printer = types.SimpleNamespace(name=printer)
        self.assigned = assigned
        self.colours = ["#FFFFFF"] * len(assigned)
        self.filaments = _FakeCollection(presets)

    def full_config_value(self, key):
        # Serialized like OrcaSlicer's config: quoted items separated by ';'.
        return ";".join('"%s"' % c for c in self.colours) if key == "filament_colour" else None

    def current_printer_preset(self):
        return self._printer

    def current_filament_preset_names(self):
        return list(self.assigned)


def make_orca_stub(bundle, ui_thread):
    """A stand-in for the orca module with the 2.5.4 names the plug-in uses; records the calls."""
    calls = []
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
    return orca, calls


def load_plugin_with(orca_stub):
    sys.modules["orca"] = orca_stub
    try:
        spec = importlib.util.spec_from_file_location("bonzai_with_orca", os.path.join(HERE, "bonzai_filament_sync.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        del sys.modules["orca"]


class OrcaSideTest(unittest.TestCase):
    def setUp(self):
        presets = [
            _FakePreset("Generic PCTG @BBL P2S", "GFG97", "PCTG"),
            _FakePreset("Generic TPU for AMS @BBL P2S", "GFU98", "TPU"),
            _FakePreset("My PETG", "GFG03", "PETG", user=True),
            _FakePreset("Generic PLA @BBL P2S", "GFL99", "PLA"),
        ]
        self.bundle = _FakeBundle("Bambu Lab P2S Bridge", ["Generic PLA @BBL P2S"] * 3, presets)
        self.orca, self.calls = make_orca_stub(self.bundle, threading.get_ident())
        self.module = load_plugin_with(self.orca)
        self.cap = self.module.FilamentSync()
        self.snapshot = load_snapshot()
        self.module.fetch_snapshot = lambda url, key, timeout=3: self.snapshot
        # The id map from the fixture, so the run does not depend on an installed OrcaSlicer.
        self.cap.config = json.dumps({"bridge_url": "http://bridge:8790", "key": "k", "bambu_filament_ids": ID_MAP_FILE})

    def test_registration_asks_for_threads(self):
        self.module.BonzaiFilamentSyncPackage().register_capabilities()
        self.assertIn(("request_permissions", {"threading": True}), self.calls)
        self.assertIn(("register_capability", "FilamentSync"), self.calls)
        self.assertIn(("register_capability", "BridgeAgent"), self.calls)

    def test_view_is_read_only_on_the_ui_thread(self):
        worker = threading.Thread(target=self.cap._refresh_view, args=("worker",))
        worker.start()
        worker.join()
        self.assertIsNone(self.cap._view)
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.ObjectAdded, types.SimpleNamespace(name="", msg=""))
        self.assertEqual(self.cap._view["printer"], "Bambu Lab P2S Bridge")
        self.assertEqual(len(self.cap._view["catalog"]), 4)
        self.assertEqual(self.cap._view["catalog"][1]["filament_type"], "TPU")
        self.assertEqual(self.cap._lang, "de")

    def run_on_worker(self, fn, *args):
        box = {}

        def target():
            try:
                box["result"] = fn(*args)
            except Exception as error:  # surfaced by the assertions
                box["error"] = error

        worker = threading.Thread(target=target)
        worker.start()
        worker.join(10)
        if "error" in box:
            raise box["error"]
        return box.get("result")

    def test_poll_applies_once_and_then_only_on_change(self):
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.ObjectAdded, types.SimpleNamespace(name="", msg=""))
        settings = self.cap._settings()
        self.run_on_worker(self.cap._poll_once, settings)
        selected = [c for c in self.calls if c[0] == "begin_update"]
        self.assertEqual(
            selected,
            [
                ("begin_update", 1, "Generic PCTG @BBL P2S"),
                ("begin_update", 2, "Generic TPU for AMS @BBL P2S"),
                ("begin_update", 3, "My PETG"),
            ],
        )
        notes = [c for c in self.calls if c[0] == "notify"]
        self.assertTrue(any("Filamentliste" in c[2] for c in notes))
        self.assertTrue(any("mit + hinzufügen" in c[2] for c in notes))  # 4 spools, 3 slots

        self.calls.clear()
        self.run_on_worker(self.cap._poll_once, settings)
        self.assertEqual([c for c in self.calls if c[0] == "begin_update"], [])

        self.snapshot["ams"][0]["trays"][0]["filament_id"] = "GFL99"
        self.run_on_worker(self.cap._poll_once, settings)
        self.assertEqual(
            [c for c in self.calls if c[0] == "begin_update"][0], ("begin_update", 1, "Generic PLA @BBL P2S")
        )

    def test_opened_project_keeps_its_list(self):
        events = self.orca.LifecycleEvent
        self.cap.on_lifecycle_event(events.ObjectAdded, types.SimpleNamespace(name="", msg=""))
        settings = self.cap._settings()
        self.run_on_worker(self.cap._poll_once, settings)
        self.calls.clear()
        self.cap.on_lifecycle_event(events.ProjectOpened, types.SimpleNamespace(name="", msg=""))
        self.snapshot["ams"][0]["trays"][0]["filament_id"] = "GFL99"
        self.run_on_worker(self.cap._poll_once, settings)
        self.assertEqual([c for c in self.calls if c[0] == "begin_update"], [])

    def test_project_opened_before_the_first_poll(self):
        events = self.orca.LifecycleEvent
        self.cap.on_lifecycle_event(events.ProjectOpened, types.SimpleNamespace(name="", msg=""))
        self.run_on_worker(self.cap._poll_once, self.cap._settings())
        self.assertEqual([c for c in self.calls if c[0] == "begin_update"], [])

    def test_printer_preset_selected_forces_a_sync(self):
        events = self.orca.LifecycleEvent
        self.cap._start_poller = lambda: None
        self.cap.on_lifecycle_event(events.ObjectAdded, types.SimpleNamespace(name="", msg=""))
        settings = self.cap._settings()
        self.run_on_worker(self.cap._poll_once, settings)
        self.calls.clear()
        self.cap.on_lifecycle_event(events.PresetSelected, types.SimpleNamespace(name="Bambu Lab P2S Bridge", msg="printer"))
        self.run_on_worker(self.cap._poll_once, settings)
        self.assertEqual(len([c for c in self.calls if c[0] == "begin_update"]), 3)

    def test_other_printer_preset_is_left_alone(self):
        self.bundle._printer.name = "Bambu Lab P2S 0.4 nozzle"
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.ObjectAdded, types.SimpleNamespace(name="", msg=""))
        self.run_on_worker(self.cap._poll_once, self.cap._settings())
        self.assertEqual([c for c in self.calls if c[0] == "begin_update"], [])
        with self.assertRaisesRegex(self.module.BridgeError, "does not contain"):
            self.run_on_worker(self.cap.sync)

    def test_run_reports_errors_per_slot(self):
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.ObjectAdded, types.SimpleNamespace(name="", msg=""))
        self.bundle.filaments._presets[0].name = "Forbidden"
        self.cap._view = None
        self.cap.on_lifecycle_event(self.orca.LifecycleEvent.ObjectAdded, types.SimpleNamespace(name="", msg=""))
        result = self.run_on_worker(self.cap.sync)
        self.assertEqual(result["rows"][0]["result"], "error")
        self.assertIn("not offered", result["rows"][0]["reason"])
        self.assertEqual(result["rows"][1]["result"], "set")
        payload = self.module.FilamentSync._window_payload(result, "de")
        self.assertEqual(payload["rows"][0]["ams"], "A1")
        self.assertIn("hinzufügen", payload["message"])

    def test_no_view_yet(self):
        self.run_on_worker(self.cap._poll_once, self.cap._settings())
        self.assertEqual([c for c in self.calls if c[0] == "begin_update"], [])


class AgentSideTest(unittest.TestCase):
    """The printer agent and the script capability together (spike E2), against the orca stub."""

    def setUp(self):
        presets = [
            _FakePreset("Generic PCTG @BBL P2S", "OFtest001", "PCTG"),
            _FakePreset("My PCTG", "OFtest001", "PCTG", user=True),
            _FakePreset("Generic TPU for AMS @BBL P2S", "OFtest002", "TPU"),
            _FakePreset("Generic PETG @BBL P2S", "GFG99", "PETG"),
            _FakePreset("Generic PPA-CF @BBL P2S", "OFtest003", "PPA-CF"),
            _FakePreset("Hand-picked PLA", "GFL99", "PLA", user=True),
        ]
        native = ["Generic PCTG @BBL P2S", "Generic TPU for AMS @BBL P2S", "Generic PETG @BBL P2S", "Generic PPA-CF @BBL P2S"]
        self.bundle = _FakeBundle("Bambu Lab P2S Bridge", native, presets)
        self.bundle.colours = ["#161616", "#161616", "#FFFFFF", "#161616"]
        self.orca, self.calls = make_orca_stub(self.bundle, threading.get_ident())
        self.module = load_plugin_with(self.orca)
        self.snapshot = load_snapshot()
        self.fetches = 0

        def fetch(url, key, timeout=3):
            self.fetches += 1
            return self.snapshot

        self.module.fetch_snapshot = fetch
        self.cap = self.module.FilamentSync()
        self.cap.config = json.dumps(
            {"bridge_url": "http://bridge:8790", "key": "k", "bambu_filament_ids": ID_MAP_FILE}
        )
        self.cap._start_poller = lambda: None
        self.agent = self.module.BridgeAgent()
        self.agent._start_thread = lambda: None
        self.sent = []
        self.agent.set_on_local_connect_fn(lambda state, dev_id, msg: self.sent.append(("connect", state, dev_id, msg)))
        self.agent.set_on_local_message_fn(lambda dev_id, msg: self.sent.append(("message", dev_id, json.loads(msg))))
        self.agent.set_on_ssdp_msg_fn(lambda msg: self.sent.append(("ssdp", json.loads(msg))))
        self.settings = self.cap._settings()

    def messages(self, section):
        return [m[2][section] for m in self.sent if m[0] == "message" and section in m[2]]

    def test_identity(self):
        info = self.agent.get_agent_info()
        self.assertEqual((info.id, info.name), ("bonzai-bridge", "Bonzai Bridge"))
        self.assertIs(self.agent.get_filament_sync_mode(), self.orca.printer_agent.FilamentSyncMode.Subscription)
        self.assertEqual(self.agent.get_default_config(), {})
        self.assertEqual(self.agent._settings()["bridge_url"], "http://bridge:8790")  # the script's config

    def test_connect_then_status_on_change_and_on_request(self):
        params = types.SimpleNamespace(dev_id="bridge:8787", host="bridge", port="8787")
        self.assertEqual(self.agent.connect_printer(params), 0)
        self.assertTrue(self.module.SHARED.agent_live())
        self.agent._tick(self.settings, now=1000.0)
        self.assertEqual(self.sent[0], ("connect", 0, "bridge:8787", ""))
        status = self.messages("print")
        self.assertEqual(len(status), 1)
        self.assertEqual(status[0]["ams"]["ams"][0]["tray"][0]["tray_info_idx"], "OFtest001")  # map from the config
        self.assertEqual(self.sent[1][1], "bridge:8787")

        # OrcaSlicer asks for pushall and the version after the connect.
        self.assertEqual(self.agent.send_message_to_printer("bridge:8787", '{"pushing": {"command": "pushall"}}', 0, 0), 0)
        self.agent.send_message_to_printer("bridge:8787", '{"info": {"command": "get_version", "sequence_id": "9"}}', 0, 0)
        self.agent._tick(self.settings, now=1001.0)
        self.assertEqual(len(self.messages("print")), 2)
        self.assertEqual(self.messages("info")[0]["sequence_id"], "9")
        self.assertEqual([m for m in self.sent if m[0] == "connect"], [self.sent[0]])  # reported once

        self.agent._tick(self.settings, now=1002.0)  # nothing changed, nothing asked
        self.assertEqual(len(self.messages("print")), 2)
        self.snapshot["ams"][0]["trays"][1].update(present=True, material="PLA", color_hex="#FF0000FF", filament_id="GFL99")
        self.agent._tick(self.settings, now=1003.0)
        self.assertEqual(len(self.messages("print")), 3)
        self.assertEqual(self.messages("print")[-1]["ams"]["tray_exist_bits"], "f")
        self.agent._tick(self.settings, now=1003.0 + self.module.KEEPALIVE_SECONDS)  # keep-alive
        self.assertEqual(len(self.messages("print")), 4)

    def test_other_commands_are_accepted_and_printing_is_refused(self):
        self.assertEqual(self.agent.send_message_to_printer("d", '{"print": {"command": "gcode_line"}}', 0, 0), 0)
        self.assertEqual(self.agent.send_message("d", '{"system": {"command": "get_access_code"}}', 0, 0), 0)
        with self.assertLogs("bonzai_filament_sync", "WARNING"):
            self.assertEqual(self.agent.start_local_print(None, None, None), self.module.NETWORK_CMD_NOT_SUPPORTED)
        self.assertEqual(self.agent.check_cert(), 0)

    def test_disconnect_stops_the_messages(self):
        self.agent.connect_printer(types.SimpleNamespace(dev_id="bridge:8787"))
        self.agent._tick(self.settings, now=1000.0)
        count = len(self.sent)
        self.assertEqual(self.agent.disconnect_printer(), 0)
        self.assertFalse(self.module.SHARED.agent_live())
        self.agent._tick(self.settings, now=2000.0)
        self.assertEqual(len(self.sent), count)
        self.agent.set_on_local_message_fn(None)  # OrcaSlicer removes its callbacks with None
        self.agent.connect_printer(types.SimpleNamespace(dev_id="bridge:8787"))
        self.agent._tick(self.settings, now=3000.0)
        self.assertEqual(len(self.messages("print")), 1)

    def test_announces_the_bridge_while_nothing_is_connected(self):
        self.agent.start_discovery(True, False)
        self.agent._tick(self.settings, now=1000.0)
        self.agent._tick(self.settings, now=1001.0)  # not again so soon
        ssdp = [m[1] for m in self.sent if m[0] == "ssdp"]
        self.assertEqual(len(ssdp), 1)
        self.assertEqual((ssdp[0]["dev_id"], ssdp[0]["dev_type"]), ("bridge:8790", "N7"))
        self.agent.start_discovery(False, False)
        self.agent._tick(self.settings, now=2000.0)
        self.assertEqual(len([m for m in self.sent if m[0] == "ssdp"]), 1)

    def test_unload_clears_everything(self):
        self.agent.connect_printer(types.SimpleNamespace(dev_id="bridge:8787"))
        self.agent.on_unload()
        self.assertFalse(self.module.SHARED.agent_live())
        self.assertTrue(self.agent._stop.is_set())

    def run_on_worker(self, fn, *args):
        return OrcaSideTest.run_on_worker(self, fn, *args)

    def selected(self):
        return [c for c in self.calls if c[0] == "begin_update"]

    def test_script_upgrades_after_orcaslicers_sync(self):
        events = self.orca.LifecycleEvent
        self.agent.connect_printer(types.SimpleNamespace(dev_id="bridge:8787"))
        self.agent._tick(self.settings, now=1000.0)  # stores the snapshot the script reuses
        fetches = self.fetches
        # OrcaSlicer's sync ends with selecting slot 1's preset in the filament tab.
        self.cap.on_lifecycle_event(events.PresetSelected, types.SimpleNamespace(name="Generic PCTG @BBL P2S", msg="filament"))
        self.run_on_worker(self.cap._poll_once, self.settings)
        self.assertEqual(self.selected(), [("begin_update", 1, "My PCTG")])
        self.assertEqual(self.fetches, fetches)  # the agent's snapshot was fresh
        self.assertTrue(any("eigenes Filament-Profil" in c[2] for c in self.calls if c[0] == "notify"))

        # The view is stale after our own selection: nothing happens until OrcaSlicer reports it.
        self.calls.clear()
        self.run_on_worker(self.cap._poll_once, self.settings)
        self.assertEqual(self.selected(), [])
        self.cap.on_lifecycle_event(events.ObjectAdded, types.SimpleNamespace(name="", msg=""))
        self.run_on_worker(self.cap._poll_once, self.settings)
        self.assertEqual(self.selected(), [])  # idempotent: slot 1 already holds the user's preset

    def test_script_does_not_sync_on_its_own_while_the_agent_is_live(self):
        events = self.orca.LifecycleEvent
        self.bundle.assigned[:] = ["Hand-picked PLA"] * 3  # before OrcaSlicer's sync: wrong count
        self.bundle.colours = ["#FFFFFF"] * 3
        self.agent.connect_printer(types.SimpleNamespace(dev_id="bridge:8787"))
        self.cap.on_lifecycle_event(events.PresetSelected, types.SimpleNamespace(name="Bambu Lab P2S Bridge", msg="printer"))
        self.run_on_worker(self.cap._poll_once, self.settings)
        self.assertEqual(self.selected(), [])
        # Without the agent the same poll syncs as in spike E.
        self.agent.disconnect_printer()
        self.cap._request("test")
        self.run_on_worker(self.cap._poll_once, self.settings)
        self.assertEqual(len(self.selected()), 3)

    def test_slot_changed_by_hand_survives(self):
        events = self.orca.LifecycleEvent
        self.bundle.assigned[0] = "Hand-picked PLA"
        self.agent.connect_printer(types.SimpleNamespace(dev_id="bridge:8787"))
        self.cap.on_lifecycle_event(events.PresetSelected, types.SimpleNamespace(name="Hand-picked PLA", msg="filament"))
        self.run_on_worker(self.cap._poll_once, self.settings)
        self.assertEqual(self.selected(), [])


if __name__ == "__main__":
    unittest.main()
