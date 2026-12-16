"""Tests of the plug-in without OrcaSlicer: py -3 -m unittest -v (from spikes/orca-plugin, Python >= 3.12).

The plain functions are tested directly. The OrcaSlicer side runs against a small stub of the ``orca`` module
that records what the plug-in calls; the stub only knows the names the plug-in uses (OrcaSlicer 2.5.4 API).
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
# The OrcaSlicer side, against a stub of the orca module


class _FakePreset:
    def __init__(self, name, filament_id, filament_type, user=False, compatible=True, visible=True):
        self.name = name
        self._config = {"filament_id": filament_id, "filament_type": '"%s"' % filament_type}
        self._user = user
        self.is_compatible = compatible
        self.is_visible = visible
        self.is_default = False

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
        self.filaments = _FakeCollection(presets)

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

    orca.LifecycleEvent = LifecycleEvent
    orca.script = types.SimpleNamespace(ScriptPluginCapabilityBase=Base)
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
        self.cap.config = json.dumps({"bridge_url": "http://bridge:8790", "key": "k"})

    def test_registration_asks_for_threads(self):
        self.module.BonzaiFilamentSyncPackage().register_capabilities()
        self.assertIn(("request_permissions", {"threading": True}), self.calls)
        self.assertIn(("register_capability", "FilamentSync"), self.calls)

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


if __name__ == "__main__":
    unittest.main()
