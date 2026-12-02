"""Compare revenue with two endpoint counters; never rebuild intermediate deltas.

Input is a private snapshot from endpoint-revenue-extract.sql. Only aggregate
stored revenue and recorded tests are read from interior services for comparison.
Mixed tariffs/divisors and interleaved technicians are explicitly unresolved.
"""
import argparse
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path


def dec(value):
    return Decimal(str(value))


def money(value):
    return dec(value).quantize(Decimal('.01'), rounding=ROUND_HALF_UP)


def parameters(service):
    return dec(service['price_per_game_snapshot']), dec(service['counter_divisor_applied'])


def compare(chain, selected, placement, mode):
    first, last = selected[0], selected[-1]
    first_index, last_index = chain.index(first), chain.index(last)
    if mode == 'first_inside':
        opening = first
        covered = chain[first_index + 1:last_index + 1]
        chosen = selected[1:]
    else:
        opening = chain[first_index - 1] if first_index else None
        covered = chain[first_index:last_index + 1]
        chosen = selected
    opening_counter = dec(opening['game_counter'] if opening else placement['initial_game_counter'])
    growth = dec(last['game_counter']) - opening_counter
    chosen_ids = {s['id'] for s in chosen}
    foreign = [s['id'] for s in covered if s['id'] not in chosen_ids]
    tariffs = sorted({parameters(s) for s in covered})
    stored = sum((dec(s['revenue']) for s in covered), Decimal(0))
    test_value = sum((dec(s['test_games']) * parameters(s)[0] for s in covered), Decimal(0))
    # No interior game_counter is used in this calculation.
    variants = []
    for label, service in [('first', covered[0] if covered else first), ('last', last)]:
        price, divisor = parameters(service)
        gross = money(growth / divisor * price)
        variants.append({'tariff': label, 'price': price, 'divisor': divisor,
                         'gross': gross, 'net_after_recorded_tests': gross - test_value,
                         'difference_from_stored': gross - test_value - stored})
    row = {
        'machine_number': first['machine_number'], 'placement_id': first['placement_id'],
        'mode': mode, 'first_inside_id': first['id'], 'first_inside_at': first['occurred_at'],
        'opening_id': opening['id'] if opening else None,
        'opening_at': opening['occurred_at'] if opening else placement['started_at'],
        'opening_counter': opening_counter, 'closing_id': last['id'],
        'closing_at': last['occurred_at'], 'closing_counter': dec(last['game_counter']),
        'counter_growth': growth, 'covered_services': len(covered),
        'recorded_tests': sum((dec(s['test_games']) for s in covered), Decimal(0)),
        'recorded_test_value': test_value, 'stored_revenue': stored,
        'stored_before_tests': stored + test_value,
        'selected_revenue': sum((dec(s['revenue']) for s in chosen), Decimal(0)),
        'parameters': tariffs, 'foreign_service_ids': foreign, 'variants': variants,
        'resolved': len(tariffs) <= 1 and not foreign,
        'single_reading_inside': first['id'] == last['id'],
    }
    row['reason'] = ('interleaved_technicians' if foreign else
                     'variable_tariff_or_divisor' if len(tariffs) > 1 else 'constant_parameters')
    return row


def summarize(rows):
    resolved = [r for r in rows if r['resolved']]
    return {
        'placements': len(rows), 'resolved': len(resolved),
        'unresolved': len(rows) - len(resolved),
        'resolved_stored_revenue': sum((r['stored_revenue'] for r in resolved), Decimal(0)),
        'resolved_endpoint_gross': sum((r['variants'][0]['gross'] for r in resolved), Decimal(0)),
        'resolved_test_value': sum((r['recorded_test_value'] for r in resolved), Decimal(0)),
        'resolved_endpoint_net': sum((r['variants'][0]['net_after_recorded_tests'] for r in resolved), Decimal(0)),
        'resolved_difference': sum((r['variants'][0]['difference_from_stored'] for r in resolved), Decimal(0)),
        'mismatched_machines': [r['machine_number'] for r in resolved
                                if r['variants'][0]['difference_from_stored'] != 0],
        'unresolved_machines': [r['machine_number'] for r in rows if not r['resolved']],
        'all_stored_revenue': sum((r['selected_revenue'] for r in rows), Decimal(0)),
        'all_stored_test_value': sum((r['recorded_test_value'] for r in rows), Decimal(0)),
        'all_first_tariff_gross': sum((r['variants'][0]['gross'] for r in rows), Decimal(0)),
        'all_last_tariff_gross': sum((r['variants'][1]['gross'] for r in rows), Decimal(0)),
    }


def audit(data, from_date, to_date):
    if data['metadata']['read_only'] != 'on':
        raise ValueError('Snapshot must come from a read-only transaction')
    chains = defaultdict(list)
    for s in data['services']:
        chains[s['placement_id']].append(s)
    for chain in chains.values():
        chain.sort(key=lambda s: (s['occurred_at'], s['id']))
    places = {p['id']: p for p in data['placements']}

    def period(start, end, technician=None):
        result = {}
        for mode in ('first_inside', 'opening_before_period'):
            rows = []
            for pid, chain in sorted(chains.items()):
                selected = [s for s in chain if start <= s['service_date'] <= end
                            and (technician is None or s['technician_id'] == technician)]
                if selected:
                    rows.append(compare(chain, selected, places[pid], mode))
            result[mode] = {'summary': summarize(rows), 'rows': rows}
        return result

    return {'metadata': data['metadata'], 'from': from_date, 'to': to_date,
            'month': period(from_date, to_date),
            'collections': [{**c, 'result': period(c['period_from'], c['period_to'], c['technician_id'])}
                            for c in data.get('collections', [])
                            if from_date <= c['period_from'] and c['period_to'] <= to_date]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('snapshot', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--from-date', required=True)
    parser.add_argument('--to-date', required=True)
    args = parser.parse_args()
    data = json.loads(args.snapshot.read_text(), parse_float=Decimal)
    result = audit(data, args.from_date, args.to_date)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2, default=str) + '\n')
    args.output.chmod(0o600)
    print(json.dumps({mode: value['summary'] for mode, value in result['month'].items()},
                     ensure_ascii=False, indent=2, default=str))


if __name__ == '__main__':
    main()
