import json
from pathlib import Path
import tempfile
import unittest

from counter_period_audit import make_plan
from counter_period_audit_test import dataset
from counter_period_report import build_report, machine_order


class EvidenceReportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="site2-evidence-test-")
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)
        data = dataset()
        data["site_rows"] = [{"revenue": "3250", "cash": "3050", "cashless": "200"}]
        plan = make_plan(data)
        self.write("snapshot.json", data)
        self.write("plan.json", plan)
        self.write("ivend-final.json", {"source_payments": 2, "rows": [
            {"placement_id": 1, "source_closed_cashless": "200", "source_open_cashless": "0"}]})
        self.write("live-check-final.json", {"live": {"revenue": "3250"}, "machines_without_closed_november": []})
        self.write("visual-reviews.json", {})
        self.ocr = [{**job, "games": int(job["entered_games"]), "status": "MATCH"} for job in plan["jobs"]]
        self.save_ocr()

    def write(self, name, data):
        (self.path / name).write_text(json.dumps(data))

    def save_ocr(self):
        (self.path / "ocr.jsonl").write_text("".join(json.dumps(x) + "\n" for x in self.ocr))

    def test_complete_matching_evidence_has_exact_total(self):
        report = build_report(self.path)
        self.assertTrue(report["all_photos_confirmed"])
        self.assertEqual(report["photo_total"], "3250.00")
        self.assertEqual(report["statuses"], {"OK": 1})

    def test_unreviewed_model_mismatch_cannot_certify_revenue(self):
        self.ocr[-1].update(games=999999, status="MISMATCH")
        self.save_ocr()
        report = build_report(self.path)
        self.assertIsNone(report["photo_total"])
        self.assertIsNone(report["rows"][0]["ocr_revenue"])
        self.assertEqual(report["statuses"], {"UNCONFIRMED": 1})

    def test_explicit_unreadable_review_overrides_automatic_match(self):
        self.write("visual-reviews.json", {"3": {"games": None, "status": "UNREADABLE"}})
        report = build_report(self.path)
        self.assertFalse(report["all_photos_confirmed"])
        self.assertIsNone(report["rows"][0]["end_photo"])

    def test_reviewed_difference_keeps_entry_and_recognition_separate(self):
        self.write("visual-reviews.json", {"3": {"games": 432, "status": "MISMATCH_REVIEWED"}})
        report = build_report(self.path)
        row = report["rows"][0]
        self.assertEqual(row["end_recorded"], "430")
        self.assertEqual(row["end_photo"], 432)
        self.assertEqual(row["delta"], "20.00")
        self.assertEqual(row["status"], "DIFFERENCE")

    def test_machine_identifiers_include_hyphenated_and_non_numeric_labels(self):
        self.assertEqual(sorted(["X", "13-2", "2", "13", "14"], key=machine_order),
                         ["2", "13", "13-2", "14", "X"])


if __name__ == "__main__":
    unittest.main()
