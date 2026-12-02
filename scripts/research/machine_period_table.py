"""Service-month table from frozen report inputs and a fresh provider export.

No database connection or stored cashless amount/transaction is used. Current
provider controller identity is resolved only through dated terminal bindings;
unresolved sales remain explicit exceptions, never invented zero receipts.
"""
import argparse
import calendar
import collections
import datetime as dt
import json
from decimal import Decimal
from pathlib import Path


def at(value):
    result = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    assert result.tzinfo is not None, 'Timestamp must include timezone'
    return result


def money(value):
    return format(value, '.2f')


def contains(row, time):
    return at(row['started_at']) <= time and (not row.get('ended_at') or time < at(row['ended_at']))


def build(report, provider, month):
    year, number = map(int, month.split('-'))
    first = dt.date(year, number, 1)
    last = dt.date(year, number, calendar.monthrange(year, number)[1])
    places = {p['id']: p for p in report['placements']}
    terminals = {t['serial']: t['id'] for t in report['terminals']}
    chains = collections.defaultdict(list)
    assert len({s['id'] for s in report['services']}) == len(report['services'])
    for service in report['services']:
        chains[service['placement_id']].append(service)
    intervals = []
    for place_id, chain in chains.items():
        previous = places[place_id]['started_at']
        for service in sorted(chain, key=lambda s: (at(s['occurred_at']), s['id'])):
            if first.isoformat() <= service['service_date'] <= last.isoformat():
                assert at(previous) < at(service['occurred_at']), 'Invalid service interval'
                assert places[place_id]['machine_number'] == service['machine_number']
                intervals.append({**{k: service[k] for k in (
                    'id', 'machine_number', 'placement_id', 'service_date', 'occurred_at',
                    'new_games', 'revenue', 'price_per_game_snapshot')},
                    'from': previous, 'address': places[place_id]['address'],
                    'source_cashless': Decimal(0), 'payment_count': 0})
            previous = service['occurred_at']
    assert intervals, 'No report services'
    assert provider['read_only'] and provider['pagination_exhausted']
    assert at(provider['from']) <= min(at(s['from']) for s in intervals)
    assert at(provider['until']) >= max(at(s['occurred_at']) for s in intervals)
    inventory = {m['machineId']: m for m in provider['selected_machines']}
    assert len(inventory) == len(provider['selected_machines'])
    assert len({p['id'] for p in provider['payments']}) == len(provider['payments']), 'Duplicate provider ID'
    exceptions, assigned, outside = [], [], []
    stale_location_payment_count = 0
    by_placement = collections.defaultdict(list)
    for service in intervals:
        by_placement[service['placement_id']].append(service)
    for sale in provider['payments']:
        time = at(sale['occurred_at'])
        amount = Decimal(str(sale['amount']))
        assert amount.is_finite() and amount >= 0
        assert at(provider['from']) <= time < at(provider['until'])
        machine = inventory[sale['machine_id']]
        serial = sale['current_serial']
        assert serial == machine['serial'], 'Provider controller changed during export'
        bindings = [b for b in report['bindings'] if b['terminal_id'] == terminals.get(serial) and contains(b, time)]
        eligible = [p for p in places.values() if len(bindings) == 1
                    and p['machine_number'] == bindings[0]['machine_number'] and contains(p, time)]
        if len(eligible) != 1:
            exceptions.append({**sale, 'provider_name': machine.get('name'),
                               'reason': 'Нет однозначной исторической привязки терминала и установки'})
            continue
        # Older imported bindings may still carry a placeholder location. The
        # dated machine placement owns the report address, as in the main audit.
        if eligible[0]['location_id'] != bindings[0]['location_id']:
            stale_location_payment_count += 1
        owners = [s for s in by_placement[eligible[0]['id']]
                  if at(s['from']) <= time < at(s['occurred_at'])]
        assert len(owners) <= 1, 'Payment belongs to multiple report services'
        if owners:
            owner = owners[0]
            owner['source_cashless'] += amount
            owner['payment_count'] += 1
            assigned.append({**sale, 'service_id': owner['id'], 'placement_id': owner['placement_id'],
                             'machine_number': owner['machine_number']})
        else:
            outside.append({**sale, 'machine_number': eligible[0]['machine_number']})
    grouped = collections.defaultdict(list)
    for service in intervals:
        grouped[service['placement_id']].append(service)
    rows = []
    for place_id, services in grouped.items():
        services.sort(key=lambda s: (at(s['occurred_at']), s['id']))
        revenue = sum((Decimal(str(s['revenue'])) for s in services), Decimal(0))
        cashless = sum((s['source_cashless'] for s in services), Decimal(0))
        prices = sorted({Decimal(str(s['price_per_game_snapshot'])) for s in services})
        rows.append({'machine_number': services[0]['machine_number'], 'placement_id': place_id,
                     'address': services[0]['address'], 'first_service': services[0]['occurred_at'],
                     'last_service': services[-1]['occurred_at'], 'calculation_start': services[0]['from'],
                     'service_count': len(services),
                     'new_games': money(sum((Decimal(str(s['new_games'])) for s in services), Decimal(0))),
                     'revenue': money(revenue), 'cashless': money(cashless), 'cash': money(revenue-cashless),
                     'prices': [money(p) for p in prices],
                     'payment_count': sum(s['payment_count'] for s in services)})
    rows.sort(key=lambda r: (int(r['machine_number']) if r['machine_number'].isdigit() else float('inf'), r['machine_number'], r['placement_id']))
    for s in intervals:
        s['source_cashless'] = money(s['source_cashless'])
    def total(items):
        return money(sum((Decimal(str(p['amount'])) for p in items), Decimal(0)))
    assert len(assigned) + len(outside) + len(exceptions) == len(provider['payments'])
    return {'month': month, 'report_metadata': report.get('metadata'),
            'provider_checked_at': provider['checked_at'], 'provider_from': provider['from'],
            'provider_until': provider['until'], 'provider_pages': provider['pages'],
            'cashless_source': 'Fresh iVend/Avend CASHLESS transactions; no stored payment amounts or IDs',
            'current_controller_identity_limit': 'Provider current controller UID requires historical binding; replacements need separate evidence',
            'rows': rows, 'intervals': sorted(intervals, key=lambda s: (s['machine_number'], at(s['occurred_at']))),
            'assigned_payments': assigned, 'exceptions': exceptions,
            'totals': {'machines': len({r['machine_number'] for r in rows}), 'placements': len(rows),
                       'services': len(intervals), 'new_games': money(sum((Decimal(r['new_games']) for r in rows), Decimal(0))),
                       'revenue': money(sum((Decimal(r['revenue']) for r in rows), Decimal(0))),
                       'cashless': total(assigned), 'cash': money(sum((Decimal(r['cash']) for r in rows), Decimal(0))),
                       'assigned_payments': len(assigned), 'outside_payments': len(outside),
                       'outside_cashless': total(outside), 'unresolved_payments': len(exceptions),
                       'unresolved_cashless': total(exceptions),
                       'binding_location_differences': stale_location_payment_count,
                       'october_in_report': total([p for p in assigned if at(p['occurred_at']).astimezone(dt.timezone(dt.timedelta(hours=3))).date() < first])}}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument('provider', type=Path)
    parser.add_argument('month')
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    result = build(json.loads(args.report.read_text()), json.loads(args.provider.read_text()), args.month)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2)+'\n')
    print(json.dumps(result['totals'], ensure_ascii=False))
