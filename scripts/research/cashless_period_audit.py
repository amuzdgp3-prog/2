"""Audit a frozen local ledger against a fresh iVend export without database writes."""
import argparse
import bisect
import collections
import datetime as dt
import json
from decimal import Decimal
from pathlib import Path


def at(value):
    return dt.datetime.fromisoformat(value.replace('Z', '+00:00'))


def money(value):
    return format(value, '.2f')


def total(rows):
    return sum((Decimal(str(row['amount'])) for row in rows), Decimal(0))


def audit(snapshot, provider):
    meta = snapshot['metadata']
    assert meta['read_only'] == 'on' and provider['read_only']
    assert provider['pagination_exhausted']
    assert at(meta['from_at']) == at(provider['from'])
    assert at(meta['until_at']) == at(provider['until'])
    start, end = at(meta['calendar_start']), at(meta['until_at'])
    terminals = {t['serial']: t for t in snapshot['terminals']}
    placements = {p['id']: p for p in snapshot['placements']}
    by_terminal = collections.defaultdict(list)
    for binding in snapshot['bindings']:
        by_terminal[binding['terminal_id']].append(binding)
    chains = collections.defaultdict(list)
    for service in snapshot['service_intervals']:
        chains[service['placement_id']].append(service)
    for chain in chains.values():
        chain.sort(key=lambda s: (at(s['occurred_at']), s['id']))
    report = {s['id']: dict(s) for s in snapshot['report_intervals']}
    boundary_errors, invalid_intervals = [], []
    for service in report.values():
        chain = chains[service['placement_id']]
        index = next(i for i, row in enumerate(chain) if row['id'] == service['id'])
        previous = chain[index - 1]['occurred_at'] if index else placements[service['placement_id']]['started_at']
        if at(previous) != at(service['period_start']):
            boundary_errors.append(service['id'])
        service['independent_start'] = previous
        if at(previous) >= at(service['occurred_at']):
            invalid_intervals.append(service['id'])
    by_machine = collections.defaultdict(list)
    for service in report.values():
        by_machine[service['machine_number']].append(service)

    def contains(row, time):
        return at(row['started_at']) <= time and (not row['ended_at'] or time < at(row['ended_at']))

    def historical(serial, time):
        terminal = terminals.get(serial)
        bindings = [b for b in by_terminal[terminal['id']] if contains(b, time)] if terminal else []
        if len(bindings) != 1:
            return None, 'unknown terminal' if not terminal else 'no unique historical binding'
        binding = bindings[0]
        places = [p for p in placements.values() if p['machine_number'] == binding['machine_number'] and contains(p, time)]
        if len(places) != 1:
            return None, 'no unique historical placement'
        return (binding, places[0]), None

    def closing_service(placement, time):
        chain = chains.get(placement['id'], [])
        index = bisect.bisect_right([at(s['occurred_at']) for s in chain], time)
        if index < len(chain):
            service = chain[index]
            if at(service['period_start']) <= time:
                return service
        return None

    payments = snapshot['payments']
    ivend = {str(t['provider_transaction_id']): t for t in payments if t['provider'] == 'ivend'}
    source = {t['id']: t for t in provider['payments']}
    assert len(ivend) == sum(t['provider'] == 'ivend' for t in payments)
    assert len(source) == len(provider['payments'])
    actual_service = collections.defaultdict(list)
    source_service = collections.defaultdict(list)
    mapping_errors, double_assignments, time_or_amount_errors, source_id_errors = [], [], [], []
    exact_boundary_payments = []
    for payment in payments:
        time = at(payment['occurred_at'])
        identity = str(payment['provider_transaction_id'])
        expected, reason = historical(payment['terminal_external_id'], time)
        if expected:
            binding, place = expected
            if (payment['match_status'] != 'MATCHED' or payment['matched_machine_number'] != binding['machine_number']
                    or payment['matched_placement_id'] != place['id'] or payment['matched_location_id'] != binding['location_id']):
                mapping_errors.append({'id': identity, 'reason': 'stored mapping differs from historical binding'})
        elif payment['match_status'] == 'MATCHED':
            mapping_errors.append({'id': identity, 'reason': reason})
        owners = [s for s in by_machine[payment['matched_machine_number']]
                  if payment['match_status'] == 'MATCHED'
                  and at(s['independent_start']) <= time < at(s['occurred_at'])]
        if len(owners) > 1:
            double_assignments.append(identity)
        for service in owners:
            actual_service[service['id']].append(payment)
        if any(time == at(s['occurred_at']) for s in by_machine[payment['matched_machine_number']]):
            exact_boundary_payments.append(identity)

    missing, local_only, unresolved_source = [], [], []
    old_serials = 0
    for identity, sale in source.items():
        time = at(sale['occurred_at'])
        existing = ivend.get(identity)
        if existing:
            if at(existing['occurred_at']) != time or Decimal(str(existing['amount'])) != Decimal(str(sale['amount'])):
                time_or_amount_errors.append(identity)
            if existing['source_machine_id'] and int(existing['source_machine_id']) != sale['machine_id']:
                source_id_errors.append(identity)
            if existing['terminal_external_id'] != sale['current_serial']:
                old_serials += 1
        # An existing provider ID retains the imported historical terminal if the
        # cabinet's current device has changed. Missing rows use current identity
        # only when an actual historical binding covers their timestamp.
        serial = existing['terminal_external_id'] if existing else sale['current_serial']
        expected, reason = historical(serial, time)
        owner = closing_service(expected[1], time) if expected else None
        if owner and owner['id'] in report:
            source_service[owner['id']].append(sale)
        if not existing:
            histories = by_terminal[terminals[serial]['id']] if serial in terminals else []
            item = {**sale, 'serial': serial, 'machine': expected[0]['machine_number'] if expected else None,
                    'historical_machine_hints': sorted({b['machine_number'] for b in histories}),
                    'report_service_id': owner['id'] if owner and owner['id'] in report else None,
                    'reason': reason, 'calendar_november': start <= time < end}
            missing.append(item)
        if not expected:
            unresolved_source.append({'id': identity, 'serial': serial, 'reason': reason, 'amount': sale['amount']})
    local_only = [t for identity, t in ivend.items() if identity not in source]
    service_differences, service_rows = [], []
    for service in report.values():
        local_rows = actual_service[service['id']]
        provider_rows = source_service[service['id']]
        saved = Decimal(str(service['cashless_amount']))
        ledger, external = total(local_rows), total(provider_rows)
        local_ids = {str(t['provider_transaction_id']) for t in local_rows if t['provider'] == 'ivend'}
        source_ids = {t['id'] for t in provider_rows}
        row = {'id': service['id'], 'machine': service['machine_number'],
               'address': placements[service['placement_id']]['address'],
               'from': service['independent_start'], 'until': service['occurred_at'],
               'saved': money(saved), 'local': money(ledger), 'provider': money(external),
               'local_count': len(local_rows), 'source_count': len(provider_rows),
               'missing_ids': sorted(source_ids - local_ids), 'extra_ids': sorted(local_ids - source_ids)}
        service_rows.append(row)
        if saved != ledger or ledger != external or local_ids != source_ids:
            service_differences.append(row)
    included = [t for rows in actual_service.values() for t in rows]
    included_ids = {t['id'] for t in included}
    incoming = [t for t in included if at(t['occurred_at']) < start]
    included_nov = [t for t in included if start <= at(t['occurred_at']) < end]
    calendar = [t for t in payments if start <= at(t['occurred_at']) < end]
    tail = [t for t in calendar if t['id'] not in included_ids]
    assert total(calendar) + total(incoming) - total(tail) == total(included)
    missing_inside = [t for t in missing if t['report_service_id']]
    unknown_group = [m for m in provider['group_machines'] if m['serial'] not in terminals]
    unknown_group_ids = {m['machineId'] for m in unknown_group}
    unknown_group_payments = [t for t in source.values() if t['machine_id'] in unknown_group_ids]
    by_placement = collections.defaultdict(list)
    for t in tail:
        by_placement[t['matched_placement_id']].append(t)
    tails = []
    for placement_id, rows in by_placement.items():
        place = placements.get(placement_id)
        next_services = {closing_service(place, at(t['occurred_at']))['service_date']
                         if place and closing_service(place, at(t['occurred_at'])) else 'open' for t in rows}
        tails.append({'machine': place['machine_number'] if place else None,
                      'address': place['address'] if place else None, 'count': len(rows),
                      'amount': money(total(rows)), 'closing_dates': sorted(next_services)})
    return {
        'metadata': meta, 'provider_checked_at': provider['checked_at'], 'read_only': True,
        'services_checked': len(report), 'machines_checked': len({s['machine_number'] for s in report.values()}),
        'report_cashless': money(sum((Decimal(str(s['cashless_amount'])) for s in report.values()), Decimal(0))),
        'local_interval_cashless': money(total(included)),
        'provider_interval_cashless': money(sum((total(rows) for rows in source_service.values()), Decimal(0))),
        'included_payment_count': len(included),
        'calendar_payments': {'count': len(calendar), 'amount': money(total(calendar))},
        'october_included': {'count': len(incoming), 'amount': money(total(incoming))},
        'november_included': {'count': len(included_nov), 'amount': money(total(included_nov))},
        'november_outside_report': {'count': len(tail), 'amount': money(total(tail))},
        'boundary_errors': boundary_errors, 'invalid_intervals': invalid_intervals,
        'mapping_errors': mapping_errors, 'double_assignments': double_assignments,
        'service_differences': service_differences, 'source_amount_or_time_errors': time_or_amount_errors,
        'source_machine_id_errors': source_id_errors, 'payments_at_exact_service_time': exact_boundary_payments,
        'provider_missing_total': {'count': len(missing), 'amount': money(total(missing)), 'rows': missing},
        'provider_missing_inside_report': {'count': len(missing_inside), 'amount': money(total(missing_inside))},
        'local_only': {'count': len(local_only), 'amount': money(total(local_only))},
        'unresolved_source_payments': unresolved_source, 'historical_serial_differences': old_serials,
        'provider_inventory': {'account': len(provider['inventory']), 'group': len(provider['group_machines']),
                               'queried': len(provider['selected_machines']), 'pages': provider['pages'],
                               'unknown_group_terminals': unknown_group,
                               'unknown_group_payments': {'count': len(unknown_group_payments), 'amount': money(total(unknown_group_payments))}},
        'open_or_december_tails': sorted(tails, key=lambda x: Decimal(x['amount']), reverse=True),
        'service_rows': service_rows,
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('snapshot', type=Path)
    parser.add_argument('provider', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    result = audit(json.loads(args.snapshot.read_text()), json.loads(args.provider.read_text()))
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({k: v for k, v in result.items() if k not in {
        'service_rows', 'open_or_december_tails', 'metadata', 'provider_missing_total', 'unresolved_source_payments'}}, ensure_ascii=False, indent=2))
