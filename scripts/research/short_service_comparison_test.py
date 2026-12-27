"""Synthetic checks for exact boundaries, matching and cautious trial selection."""
import importlib.util
from datetime import timedelta
from pathlib import Path
import unittest

spec=importlib.util.spec_from_file_location('comparison',Path(__file__).with_name('short-service-comparison.py'))
r=importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


def interval(sid, month, day, days, rate=100, price=10, pid=1):
    start=r.base.moment(f'2026-{month:02d}-{day:02d}T12:00:00+03:00')
    return dict(id=sid,machine_number='1',placement_id=pid,start=start,end=start+timedelta(days=days),
                days=days,price=price,revenue=rate*days,new_games=rate*days/price)


def pairs():
    return r.match([interval(1,10,1,1.8,120),interval(2,10,5,1.8,120),
                    interval(3,10,9,3.8,100),interval(4,10,15,3.8,100),
                    interval(5,11,1,1.8,120),interval(6,11,5,1.8,120),
                    interval(7,11,9,3.8,100),interval(8,11,15,3.8,100)])


class ComparisonTests(unittest.TestCase):
    def test_exact_boundaries_do_not_silently_expand_to_three_days(self):
        for days, expected in [(1,'short'),(2,'short'),(2.001,None),(2.999,None),
                               (3,'medium'),(5,'medium'),(5.001,None)]:
            self.assertEqual(r.regime(interval(1,10,1,days)),expected)

    def test_calendar_sensitivity_is_separate_from_elapsed_time(self):
        row=interval(1,10,1,2.1)
        self.assertIsNone(r.regime(row))
        self.assertEqual(r.regime(row,calendar=True),'short')

    def test_price_or_placement_or_month_mismatch_does_not_create_pairs(self):
        short=[interval(1,10,1,1.8),interval(2,10,5,1.8)]
        self.assertEqual(r.match(short+[interval(3,10,9,3.8,price=20),interval(4,10,15,3.8,price=20)]),[])
        self.assertEqual(r.match(short+[interval(3,10,9,3.8,pid=2),interval(4,10,15,3.8,pid=2)]),[])
        self.assertEqual(r.match(short+[interval(3,11,9,3.8),interval(4,11,15,3.8)]),[])

    def test_stratum_weights_match_for_both_regimes(self):
        p=pairs()
        s=r.summarize(p)
        self.assertAlmostEqual(s['short_rate'],120)
        self.assertAlmostEqual(s['medium_rate'],100)
        self.assertAlmostEqual(s['change'],20)
        self.assertEqual((s['short_n'],s['medium_n'],s['months']),(4,4,2))

    def test_leave_one_out_checks_every_interval_without_dropping_whole_group(self):
        self.assertEqual([round(x,8)for x in r.leave_one_out(pairs())],[20,20])

    def test_one_month_is_insufficient_even_with_large_difference(self):
        e=r.summarize(pairs()[:1])
        self.assertEqual(r.assessment(e,e,[20,20],{'identified':True,'percent':20},
                                     {'status':'ACTIVE','price_per_game':10},1),'insufficient')

    def test_reversal_prevents_trial_priority_despite_positive_average(self):
        p=pairs()
        for row in p[1]['short']:
            row['revenue']=90*row['days']
        e=r.summarize(p)
        e['change']=15  # Test the consistency gate independently of the size gate.
        self.assertEqual(r.assessment(e,e,[2,30],{'identified':True,'percent':15},
                                     {'status':'ACTIVE','price_per_game':10},1),'inconsistent')

    def test_trial_requires_current_place_price_and_sensitivity_checks(self):
        e=r.summarize(pairs());machine={'status':'ACTIVE','price_per_game':10}
        self.assertEqual(r.assessment(e,e,[20,20],{'identified':True,'percent':20},machine,1),'trial')
        self.assertEqual(r.assessment(e,e,[20,20],{'identified':True,'percent':20},machine,2),'historical')
        self.assertEqual(r.assessment(e,e,[-1,20],{'identified':True,'percent':20},machine,1),'inconsistent')

    def test_saturated_individual_model_has_no_reported_effect(self):
        p=pairs()[:1]
        point=r.adjusted_point(p,week=True)
        self.assertFalse(point['identified'])
        self.assertNotIn('percent',point)

    def test_missing_pairs_are_unknown_not_zero_effect(self):
        self.assertIsNone(r.summarize([])['change'])


if __name__=='__main__':
    unittest.main()
