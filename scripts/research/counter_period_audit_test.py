import copy
from decimal import Decimal
import unittest

from counter_period_audit import calculate, make_plan


def service(identifier, day, counter, tests, price, divisor, games, revenue, placement=1):
    return {"id": identifier, "placement_id": placement, "machine_number": "X",
            "service_date": day, "occurred_at": day + "T12:00:00Z", "game_counter": str(counter),
            "test_games": str(tests), "price_per_game_snapshot": str(price),
            "counter_divisor_applied": str(divisor), "new_games": str(games), "revenue": str(revenue),
            "cashless_amount": "100.00", "photo_object_key": f"services/{identifier}.jpg"}


def dataset():
    return {"metadata": {"cutoff": "2026-11-30T08:16:01.423Z", "month_start": "2026-11-01",
                         "through_date": "2026-11-30"},
            "placements": [{"id": 1, "machine_number": "X", "address": "fixture",
                            "initial_game_counter": "0", "started_at": "2026-01-01T00:00:00Z"}],
            "services": [service(1, "2026-10-31", 100, 0, 10, 1, 100, 1000),
                         service(2, "2026-11-05", 210, 1, 10, 1, 109, 1090),
                         service(3, "2026-11-10", 430, 2, 20, 2, 108, 2160)]}


class CounterAuditTests(unittest.TestCase):
    def test_october_predecessor_is_baseline_not_first_november_visit(self):
        plan = make_plan(dataset())
        self.assertEqual(plan["periods"][0]["baseline"]["id"], 1)
        self.assertEqual([j["service_id"] for j in plan["jobs"]], [1, 2, 3])
        self.assertEqual(plan["jobs"][1]["roles"], ["price_or_divisor_boundary"])

    def test_tests_are_subtracted_after_division_and_prices_are_historical(self):
        row = calculate(make_plan(dataset()))["rows"][0]
        self.assertEqual(Decimal(row["calculated_games"]), Decimal(217))
        self.assertEqual(Decimal(row["calculated_revenue"]), Decimal(3250))
        self.assertEqual(Decimal(row["test_games"]), Decimal(3))
        self.assertEqual(Decimal(row["cash"]), Decimal(3050))
        self.assertFalse(row["ocr_verified"])

    def test_recognized_edges_change_only_their_intervals(self):
        readings = {"1": {"games": 101}, "2": {"games": 210}, "3": {"games": 432}}
        row = calculate(make_plan(dataset()), readings)["rows"][0]
        self.assertTrue(row["ocr_verified"])
        self.assertEqual(Decimal(row["ocr_revenue"]), Decimal(3260))
        self.assertEqual(Decimal(row["ocr_cash"]), Decimal(3060))

    def test_unreadable_edge_never_becomes_confirmed_zero_revenue(self):
        row = calculate(make_plan(dataset()), {"1": {"games": None}, "3": {"games": 430}})["rows"][0]
        self.assertFalse(row["ocr_verified"])
        self.assertIsNone(row["ocr_revenue"])

    def test_cutoff_excludes_later_visit_on_same_day(self):
        data = dataset()
        data["services"].append(service(4, "2026-11-30", 1000, 0, 20, 2, 285, 5700))
        plan = make_plan(data)
        self.assertEqual(plan["periods"][0]["services"][-1]["id"], 3)

    def test_new_placement_never_subtracts_previous_placement_counter(self):
        data = dataset()
        place = copy.deepcopy(data["placements"][0])
        place.update(id=2, initial_game_counter="10", started_at="2026-11-12T00:00:00Z")
        data["placements"].append(place)
        data["services"].append(service(4, "2026-11-15", 30, 1, 10, 1, 19, 190, placement=2))
        plan = make_plan(data)
        row = calculate(plan)["rows"][1]
        self.assertEqual(Decimal(row["calculated_revenue"]), Decimal(190))
        self.assertIsNone(plan["periods"][1]["baseline"])
        self.assertFalse(row["ocr_verified"])

    def test_postgres_numeric_rounding_is_preserved_per_service(self):
        data = dataset()
        data["services"] = [service(1, "2026-10-31", 100, 0, 1, 1, 100, 100),
                            service(2, "2026-11-05", 110, 1, "0.30", 3, "2.3333", "0.70")]
        row = calculate(make_plan(data))["rows"][0]
        self.assertEqual(row["calculated_games"], "2.3333")
        self.assertEqual(row["calculated_revenue"], "0.70")


if __name__ == "__main__":
    unittest.main()
