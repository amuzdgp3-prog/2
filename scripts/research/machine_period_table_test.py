import copy
import unittest

from machine_period_table import build


def fixture():
    report = {
        'placements': [{'id': 1, 'machine_number': '1', 'location_id': 1, 'address': 'Test address',
                        'started_at': '2026-10-20T00:00:00Z', 'ended_at': None}],
        'terminals': [{'id': 1, 'serial': 'T1'}],
        'bindings': [{'terminal_id': 1, 'machine_number': '1', 'location_id': 1,
                      'started_at': '2026-10-20T00:00:00Z', 'ended_at': None}],
        'services': []}
    for i, time in enumerate(['2026-10-31T10:00:00Z', '2026-11-02T10:00:00Z', '2026-11-05T10:00:00Z']):
        report['services'].append({'id': i+1, 'placement_id': 1, 'machine_number': '1',
                                   'occurred_at': time, 'service_date': time[:10],
                                   'new_games': '10', 'revenue': str(100*(i+1)),
                                   'price_per_game_snapshot': str(10*(i+1)),
                                   'cashless_amount': 'DO NOT READ'})
    provider = {'read_only': True, 'pagination_exhausted': True,
                'checked_at': '2026-12-02T10:00:00Z', 'from': '2026-10-31T10:00:00Z',
                'until': '2026-11-30T21:00:00Z', 'pages': 3,
                'selected_machines': [{'machineId': 99, 'serial': 'T1', 'name': 'Test'}], 'payments': []}
    for i, time in enumerate(['2026-10-31T10:00:00Z', '2026-11-02T10:00:00Z', '2026-11-05T10:00:00Z']):
        provider['payments'].append({'id': str(i), 'machine_id': 99, 'current_serial': 'T1',
                                     'occurred_at': time, 'amount': '100'})
    return report, provider


class MachinePeriodTableTest(unittest.TestCase):
    def test_october_baseline_boundaries_and_variable_prices(self):
        report, provider = fixture()
        result = build(report, provider, '2026-11')
        row = result['rows'][0]
        self.assertEqual(row['first_service'], '2026-11-02T10:00:00Z')
        self.assertEqual(row['calculation_start'], '2026-10-31T10:00:00Z')
        self.assertEqual(row['last_service'], '2026-11-05T10:00:00Z')
        self.assertEqual((row['new_games'], row['revenue'], row['cashless'], row['cash']),
                         ('20.00', '500.00', '200.00', '300.00'))
        self.assertEqual(row['prices'], ['20.00', '30.00'])
        self.assertEqual(result['totals']['outside_payments'], 1)
        self.assertEqual(result['totals']['october_in_report'], '100.00')
        self.assertEqual([p['service_id'] for p in result['assigned_payments']], [2, 3])

    def test_never_reads_stored_cashless_or_ledger(self):
        report, provider = fixture()
        expected = build(report, provider, '2026-11')
        for s in report['services']:
            s['cashless_amount'] = 999999
        report['payments'] = [{'amount': 999999, 'provider_transaction_id': '0'}]
        self.assertEqual(build(report, provider, '2026-11'), expected)

    def test_unbound_provider_sales_are_explicit_exceptions(self):
        report, provider = fixture()
        report['bindings'][0]['started_at'] = '2026-11-01T00:00:00Z'
        result = build(report, provider, '2026-11')
        self.assertEqual(result['totals']['unresolved_payments'], 1)
        self.assertEqual(result['totals']['unresolved_cashless'], '100.00')
        self.assertEqual(result['totals']['cashless'], '100.00')

    def test_terminal_transfer_uses_binding_and_placement_location(self):
        report, provider = fixture()
        boundary = '2026-11-02T10:00:00Z'
        report['bindings'][0]['ended_at'] = boundary
        report['bindings'].append({'terminal_id': 1, 'machine_number': '2', 'location_id': 2,
                                   'started_at': boundary, 'ended_at': None})
        report['placements'].append({'id': 2, 'machine_number': '2', 'location_id': 2,
                                     'address': 'Second address', 'started_at': boundary, 'ended_at': None})
        report['services'].append({'id': 4, 'placement_id': 2, 'machine_number': '2',
                                   'occurred_at': '2026-11-06T10:00:00Z', 'service_date': '2026-11-06',
                                   'new_games': '20', 'revenue': '400', 'price_per_game_snapshot': '20'})
        result = build(report, provider, '2026-11')
        self.assertEqual([r['cashless'] for r in result['rows']], ['100.00', '200.00'])
        self.assertEqual(result['totals']['unresolved_payments'], 0)

    def test_legacy_location_placeholder_does_not_override_machine_placement(self):
        report, provider = fixture()
        report['bindings'][0]['location_id'] = 999
        result = build(report, provider, '2026-11')
        self.assertEqual(result['rows'][0]['cashless'], '200.00')
        self.assertEqual(result['rows'][0]['address'], 'Test address')
        self.assertEqual(result['totals']['binding_location_differences'], 3)

    def test_incomplete_pagination_duplicate_ids_and_short_window_rejected(self):
        for change in ['pagination', 'duplicate', 'window']:
            report, provider = fixture()
            if change == 'pagination':
                provider['pagination_exhausted'] = False
            elif change == 'duplicate':
                provider['payments'].append(copy.deepcopy(provider['payments'][0]))
            else:
                provider['from'] = '2026-11-01T00:00:00Z'
            with self.assertRaises(AssertionError):
                build(report, provider, '2026-11')


if __name__ == '__main__':
    unittest.main()
