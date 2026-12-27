"""Synthetic monthly-boundary and comparable-cohort checks; no database or network."""
import importlib.util
from pathlib import Path
import unittest

spec=importlib.util.spec_from_file_location('trends',Path(__file__).with_name('monthly-band-trends.py'))
r=importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


class MonthlyBandTests(unittest.TestCase):
    def test_exact_thresholds_not_rounded_display_values(self):
        for value,expected in [(199.99,0),(200,1),(399.99,1),(400,2),(799.99,3),
                               (800,4),(999.99,4),(1000,5),(1499.99,5),(1500,6)]:
            self.assertEqual(r.band(value),expected)

    def test_unknown_is_distinct_from_observed_zero(self):
        self.assertIsNone(r.band(None))
        self.assertEqual(r.band(0),0)
        self.assertEqual(r.direction(None,2),'unknown')

    def test_four_months_must_all_have_sufficient_coverage(self):
        months=[dict(rate=100,observed_days=14)for _ in range(4)]
        self.assertTrue(r.comparable(months))
        months[0]['observed_days']=13.99
        self.assertFalse(r.comparable(months))
        self.assertFalse(r.comparable(months[1:]))

    def test_zero_rate_can_still_be_comparable(self):
        months=[dict(rate=0,observed_days=20)for _ in range(4)]
        self.assertTrue(r.comparable(months))
        months[1]['rate']=None
        self.assertFalse(r.comparable(months))

    def test_rate_can_grow_without_crossing_a_band(self):
        row=dict(rates=[810,820,830,990],bands=[4,4,4,4])
        f=r.flow([row],0,3)
        self.assertEqual((f['up'],f['down'],f['same'],f['rate_up']),(0,0,1,1))

    def test_large_fall_can_stay_in_the_top_band(self):
        row=dict(rates=[1800,1900,3000,1510],bands=[6,6,6,6])
        f=r.flow([row],2,3)
        self.assertEqual((f['down'],f['same'],f['rate_down']),(0,1,1))

    def test_matrix_rows_and_columns_conserve_the_cohort(self):
        rows=[dict(rates=[100,300,500,700],bands=[0,1,2,3]),
              dict(rates=[1800,1700,1200,900],bands=[6,6,5,4]),
              dict(rates=[800,820,840,850],bands=[4,4,4,4])]
        f=r.flow(rows,0,3)
        self.assertEqual((f['up'],f['down'],f['same']),(1,1,1))
        self.assertEqual(sum(map(sum,f['matrix'])),3)
        self.assertEqual(f['matrix'][0][3],1)
        self.assertEqual(f['matrix'][6][4],1)

    def test_comparison_direction_is_not_reversed(self):
        self.assertEqual(r.direction(2,5),'up')
        self.assertEqual(r.direction(5,2),'down')

    def test_address_punctuation_does_not_create_a_move(self):
        self.assertEqual(r.address_key('Улица, 5, '),r.address_key('улица 5'))
        self.assertNotEqual(r.address_key('Улица 5'),r.address_key('Улица 6'))

    def test_zero_baseline_percentage_is_undefined(self):
        self.assertIsNone(r.base.percentage(100,0))
        self.assertEqual(r.direction(r.band(0),r.band(1000)),'up')


if __name__=='__main__':
    unittest.main()
