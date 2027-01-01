"""Synthetic checks of exposure, money and matched-cohort selection."""
import importlib.util
from pathlib import Path
import unittest

SPEC=importlib.util.spec_from_file_location('december_report',Path(__file__).with_name('december-cohort-report.py'))
R=importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(R)


def interval(start, end, revenue=1000, bank=600):
    a,b=R.H.moment(start),R.H.moment(end)
    return dict(start=a,end=b,days=(b-a).total_seconds()/R.H.DAY,revenue=revenue,
                cashless_amount=bank,cash_amount=revenue-bank,adjusted=revenue-100,
                adjusted_low=revenue-120,is_financial_anomaly=False)


class DecemberReportTests(unittest.TestCase):
    def test_january_snapshot_closes_december_without_january_sales(self):
        end=R.december_end(R.H.moment('2027-01-01T09:00:00+03:00'))
        self.assertEqual(end.isoformat(),'2027-01-01T00:00:00+03:00')
        row=interval('2026-12-31T00:00:00+03:00','2027-01-01T06:00:00+03:00',1250,750)
        self.assertAlmostEqual(R.allocate([row],R.boundary(12),end)['revenue'],1000)
        self.assertEqual(R.december_end(R.H.moment('2026-12-31T23:59:00+03:00')).day,31)
        with self.assertRaisesRegex(ValueError,'snapshot'):
            R.december_end(R.H.moment('2027-01-02T00:00:00+03:00'))

    def test_january_installation_is_not_a_december_new_machine(self):
        data=dict(snapshot_reference='2027-01-01T09:00:00+03:00',services=[],cashless_daily=[],
                  machines=[dict(machine_number=m,status='ACTIVE') for m in ['A','B']],
                  placements=[dict(id=i,machine_number=m,started_at=t,ended_at=None,address='test')
                              for i,m,t in [(1,'A','2026-12-24T12:00:00+03:00'),(2,'B','2027-01-01T08:00:00+03:00')]])
        data['services']=[dict(id=2,placement_id=2,machine_number='B',kind='REGULAR',
                              occurred_at='2027-01-01T08:30:00+03:00',revenue=100,cashless_amount=60,
                              cash_amount=40,new_games=10,price_per_game_snapshot=10,is_financial_anomaly=False)]
        report=R.build(data,dict(details=[]))
        self.assertEqual(report['new'],['A'])
        self.assertEqual(report['end'],'2027-01-01T00:00:00+03:00')
        self.assertIsNone(report['new_machines'][0]['revenue'])
        self.assertEqual(report['new_machines'][0]['uncovered_days'],7.5)

    def test_calendar_split_conserves_money_and_does_not_fill_open_tail(self):
        row=interval('2026-10-28T00:00:00+03:00','2026-11-07T00:00:00+03:00')
        a=R.allocate([row],R.boundary(10),R.boundary(11))
        b=R.allocate([row],R.boundary(11),R.boundary(12))
        self.assertAlmostEqual(a['days']+b['days'],10)
        self.assertAlmostEqual(a['revenue']+b['revenue'],1000)
        self.assertAlmostEqual(a['cash']+a['cashless'],a['revenue'])
        self.assertAlmostEqual(a['adjusted']+b['adjusted'],900)
        unknown=R.allocate([row],R.boundary(12),R.boundary(12)+R.timedelta(days=10))
        self.assertIsNone(unknown['rate'])
        self.assertIsNone(unknown['cash'])

    def test_observed_zero_is_distinct_from_unknown(self):
        row=interval('2026-12-01T00:00:00+03:00','2026-12-11T00:00:00+03:00',0,0)
        row['adjusted']=row['adjusted_low']=0
        result=R.allocate([row],R.boundary(12),R.boundary(12)+R.timedelta(days=25))
        self.assertEqual(result['days'],10)
        self.assertEqual(result['rate'],0)
        self.assertIsNone(result['cashless_share'])

    def test_negative_calculated_cash_is_preserved(self):
        row=interval('2026-12-01T00:00:00+03:00','2026-12-11T00:00:00+03:00',100,150)
        result=R.allocate([row],R.boundary(12),R.boundary(12)+R.timedelta(days=10))
        self.assertEqual(result['cash'],-50)
        self.assertEqual(result['cashless_share'],150)

    def test_cohort_requires_same_placement_and_complete_each_month(self):
        complete=[interval(f'2026-{m:02}-01T00:00:00+03:00',f'2026-{m:02}-26T00:00:00+03:00')for m in [10,11,12]]
        partial=[*complete[:2],interval('2026-12-01T00:00:00+03:00','2026-12-25T00:00:00+03:00')]
        by={'A':complete,'B':partial,'C':complete,'D':complete*2}
        stable=[dict(started_at='2026-09-01T00:00:00+03:00',ended_at=None)]
        moved=[dict(started_at='2026-09-01T00:00:00+03:00',ended_at='2026-11-10T00:00:00+03:00'),dict(started_at='2026-11-10T00:00:00+03:00',ended_at=None)]
        self.assertEqual(R.cohort_for(by,{'A':stable,'B':stable,'C':moved,'D':stable},['A','B','C','D'],25),['A'])

    def test_tariff_audit_must_match_fresh_financial_fields(self):
        service=dict(id=1,placement_id=1,machine_number='A',kind='REGULAR',occurred_at='2026-12-05T00:00:00+03:00',
                     revenue=1000,cashless_amount=600,cash_amount=400,new_games=100,price_per_game_snapshot=10,is_financial_anomaly=False)
        data=dict(snapshot_reference='2026-12-31T12:00:00+03:00',services=[service],placements=[dict(id=1,machine_number='A',started_at='2026-12-01T00:00:00+03:00')])
        correction=dict(service_id=1,revenue_system=999,cashless_system_saved=600,cash_system_saved=400,games=100,price=10)
        with self.assertRaisesRegex(ValueError,'Stale tariff audit'):
            R.build(data,dict(details=[correction]))
        with self.assertRaisesRegex(ValueError,'Missing tariff audit'):
            R.build(data,dict(details=[]))
        correction.update(revenue_system=1000,placement_id=1,start='2026-12-02T00:00:00+03:00',end=service['occurred_at'])
        with self.assertRaisesRegex(ValueError,'interval bounds'):
            R.build(data,dict(details=[correction]))


if __name__=='__main__':
    unittest.main()
