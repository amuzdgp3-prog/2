import copy
from decimal import Decimal as D
import unittest

from endpoint_revenue_audit import audit


def fixture():
    services = []
    for identifier, day, counter, tests, revenue in [
        (1, '2026-10-31', 100, 0, 1000),
        (2, '2026-11-03', 210, 1, 1090),
        (3, '2026-11-10', 430, 2, 2180),
        (4, '2026-11-20', 540, 1, 1090),
    ]:
        services.append(dict(id=identifier, service_date=day, occurred_at=day+'T12:00:00Z',
                             machine_number='fixture', placement_id=1, technician_id=7,
                             game_counter=counter, test_games=tests, revenue=revenue,
                             price_per_game_snapshot=10, counter_divisor_applied=1))
    return dict(metadata={'read_only': 'on'}, services=services,
                placements=[dict(id=1, initial_game_counter=0, started_at='2026-01-01T00:00:00Z')],
                collections=[dict(id=1, technician_id=7, period_from='2026-11-01', period_to='2026-11-30')])


class EndpointTests(unittest.TestCase):
    def run_audit(self, data=None):
        return audit(data or fixture(), '2026-11-01', '2026-11-30')

    def test_literal_first_excludes_receipts_of_first_visit(self):
        result = self.run_audit()['month']
        self.assertEqual(result['first_inside']['summary']['resolved_endpoint_net'], D(3270))
        self.assertEqual(result['opening_before_period']['summary']['resolved_endpoint_net'], D(4360))
        self.assertEqual(result['opening_before_period']['summary']['resolved_difference'], 0)

    def test_interior_counter_is_not_used_even_if_corrupted(self):
        data = fixture()
        data['services'][2]['game_counter'] = 999999
        result = self.run_audit(data)['month']['opening_before_period']['rows'][0]
        self.assertEqual(result['counter_growth'], 440)
        self.assertEqual(result['variants'][0]['net_after_recorded_tests'], D(4360))

    def test_mixed_price_is_unresolved_instead_of_assuming_last_price(self):
        data = fixture()
        data['services'][2]['price_per_game_snapshot'] = 20
        result = self.run_audit(data)['month']['opening_before_period']['rows'][0]
        self.assertFalse(result['resolved'])
        self.assertEqual(result['reason'], 'variable_tariff_or_divisor')

    def test_other_technician_between_edges_cannot_be_charged_to_bag(self):
        data = fixture()
        data['services'][2]['technician_id'] = 8
        result = self.run_audit(data)['collections'][0]['result']['opening_before_period']['rows'][0]
        self.assertFalse(result['resolved'])
        self.assertEqual(result['foreign_service_ids'], [3])

    def test_tests_after_division_and_no_input_mutation(self):
        data = fixture()
        for s in data['services']:
            s['counter_divisor_applied'] = 2
        original = copy.deepcopy(data)
        row = self.run_audit(data)['month']['opening_before_period']['rows'][0]
        self.assertEqual(row['variants'][0]['gross'], 2200)
        self.assertEqual(row['variants'][0]['net_after_recorded_tests'], 2160)
        self.assertEqual(data, original)


if __name__ == '__main__':
    unittest.main()
