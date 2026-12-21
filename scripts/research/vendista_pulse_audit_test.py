import unittest
from decimal import Decimal as D
from vendista_pulse_audit import audit, moment, payment_rates, reconstruct, vendista_id


def history(*rows):
    return {'terminal':123,'total_commands':len(rows),'denominations':list(rows)}


def fixture():
    return {'metadata':{},'machines':[{'machine_number':'7'}],
            'terminals':[{'id':1,'serial':'50123'}],
            'placements':[{'id':2,'address':'Synthetic address'}],
            'bindings':[{'id':3,'terminal_id':1,'machine_number':'7',
                         'started_at':'2026-01-01T00:00:00Z','ended_at':None}],
            'services':[{'id':4,'machine_number':'7','placement_id':2,
                         'service_date':'2026-12-02','period_start':'2026-11-25T00:00:00Z',
                         'occurred_at':'2026-12-02T00:00:00Z','price_per_game_snapshot':'20',
                         'game_counter':110,'previous_counter':10,'test_games':0,
                         'new_games':'100','counter_divisor_applied':'1','revenue':'2000',
                         'cash_amount':'1500','cashless_amount':'500'}],
            'payments':[{'id':5,'provider':'synthetic','provider_transaction_id':'a',
                         'terminal_id':1,'occurred_at':'2026-11-30T12:00:00Z','amount':'500',
                         'payment_type':'CASHLESS','match_status':'MATCHED',
                         'matched_machine_number':'7','matched_placement_id':2}]}


class PulseAuditTest(unittest.TestCase):
    def test_strip_only_leading_50_and_normalize_device_id(self):
        self.assertEqual(vendista_id('50061717'),61717)
        self.assertEqual(vendista_id('50245610'),245610)
        with self.assertRaises(ValueError):
            vendista_id('245610')

    def test_cash20_bank10_overstates_by_full_bank_amount(self):
        r=reconstruct(D(2000),D(20),D(100),[(D(500),D(10))])
        self.assertEqual(r['overstatement'],500)
        self.assertEqual(r['corrected'],1500)
        self.assertEqual(r['cash_reconstructed']+r['bank'],r['corrected'])

    def test_historical_cash10_bank20_increases_reconstructed_revenue(self):
        r=reconstruct(D(1000),D(10),D(100),[(D(1000),D(20))])
        self.assertEqual(r['overstatement'],-500)
        self.assertEqual(r['corrected'],1500)

    def test_mixed_tariffs_are_calculated_per_payment(self):
        r=reconstruct(D(2000),D(20),D(100),[(D(200),D(10)),(D(600),D(20))])
        self.assertEqual(r['bank_games'],50)
        self.assertEqual(r['corrected'],1800)

    def test_undelivered_setting_does_not_change_rate(self):
        h=history([2,'01.09.2026 10:00',1000,True],[1,'01.10.2026 10:00',2000,False])
        self.assertEqual(payment_rates(moment('2026-11-01T00:00:00Z'),h),(D(10),{D(10)}))

    def test_delivery_window_and_repeated_setting_do_not_hide_uncertainty(self):
        h=history([3,'01.09.2026 10:00',1000,True],[2,'01.10.2026 10:00',2000,True],
                  [1,'01.10.2026 11:00',2000,True])
        self.assertEqual(payment_rates(moment('2026-10-01T09:00:00Z'),h),(D(20),{D(10),D(20)}))
        self.assertEqual(payment_rates(moment('2026-10-02T08:00:00Z'),h),(D(20),{D(20)}))

    def test_unknown_history_is_not_backfilled_by_first_setting(self):
        h=history([1,'01.10.2026 10:00',2000,True])
        self.assertEqual(payment_rates(moment('2026-09-30T00:00:00Z'),h),(None,{None}))
        self.assertEqual(payment_rates(moment('2026-10-01T09:00:00Z'),h),(D(20),{None,D(20)}))

    def test_december_service_keeps_november_payment_and_excludes_endpoint(self):
        d=fixture()
        p=dict(d['payments'][0],id=6,provider_transaction_id='b',occurred_at='2026-12-02T00:00:00Z')
        d['payments'].append(p)
        r=audit(d,{'terminals':[history([1,'01.01.2026 00:00',1000,True])]})
        self.assertEqual(r['totals'][0]['month'],'2026-12')
        self.assertEqual(r['totals'][0]['bank'],500)
        self.assertEqual(r['totals'][0]['overstatement'],500)
        self.assertEqual(r['checks']['assigned_payments'],1)

    def test_unknown_tariff_does_not_become_zero_adjustment(self):
        r=audit(fixture(),{'terminals':[history([1,'01.12.2026 00:00',1000,True])]})
        self.assertIsNone(r['totals'][0]['revenue_reconstructed'])
        self.assertEqual(r['totals'][0]['unknown_amount'],500)

    def test_negative_cash_is_flagged_and_not_clamped(self):
        d=fixture();s=d['services'][0];s.update(game_counter=20,new_games='10',revenue='200',cash_amount='-300')
        r=audit(d,{'terminals':[history([1,'01.01.2026 00:00',1000,True])]})
        self.assertIn('cashless_games_exceed_total_games',r['details'][0]['flags'])
        self.assertEqual(r['details'][0]['cash_reconstructed'],-800)

    def test_duplicate_provider_id_is_rejected(self):
        d=fixture();d['payments'].append(dict(d['payments'][0],id=6))
        with self.assertRaisesRegex(ValueError,'Duplicate'):
            audit(d,{'terminals':[]})

    def test_price_snapshot_used_instead_of_current_machine_price(self):
        d=fixture();s=d['services'][0];s.update(price_per_game_snapshot='10',revenue='1000',cash_amount='500')
        r=audit(d,{'terminals':[history([1,'01.01.2026 00:00',2000,True])]})
        self.assertEqual(r['totals'][0]['revenue_reconstructed'],1250)
        self.assertEqual(r['totals'][0]['overstatement'],-250)


if __name__=='__main__':
    unittest.main()
