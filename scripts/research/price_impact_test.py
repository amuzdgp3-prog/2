"""Synthetic pricing, exposure, toy expense and control-group checks; no database."""
import copy
import importlib.util
from pathlib import Path
import unittest

SPEC=importlib.util.spec_from_file_location('price_impact',Path(__file__).with_name('price-impact.py'))
R=importlib.util.module_from_spec(SPEC);SPEC.loader.exec_module(R)


def at(day):return R.H.moment(f'2026-09-{day:02d}T00:00:00+03:00')


def interval(a,b,machine='1',price=10):
    n=b-a
    return dict(id=b,placement_id=int(machine),machine_number=machine,start=at(a),end=at(b),days=n,
                price=price,previous_price=price,kind='REGULAR',previous_kind='REGULAR',
                games=10*n,revenue=100*n,toys=20*n,toy_units=n,bank=50*n,model=90*n,
                new_games=10*n,is_financial_anomaly=False,flags=[],rates=[10])


class PriceImpactTests(unittest.TestCase):
    def test_calendar_allocation_conserves_games_money_and_toy_loads(self):
        row=interval(1,11)
        left=R.allocate([row],[(at(1),at(4))]);right=R.allocate([row],[(at(4),at(11))])
        for key in R.METRICS:self.assertAlmostEqual(left[key]+right[key],row[key])
        self.assertAlmostEqual(left['net'],left['model']-left['toys'])
        missing=R.allocate([row],[(at(11),at(15))])
        self.assertIn('incomplete_coverage',missing['flags']);self.assertIsNone(missing['games_day'])

    def test_reference_adjustment_handles_same_decline_and_negative_net(self):
        b=R.allocate([interval(1,11)],[(at(1),at(11))]);a=copy.deepcopy(b)
        for k in (*R.METRICS,'net','nominal_net'):a[k+'_day']*=.8
        comparison=R.relative_comparison(b,a,[dict(before=b,after=a)])
        self.assertAlmostEqual(comparison['games']['relative_change'],0)
        a['net_day']=-5
        comparison=R.relative_comparison(b,a,[dict(before=b,after=b)])
        self.assertLess(comparison['net']['relative_change'],-100)
        self.assertEqual(comparison['net']['after'],-5)

    def test_controls_require_same_type_complete_coverage_and_no_tariff_change(self):
        by={str(i):[interval(1,6,str(i)),interval(6,11,str(i)),interval(11,16,str(i)),interval(16,21,str(i))]for i in range(1,7)}
        machines={str(i):dict(machine_type='A')for i in range(1,7)};machines['3']['machine_type']='B'
        by['4'].pop();by['5'][2]['rates']=[20];by['6'][0]['previous_kind']=None
        placements={str(i):[dict(started_at=at(1).isoformat(),ended_at=None)]for i in range(1,7)}
        result=R.controls(by,placements,machines,'1',[(at(1),at(11))],[(at(11),at(21))])
        self.assertEqual([x['machine']for x in result],['2'])

    def test_transition_interval_is_excluded_and_short_history_not_sufficient(self):
        rows=[interval(1,6),interval(6,11),interval(11,14,price=20),interval(14,18,price=20),interval(18,21,price=20)]
        rows[2]['previous_price']=10;rows[2].update(model=99999,revenue=99999,games=99999)
        p={'1':[dict(id=1,started_at=at(1).isoformat(),ended_at=None)]};m={'1':dict(machine_type='A')}
        event=R.site_events({},dict({'1':rows}),p,m,at(1),at(28))[0]
        self.assertTrue(event['enough']);self.assertNotIn(14,event['before']['service_ids']+event['after']['service_ids'])
        self.assertAlmostEqual(event['after']['games_day'],10)
        short=R.site_events({},dict({'1':rows[:-1]}),p,m,at(1),at(28))[0]
        self.assertFalse(short['enough']);self.assertFalse(short['controlled'])

    def test_tariff_reconstruction_and_negative_cash_are_not_nominal_doubling(self):
        data=dict(placements=[dict(id=1,initial_game_counter=0,started_at=at(1).isoformat())],
                  services=[dict(id=1,placement_id=1,machine_number='1',kind='REGULAR',occurred_at=at(11).isoformat(),
                      game_counter=50,test_games=0,new_games=50,price_per_game_snapshot=20,counter_divisor_applied=1,
                      revenue=1000,toy_cost=20,cashless_amount=100,cash_amount=900,is_financial_anomaly=False)],
                  terminals=[dict(id=1,serial='50123')],terminal_bindings=[dict(terminal_id=1,machine_number='1',started_at=at(1).isoformat(),ended_at=None)],
                  toy_distributions=[dict(service_id=1,quantity=2,unit_cost_snapshot=10)],
                  payments=[dict(id=1,provider='x',provider_transaction_id='1',match_status='MATCHED',matched_machine_number='1',
                      matched_placement_id=1,terminal_id=1,payment_type='CASHLESS',occurred_at=at(5).isoformat(),amount=100)])
        evidence=dict(terminals=[dict(terminal=123,denominations=[[1,'01.08.2026 00:00',1000,True]],reset_gaps=[])])
        row=R.enrich(data,evidence)[0][0]
        self.assertEqual(row['model'],900);self.assertEqual(row['toys'],20);self.assertEqual(row['flags'],[])
        bad=copy.deepcopy(data);bad['services'][0].update(game_counter=5,new_games=5,revenue=100)
        row=R.enrich(bad,evidence)[0][0]
        self.assertIn('paid_credits_above_counter_games',row['flags'])
        self.assertEqual(row['model'],0)

    def test_duplicate_payments_fail_instead_of_inflating_revenue(self):
        data=dict(terminals=[],payments=[dict(provider='x',provider_transaction_id='same',match_status='UNMATCHED')]*2,terminal_bindings=[],toy_distributions=[])
        with self.assertRaisesRegex(ValueError,'Duplicate'):R.enrich(data,dict(terminals=[]))

    def test_bank_increase_from_zero_is_not_a_valid_relative_effect(self):
        # A machine installed after the study begins still has a valid prior window.
        started='2026-09-02T00:00:00+03:00'
        placements={m:[dict(started_at=started,ended_at=None)]for m in ['1','2']}
        machines={m:dict(machine_type='A')for m in ['1','2']}
        by={m:[interval(2,28,m)]for m in ['1','2']}
        data=dict(terminal_bindings=[dict(terminal_id=int(m),machine_number=m,started_at=started,ended_at=None)for m in ['1','2']],
                  payments=[dict(matched_machine_number=m,terminal_id=int(m),occurred_at=at(day).isoformat(),amount=100,
                                 match_status='MATCHED',payment_type='CASHLESS')for m,day in [('1',18),('2',10),('2',18)]])
        histories={1:dict(denominations=[[2,'01.08.2026 00:00',1000,True],[1,'15.09.2026 12:00',2000,True]],reset_gaps=[]),
                   2:dict(denominations=[[1,'01.08.2026 00:00',1000,True]],reset_gaps=[])}
        event=R.bank_events(data,by,placements,machines,histories,{1:1,2:2},at(1),at(28))[0]
        self.assertTrue(event['zero_base']);self.assertFalse(event['controlled']);self.assertIsNone(event['relative_change'])


if __name__=='__main__':unittest.main()
