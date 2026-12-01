import copy
import unittest

from cashless_period_audit import audit


def fixture():
    times = ['2026-10-31T10:00:00Z', '2026-11-02T10:00:00Z',
             '2026-11-05T10:00:00Z', '2026-12-01T10:00:00Z']
    services = []
    for i, time in enumerate(times):
        services.append({'id': i + 1, 'machine_number': 'A', 'placement_id': 1,
                         'service_date': time[:10], 'occurred_at': time,
                         'period_start': times[i - 1] if i else '2026-10-20T00:00:00Z',
                         'cashless_amount': '200' if i in (1, 2) else '0'})
    transaction_times = [times[0], '2026-11-02T09:59:59.999Z', times[1],
                         '2026-11-05T09:59:59.999Z', times[2]]
    payments, source = [], []
    for i, time in enumerate(transaction_times):
        payments.append({'id': i, 'provider': 'ivend', 'provider_transaction_id': str(i),
                         'terminal_external_id': 'T1', 'occurred_at': time, 'amount': '100',
                         'match_status': 'MATCHED', 'matched_machine_number': 'A',
                         'matched_placement_id': 1, 'matched_location_id': 1,
                         'source_machine_id': '91'})
        source.append({'id': str(i), 'occurred_at': time, 'amount': '100',
                       'machine_id': 91, 'current_serial': 'T1'})
    snapshot = {
        'metadata': {'read_only': 'on', 'from_at': times[0],
                     'until_at': '2026-12-01T00:00:00Z', 'calendar_start': '2026-11-01T00:00:00Z'},
        'terminals': [{'id': 1, 'serial': 'T1'}],
        'placements': [{'id': 1, 'machine_number': 'A', 'location_id': 1, 'address': 'Address A',
                        'started_at': '2026-10-20T00:00:00Z', 'ended_at': None}],
        'bindings': [{'terminal_id': 1, 'machine_number': 'A', 'location_id': 1,
                      'started_at': '2026-10-20T00:00:00Z', 'ended_at': None}],
        'service_intervals': services, 'report_intervals': copy.deepcopy(services[1:3]),
        'payments': payments,
    }
    provider = {'read_only': True, 'pagination_exhausted': True,
                'from': times[0], 'until': '2026-12-01T00:00:00Z',
                'checked_at': '2026-12-01T18:00:00Z', 'payments': source,
                'inventory': [{'machineId': 91, 'serial': 'T1'}],
                'group_machines': [{'machineId': 91, 'serial': 'T1'}],
                'selected_machines': [{'machineId': 91, 'serial': 'T1'}], 'pages': 2}
    return snapshot, provider


class CashlessPeriodAuditTest(unittest.TestCase):
    def test_exact_boundaries_and_october_carry_do_not_double_count(self):
        snapshot, provider = fixture()
        result = audit(snapshot, provider)
        self.assertEqual(result['report_cashless'], '400.00')
        self.assertEqual(result['provider_interval_cashless'], '400.00')
        self.assertEqual(result['october_included'], {'count': 1, 'amount': '100.00'})
        self.assertEqual(result['november_outside_report'], {'count': 1, 'amount': '100.00'})
        self.assertEqual(result['payments_at_exact_service_time'], ['2', '4'])
        self.assertEqual(result['double_assignments'], [])
        self.assertEqual(result['service_differences'], [])
        self.assertEqual(result['mapping_errors'], [])

    def test_offsetting_saved_errors_are_detected_despite_equal_month_total(self):
        snapshot, provider = fixture()
        snapshot['report_intervals'][0]['cashless_amount'] = '300'
        snapshot['report_intervals'][1]['cashless_amount'] = '100'
        result = audit(snapshot, provider)
        self.assertEqual(result['report_cashless'], result['provider_interval_cashless'])
        self.assertEqual(len(result['service_differences']), 2)

    def test_terminal_transfer_uses_historical_half_open_binding(self):
        snapshot, provider = fixture()
        boundary = '2026-11-02T10:00:00Z'
        snapshot['bindings'][0]['ended_at'] = boundary
        snapshot['bindings'].append({'terminal_id': 1, 'machine_number': 'B', 'location_id': 2,
                                     'started_at': boundary, 'ended_at': None})
        snapshot['placements'].append({'id': 2, 'machine_number': 'B', 'location_id': 2,
                                       'address': 'Address B', 'started_at': boundary, 'ended_at': None})
        result = audit(snapshot, provider)
        self.assertEqual({e['id'] for e in result['mapping_errors']}, {'2', '3', '4'})
        self.assertEqual(len(result['service_differences']), 1)

    def test_missing_source_payment_in_closed_interval_is_reported(self):
        snapshot, provider = fixture()
        provider['payments'].append({'id': 'missing', 'occurred_at': '2026-11-04T12:00:00Z',
                                     'amount': '100', 'machine_id': 91, 'current_serial': 'T1'})
        result = audit(snapshot, provider)
        self.assertEqual(result['provider_missing_inside_report'], {'count': 1, 'amount': '100.00'})
        self.assertEqual(result['service_differences'][0]['missing_ids'], ['missing'])


if __name__ == '__main__':
    unittest.main()
