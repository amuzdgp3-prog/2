"""Synthetic financial-boundary checks; no database, files with business data, or network."""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('report', Path(__file__).with_name('price-frequency-report.py'))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


def at(day):
    return r.moment(f'2026-09-{day:02d}T00:00:00+03:00')


def interval(a, b, price=10, *, pid=1, revenue=None, sid=None):
    return dict(id=sid or b, placement_id=pid, machine_number='1', start=at(a), end=at(b),
                days=b-a, price=price, previous_price=price, revenue=(b-a)*100 if revenue is None else revenue,
                new_games=(b-a)*10, kind='REGULAR', previous_kind='REGULAR',
                is_financial_anomaly=False, previous_anomaly=False, first=False)


class FinancialBoundaryTests(unittest.TestCase):
    def test_machine_numbers_with_suffix_are_preserved(self):
        self.assertEqual(sorted(['14','13-2','13','2'],key=r.machine_key),['2','13','13-2','14'])

    def test_calendar_allocation_conserves_money_and_does_not_zero_open_tail(self):
        rows = [interval(1, 5, revenue=400)]
        a = r.allocation(rows, at(1), at(3))
        b = r.allocation(rows, at(3), at(9))
        self.assertEqual(a['revenue']+b['revenue'], 400)
        self.assertEqual(b['observed_days'], 2)
        missing = r.allocation(rows, at(5), at(9))
        self.assertIsNone(missing['revenue'])
        self.assertIsNone(missing['rate'])

    def test_zero_revenue_is_observed_data(self):
        stats = r.allocation([interval(1, 5, revenue=0)], at(1), at(5))
        self.assertEqual(stats['rate'], 0)
        self.assertEqual(stats['observed_days'], 4)

    def test_new_placement_does_not_inherit_previous_counter_period(self):
        def service(sid, pid, day):
            return dict(id=sid,placement_id=pid,machine_number='1',occurred_at=at(day).isoformat(),
                        price_per_game_snapshot=10,kind='REGULAR',is_financial_anomaly=False)
        data = dict(placements=[dict(id=1,started_at=at(1).isoformat()),dict(id=2,started_at=at(10).isoformat())],
                    services=[service(1,1,5),service(2,2,12)])
        rows = r.build_intervals(data)
        self.assertEqual([x['days'] for x in rows], [4,2])
        self.assertTrue(all(x['first'] for x in rows))

    def test_transition_interval_and_wrong_placement_excluded(self):
        rows = [interval(1,5),interval(5,9),interval(9,12,20,revenue=99999),
                interval(12,16,20),interval(16,20,20),interval(1,8,pid=2,revenue=99999)]
        rows[2]['previous_price'] = 10
        p = r.price_comparison(rows,at(1),at(29),{},at(29))
        self.assertEqual(p['before_ids'],[5,9])
        self.assertEqual(p['after_ids'],[16,20])
        self.assertEqual(p['raw_change'],0)
        self.assertTrue(p['enough'])

    def test_frequency_matching_prevents_price_composition_bias(self):
        # A naive pool would claim shorter intervals earn more solely because of price.
        rows = [interval(1,3,20,revenue=400),interval(3,5,20,revenue=400),
                interval(5,11,10,revenue=600),interval(11,17,10,revenue=600)]
        self.assertIsNone(r.frequency_contrast(rows)['change'])
        rows += [interval(17,23,20,revenue=1200), interval(23,29,20,revenue=1200)]
        contrast = r.frequency_contrast(rows)
        self.assertEqual(contrast['change'],0)
        self.assertEqual(contrast['strata'],1)

    def test_tariff_partial_or_contradictory_evidence_not_reported_as_real_revenue(self):
        rows = [interval(1,5)]
        audit = {5:dict(revenue_reconstructed=350,flags=[],overstatement_low=50,overstatement_high=50)}
        self.assertEqual(r.tariff_rate(rows,audit,at(9)),(87.5,[]))
        self.assertIsNone(r.tariff_rate(rows,audit,at(3))[0])
        audit[5]['flags']=['cashless_games_exceed_total_games']
        self.assertIsNone(r.tariff_rate(rows,audit,at(9))[0])
        self.assertIsNone(r.tariff_rate(rows,{},at(9))[0])

    def test_frequency_anomaly_excluded(self):
        rows=[interval(1,3),interval(3,5),interval(5,11),interval(11,17)]
        rows[-1]['is_financial_anomaly']=True
        self.assertIsNone(r.frequency_contrast(rows)['change'])


if __name__ == '__main__':
    unittest.main()
