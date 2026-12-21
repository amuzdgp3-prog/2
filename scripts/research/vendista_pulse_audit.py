"""Read-only arithmetic over frozen service/payment data and reviewed Vendista histories.

Output is a tariff-based reconstruction, never proof of played games or counted cash.
Only the cashless part is repriced; cash uses each service's historical price.
"""
import argparse
from collections import defaultdict
from datetime import datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
from zoneinfo import ZoneInfo

D = lambda value: Decimal(str(value))
ZERO = Decimal(0)
CENT = Decimal('.01')
MSK = ZoneInfo('Europe/Moscow')


def moment(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def sent_time(value):
    return datetime.strptime(value, '%d.%m.%Y %H:%M').replace(tzinfo=MSK)


def vendista_id(serial):
    if not isinstance(serial, str) or not serial.startswith('50') or not serial[2:].isdigit():
        raise ValueError('Terminal serial must start with the explicitly confirmed prefix 50')
    return int(serial[2:])


def rate_events(history):
    delivered = sorted((r for r in history['denominations'] if r[3]),
                       key=lambda r: (sent_time(r[1]), -int(r[0])))
    events = []
    for row, sent, kopeks, _ in delivered:
        rate = D(kopeks) / 100
        if rate <= 0:
            events.append((sent_time(sent), None))
        elif not events or events[-1][1] != rate:
            events.append((sent_time(sent), rate))
    return events


def payment_rates(at, history):
    """Nominal rate at sent time; alternatives allow documented delivery within 24h.

    One extra minute covers the UI's missing seconds. Repeated same-value commands
    do not erase an earlier transition's uncertainty. An unknown prior rate remains
    unknown, rather than silently becoming the first rate in the visible history.
    """
    events = rate_events(history)
    prior = None
    possible = set()
    nominal = None
    for changed, rate in events:
        if changed > at:
            break
        nominal = rate
        possible = {rate}
        if at < changed + timedelta(days=1, minutes=1):
            possible.add(prior)
        prior = rate
    for start, finish in history.get('reset_gaps', []):
        if sent_time(start) <= at < sent_time(finish) + timedelta(days=1, minutes=1):
            return nominal, {None}
    return nominal, possible or {None}


def reconstruct(system_revenue, price, games, payments):
    """payments: (rubles, rubles per counter-equivalent paid game)."""
    bank = sum((amount for amount, rate in payments), ZERO)
    bank_games = sum((amount / rate for amount, rate in payments), ZERO)
    cash_games = games - bank_games
    delta = price * bank_games - bank
    corrected = system_revenue - delta
    return dict(bank=bank, bank_games=bank_games, cash_games=cash_games,
                corrected=corrected, overstatement=delta,
                cash_reconstructed=cash_games * price)


def audit(dataset, evidence):
    terminals = {t['id']: t for t in dataset['terminals']}
    histories = {h['terminal']: h for h in evidence['terminals']}
    placements = {p['id']: p for p in dataset['placements']}
    bindings = dataset['bindings']
    payments_by_machine = defaultdict(list)
    identity = set()
    for p in dataset['payments']:
        key = (p['provider'], p['provider_transaction_id'])
        if key in identity:
            raise ValueError('Duplicate provider transaction ID')
        identity.add(key)
        if p['match_status'] == 'MATCHED':
            payments_by_machine[p['matched_machine_number']].append(p)
    used = set()
    details = []
    for s in dataset['services']:
        start, end = moment(s['period_start']), moment(s['occurred_at'])
        price, games, revenue = map(D, (s['price_per_game_snapshot'], s['new_games'], s['revenue']))
        divisor = D(s['counter_divisor_applied'] or 1)
        calculated_games = ((D(s['game_counter']) - D(s['previous_counter'])) / divisor
                            - D(s['test_games'])).quantize(Decimal('.0001'), rounding=ROUND_HALF_UP)
        flags = []
        if calculated_games != games or (games * price).quantize(CENT, rounding=ROUND_HALF_UP) != revenue:
            flags.append('stored_counter_arithmetic_mismatch')
        chosen = [p for p in payments_by_machine[s['machine_number']]
                  if start <= moment(p['occurred_at']) < end]
        known, all_rates = [], set()
        amount10 = amount20 = unknown = uncertain_amount = ZERO
        min_delta = max_delta = ZERO
        uncertain_count = fractional = 0
        terminal_ids = set()
        for p in chosen:
            if p['id'] in used:
                raise ValueError('Payment counted in overlapping service intervals')
            used.add(p['id'])
            amount, at = D(p['amount']), moment(p['occurred_at'])
            terminal = terminals.get(p['terminal_id'])
            if amount < 0 or p['payment_type'] != 'CASHLESS':
                flags.append('unsupported_payment_type_or_refund')
                unknown += amount
                continue
            if not terminal:
                flags.append('missing_terminal')
                unknown += amount
                continue
            device = vendista_id(terminal['serial'])
            terminal_ids.add(device)
            relevant = [b for b in bindings if b['terminal_id'] == p['terminal_id']
                        and moment(b['started_at']) <= at
                        and (b['ended_at'] is None or at < moment(b['ended_at']))]
            if len(relevant) != 1 or relevant[0]['machine_number'] != s['machine_number']:
                flags.append('historical_binding_mismatch')
            if p['matched_placement_id'] != s['placement_id']:
                flags.append('matched_placement_differs')
            h = histories.get(device)
            if h is None:
                flags.append('missing_terminal_history')
                unknown += amount
                continue
            rate, alternatives = payment_rates(at, h)
            if rate is None:
                flags.append('unknown_tariff')
                unknown += amount
                continue
            known.append((amount, rate))
            all_rates.add(rate)
            amount10 += amount if rate == 10 else ZERO
            amount20 += amount if rate == 20 else ZERO
            if amount / rate != (amount / rate).to_integral_value():
                fractional += 1
            if len(alternatives) != 1 or None in alternatives:
                uncertain_count += 1
                uncertain_amount += amount
            if None in alternatives:
                flags.append('delivery_or_reset_rate_unknown')
            else:
                deltas = [price * amount / r - amount for r in alternatives]
                min_delta += min(deltas)
                max_delta += max(deltas)
        calc = reconstruct(revenue, price, games, known)
        all_bank = sum((D(p['amount']) for p in chosen), ZERO)
        if all_bank != D(s['cashless_amount']):
            flags.append('stored_cashless_differs_from_frozen_payments')
        if calc['cash_games'] < 0:
            flags.append('cashless_games_exceed_total_games')
        if fractional:
            flags.append('nonintegral_payment_impulses')
        if unknown:
            flags.append('incomplete_rate_coverage')
        complete = unknown == 0 and not any(f in flags for f in (
            'unknown_tariff', 'missing_terminal', 'missing_terminal_history',
            'unsupported_payment_type_or_refund'))
        detail = dict(service_id=s['id'], machine=s['machine_number'], placement_id=s['placement_id'],
                      address=placements[s['placement_id']]['address'], month=s['service_date'][:7],
                      service_date=s['service_date'], start=s['period_start'], end=s['occurred_at'],
                      terminals=sorted(terminal_ids), price=price, divisor=divisor, games=games,
                      revenue_system=revenue, cash_system_saved=D(s['cash_amount']),
                      cashless_system_saved=D(s['cashless_amount']), bank=all_bank,
                      amount10=amount10, amount20=amount20, games10=amount10 / 10,
                      games20=amount20 / 20, unknown_amount=unknown, payment_count=len(chosen),
                      uncertain_count=uncertain_count, uncertain_amount=uncertain_amount,
                      nonintegral_payments=fractional, flags=sorted(set(flags)), rate_coverage_complete=complete,
                      known_overstatement=calc['overstatement'],
                      overstatement=calc['overstatement'] if complete else None,
                      revenue_reconstructed=calc['corrected'] if complete else None,
                      cash_reconstructed=calc['cash_reconstructed'] if complete else None,
                      cash_games=calc['cash_games'] if complete else None,
                      overstatement_low=min_delta if complete and 'delivery_or_reset_rate_unknown' not in flags else None,
                      overstatement_high=max_delta if complete and 'delivery_or_reset_rate_unknown' not in flags else None)
        details.append(detail)
    rows = []
    months = sorted({s['service_date'][:7] for s in dataset['services']})
    for month in months:
        for m in sorted(dataset['machines'], key=lambda x: int(x['machine_number'])):
            group = [d for d in details if d['machine'] == m['machine_number'] and d['month'] == month]
            if not group:
                rows.append(dict(month=month, machine=m['machine_number'], services=0,
                                 addresses=[], terminals=[], revenue_system=None,
                                 revenue_reconstructed=None, overstatement=None, flags=['no_closed_service']))
                continue
            complete = all(d['rate_coverage_complete'] for d in group)
            row = dict(month=month, machine=m['machine_number'], services=len(group),
                       addresses=list(dict.fromkeys(d['address'] for d in group)),
                       terminals=sorted({t for d in group for t in d['terminals']}),
                       flags=sorted({f for d in group for f in d['flags']}),
                       rate_coverage_complete=complete,
                       first_start=min(d['start'] for d in group), last_end=max(d['end'] for d in group),
                       previous_month_services=sum(moment(d['start']).astimezone(MSK).strftime('%Y-%m') < month for d in group))
            for name in ('revenue_system','bank','games','games10','games20','amount10','amount20',
                         'unknown_amount','cash_system_saved','cashless_system_saved',
                         'known_overstatement','uncertain_amount','uncertain_count','nonintegral_payments'):
                row[name] = sum((d[name] for d in group), ZERO)
            for name in ('revenue_reconstructed','overstatement','cash_reconstructed','cash_games',
                         'overstatement_low','overstatement_high'):
                row[name] = sum((d[name] for d in group), ZERO) if all(d[name] is not None for d in group) else None
            rows.append(row)
    totals = []
    for month in months:
        group = [r for r in rows if r['month'] == month and r['services']]
        total = dict(month=month, machines=len(group), services=sum(r['services'] for r in group),
                     flagged_services=sum(bool(d['flags']) for d in details if d['month'] == month))
        for name in ('revenue_system','revenue_reconstructed','overstatement','bank','games10','games20',
                     'unknown_amount','uncertain_amount','overstatement_low','overstatement_high'):
            total[name] = sum((r[name] for r in group), ZERO) if all(r[name] is not None for r in group) else None
        total['positive_overstatement'] = sum((max(d['overstatement'],ZERO) for d in details
                                              if d['month']==month and d['overstatement'] is not None),ZERO)
        total['understatement'] = sum((max(-d['overstatement'],ZERO) for d in details
                                      if d['month']==month and d['overstatement'] is not None),ZERO)
        totals.append(total)
    return dict(metadata=dataset['metadata'], assumptions=dict(
        cash_price='historical service price, owner confirmed',
        games='normalized stored new_games, tests already subtracted',
        bank_games='payment rubles / last delivered Pulse denomination; assumes emitted pulses become counted paid games',
        nominal_timing='command sent time; 24h+1min sensitivity for delivery delay',
        limitations='No observation of play, exact delivery times, counted cash, unused credits, or full bank settlement'),
        totals=totals, rows=rows, details=details,
        checks=dict(machines=len(dataset['machines']), terminals=len(terminals),
                    reviewed_terminals=len(histories), reviewed_command_rows=sum(h['total_commands'] for h in histories.values()),
                    services=len(details), assigned_payments=len(used), input_payments=len(dataset['payments']),
                    flags=dict(__import__('collections').Counter(f for d in details for f in d['flags']))))


def encode(value):
    if isinstance(value, Decimal):
        return format(value, 'f')
    raise TypeError(type(value).__name__)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('dataset',type=Path)
    p.add_argument('evidence',type=Path)
    p.add_argument('output',type=Path)
    args = p.parse_args()
    result = audit(json.loads(args.dataset.read_text(),parse_float=Decimal),json.loads(args.evidence.read_text()))
    args.output.write_text(json.dumps(result,ensure_ascii=False,indent=2,default=encode)+'\n')
    print(json.dumps(dict(totals=result['totals'],checks=result['checks']),ensure_ascii=False,default=encode))


if __name__ == '__main__':
    main()
