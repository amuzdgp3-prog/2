import importlib.util
from pathlib import Path
import tempfile
import unittest

from latest_counter_report import assemble

spec = importlib.util.spec_from_file_location("latest_readings", Path(__file__).with_name("latest-counter-readings.py"))
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)


class LatestReadingTests(unittest.TestCase):
    def setUp(self):
        self.old = {"periods": [{"placement": {"machine_number": "A"}, "services": [
            {"id": 1, "placement_id": 1, "occurred_at": "2026-11-28T10:00:00Z", "game_counter": "100",
             "test_games": "2", "price_per_game_snapshot": "10", "counter_divisor_applied": "2"}]}],
            "jobs": [{"machine_number": "A", "roles": ["latest"], "address": "old address",
                      "photo_object_key": "services/old.jpg"}]}
        self.machine = {"machine_number": "A", "status": "ACTIVE", "address": "old address",
                        "placement_id": 1, "last_service_at": "2026-11-28T10:00:00.000Z",
                        "previous_game_counter": "100", "terminal_serial": "not-for-export"}

    def test_same_instant_reuses_endpoint_without_exporting_extra_fields(self):
        row = api.select_latest([self.machine], [], self.old)[0]
        self.assertFalse(row["changed_since_previous_cutoff"])
        self.assertEqual(row["service_id"], 1)
        self.assertEqual(row["photo_object_key"], "services/old.jpg")
        self.assertNotIn("terminal_serial", row)

    def test_changed_counter_cannot_reuse_old_photo_as_new_evidence(self):
        self.machine["previous_game_counter"] = "101"
        row = api.select_latest([self.machine], [], self.old)[0]
        self.assertTrue(row["changed_since_previous_cutoff"])
        self.assertIsNone(row["photo_object_key"])

    def test_endpoint_absent_from_prior_audit_is_not_called_new(self):
        row = api.select_latest([self.machine], [], {"periods": [], "jobs": []})[0]
        self.assertIsNone(row["changed_since_previous_cutoff"])

    def test_current_address_does_not_replace_the_address_of_the_old_reading(self):
        self.machine.update(address="new address", placement_id=2)
        row = api.select_latest([self.machine], [], self.old)[0]
        self.assertEqual(row["address"], "old address")
        self.assertEqual(row["placement_id"], 1)
        self.assertEqual(row["current_address"], "new address")

    def test_later_api_page_cannot_substitute_a_counter_changed_after_catalog_read(self):
        self.machine.update(last_service_at="2026-11-30T12:00:00Z", previous_game_counter="125")
        one = {**self.old["periods"][0]["services"][0], "machine_number": "A", "id": 2,
               "occurred_at": self.machine["last_service_at"], "game_counter": "125", "address": "old address",
               "photo_object_key": "services/new.jpg"}
        later = {**one, "id": 3, "game_counter": "126"}
        row = api.select_latest([self.machine], [one, later], self.old)[0]
        self.assertEqual(row["service_id"], 2)

    def test_missing_counter_photo_is_not_filled_without_owner_decision(self):
        row = api.select_latest([self.machine], [], self.old)[0]
        latest = {"metadata": {"date": "2026-11-30"}, "rows": [row]}
        raw = [{"service_id": 1, "status": "UNREADABLE", "games": None}]
        report = assemble(latest, [], raw, {})
        self.assertEqual(report["statuses"], {"UNCONFIRMED": 1})
        self.assertFalse(report["all_values_resolved"])
        approved = assemble(latest, [], raw, {"1": {"games": 100, "evidence_source": "owner_accepted_entry"}})
        self.assertEqual(approved["statuses"], {"ACCEPTED_ENTRY": 1})
        self.assertIsNone(approved["rows"][0]["photo_games"])
        self.assertEqual(approved["rows"][0]["used_games"], "100")

    def test_without_current_placement_is_archived_and_not_counted_in_fleet(self):
        self.machine.update(placement_id=None, address=None)
        row = api.select_latest([self.machine], [], self.old)[0]
        report = assemble({"metadata": {"date": "2026-11-30"}, "rows": [row]}, [], [], {})
        self.assertEqual(report["rows"], [])
        self.assertEqual(len(report["archived_without_current_placement"]), 1)

    def test_env_values_are_data_without_shell_expansion(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "fixture.env"
            path.write_text('ADMIN_LOGIN="fixture-$()-value"\nUNRELATED=ignored\n')
            self.assertEqual(api.settings(path, {"ADMIN_LOGIN"}), {"ADMIN_LOGIN": "fixture-$()-value"})


if __name__ == "__main__":
    unittest.main()
