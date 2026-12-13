"""Synthetic identification and independent least-squares checks; no DB access."""
import importlib.util
from pathlib import Path
import unittest

import numpy as np
import pandas as pd

SPEC = importlib.util.spec_from_file_location("frequency", Path(__file__).with_name("service-frequency.py"))
F = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(F)


class FrequencyTests(unittest.TestCase):
    def test_absorbed_weighted_fit_matches_explicit_dummy_regression(self):
        rng = np.random.default_rng(42)
        n = 120
        data = pd.DataFrame({"placement": np.repeat(np.arange(6), 20), "month": np.tile(np.arange(4), 30),
                             "machine_number": np.repeat(np.arange(3), 40), "x": rng.normal(size=n),
                             "weight": rng.uniform(.5, 5, n)})
        data["y"] = 2 * data.x + data.placement * 7 - data.month * 3 + rng.normal(size=n)
        explicit = pd.concat([pd.Series(1., index=data.index, name="constant"),
                              pd.get_dummies(data.placement, drop_first=True, dtype=float),
                              pd.get_dummies(data.month, drop_first=True, dtype=float), data[["x"]]], axis=1)
        root = np.sqrt(data.weight.to_numpy())
        expected = np.linalg.lstsq(explicit.to_numpy() * root[:, None], data.y.to_numpy() * root, rcond=None)[0][-1]
        result = F.model(data, "y", ["x"], absorb="placement", effects=["month"], weight="weight")
        self.assertAlmostEqual(result["coefficients"]["x"]["beta"], expected, places=10)
        self.assertNotIn("percent", result["coefficients"]["x"])

    def test_calendar_age_collinearity_cannot_manufacture_an_effect(self):
        records = []
        for cycle in range(12):
            for age in range(1, 12):
                calendar = cycle * 2 + age
                records.append({"cycle": cycle, "machine_number": str(cycle % 4), "age": age,
                                "week": calendar // 7, "dow": calendar % 7,
                                "log_y": np.sin(calendar) + cycle})
        result = F.model(pd.DataFrame(records), "log_y", ["age"], absorb="cycle", effects=["week", "dow"])
        self.assertFalse(result["coefficients"]["age"]["identified"])

    def test_identified_signal_remains_with_calendar_controls(self):
        rng = np.random.default_rng(7)
        records = []
        for cycle in range(10):
            for age in range(1, 10):
                calendar = cycle * 3 + age
                x = rng.normal()
                records.append({"cycle": cycle, "machine_number": str(cycle % 5), "x": x,
                                "week": calendar // 7, "dow": calendar % 7,
                                "log_y": -.3 * x + cycle + calendar // 7 * 4 + calendar % 7 * 2})
        result = F.model(pd.DataFrame(records), "log_y", ["x"], absorb="cycle", effects=["week", "dow"])
        self.assertAlmostEqual(result["coefficients"]["x"]["beta"], -.3, places=10)

    def test_daily_cashless_omits_service_and_unbound_days(self):
        cycle = pd.DataFrame([{"id": 9, "machine_number": "1", "placement_id": 4,
                               "period_start": pd.Timestamp("2026-09-01T12:00:00+03:00"),
                               "at": pd.Timestamp("2026-09-05T12:00:00+03:00"), "days": 4,
                               "is_financial_anomaly": False}])
        data = {"cashless_daily": [{"machine_number": "1", "day": "2026-09-02", "amount": 100, "match_status": "MATCHED"}],
                "terminal_bindings": [{"machine_number": "1", "started_at": "2026-09-01T00:00:00+03:00",
                                       "ended_at": "2026-09-04T00:00:00+03:00"}]}
        # Test extraction without fitting this deliberately tiny, saturated sample.
        original = F.model
        try:
            F.model = lambda *a, **k: {}
            daily, _ = F.daily_cashless(data, cycle, pd.Timestamp("2026-09-01", tz=F.TZ), pd.Timestamp("2026-09-06", tz=F.TZ))
        finally:
            F.model = original
        self.assertEqual(daily.day.tolist(), ["2026-09-02", "2026-09-03"])
        self.assertEqual(daily.amount.tolist(), [100., 0.])


if __name__ == "__main__":
    unittest.main()
