"""Synthetic route-budget and grouping checks; no network or production data."""
import importlib.util
import itertools
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np

SPEC = importlib.util.spec_from_file_location("route_planning", Path(__file__).with_name("route-planning.py"))
R = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(R)


class RoutePlanningTests(unittest.TestCase):
    def test_inventory_preserves_protected_assignment_and_uses_actual_performer(self):
        staff = [{"id": i, "full_name": str(i)} for i in [10, 20, 30, 99]]
        machines = [{"machine_number": str(i), "status": "RETIRED" if i == 3 else "ACTIVE"} for i in range(1, 5)]
        placements = [{"id": i, "machine_number": str(i), "location_id": 1, "address": "example",
                       "started_at": "2026-10-01T00:00:00Z", "ended_at": "2026-11-02T00:00:00Z" if i == 4 else None} for i in range(1, 5)]
        services = [{"id": i, "placement_id": place, "machine_number": str(place), "kind": kind,
                     "occurred_at": f"2026-11-0{i + 2}T12:00:00Z", "technician_id": actor, "created_by": 99}
                    for i, (place, actor, kind) in enumerate([(1, 10, "REGULAR"), (1, 20, "FINAL"), (2, 10, "REGULAR")], 1)]
        data = {"staff": staff, "machines": machines, "placements": placements,
                "locations": [{"id": 1, "address": "", "name": "example"}], "services": services,
                "snapshot_reference": "2026-11-20T12:00:00+03:00", "machine_technicians": [{"machine_number": "2", "staff_id": 30}]}
        cfg = {"history_start": "2026-11-01", "sector_staff_ids": {"north": [10], "south": [20, 99]},
               "protected_staff_ids": [30], "settlement_terms": ["example"]}
        with tempfile.TemporaryDirectory(prefix="route-research-test-") as temp:
            path = Path(temp); R.write(path / "input.json", data); R.write(path / "config.json", cfg)
            R.prepare(path / "input.json", path / "config.json", path / "out")
            selected = R.read(path / "out/points.json")
            self.assertEqual({p["machine_number"] for p in selected}, {"1", "2"})
            first = next(p for p in selected if p["machine_number"] == "1")
            self.assertEqual(first["sector_votes"], {"north": 1, "south": 0})
            self.assertTrue(next(p for p in selected if p["machine_number"] == "2")["protected"])

    def test_open_route_uses_directional_roads_and_includes_endpoint_services(self):
        seconds = np.array([[0, 60, 900], [600, 0, 60], [800, 700, 0]], dtype=float)
        points = [{"query": str(i), "lon": i} for i in range(3)]
        routes = R.solve_group(points, seconds, seconds_limit=1)
        self.assertEqual(len(routes), 1)
        expected = min(sum(seconds[a, b] for a, b in zip(p, p[1:])) for p in itertools.permutations(range(3))) / 60
        self.assertAlmostEqual(routes[0]["drive_minutes"], expected)
        self.assertAlmostEqual(routes[0]["total_minutes"], 3 * 15 + expected * 1.3 + 30)
        self.assertEqual(set(routes[0]["indices"]), {0, 1, 2})

    def test_colocated_machines_stay_together_and_each_consumes_service_time(self):
        points = [{"query": "same", "lon": 0}, {"query": "same", "lon": 0}, {"query": "other", "lon": 1}]
        seconds = np.array([[0, 0, 120], [0, 0, 120], [180, 180, 0]], dtype=float)
        routes = R.solve_group(points, seconds, seconds_limit=1)
        self.assertEqual(len(routes), 1)
        order = routes[0]["indices"]
        self.assertEqual(order.index(1), order.index(0) + 1)
        self.assertEqual(routes[0]["service_minutes"], 45)

    def test_eight_hour_capacity_requires_two_routes(self):
        points = [{"query": str(i), "lon": i} for i in range(2)]
        routes = R.solve_group(points, [[0, 1], [1, 0]], service_minutes=240, seconds_limit=1)
        self.assertEqual(len(routes), 2)
        self.assertTrue(all(r["total_minutes"] <= 480 for r in routes))

    def test_impossible_colocated_stop_cannot_be_split_to_hide_excess_time(self):
        points = [{"query": "same", "lon": 0}, {"query": "same", "lon": 0}]
        with self.assertRaisesRegex(ValueError, "No feasible"):
            R.solve_group(points, [[0, 0], [0, 0]], service_minutes=240, seconds_limit=1)


if __name__ == "__main__":
    unittest.main()
