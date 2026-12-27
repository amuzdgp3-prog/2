#!/usr/bin/env python3
"""Private, read-only report from frozen revenue/frequency/tariff research inputs.

No database/network access. Outputs contain business data and must stay outside Git.
See docs/operations/price-frequency-report.md for the observation rules.
"""
import argparse
from collections import defaultdict
import csv
from datetime import datetime, timedelta
import hashlib
import html
import json
from pathlib import Path
import re
from statistics import median
from zoneinfo import ZoneInfo

TZ = ZoneInfo('Europe/Moscow')
DAY = 86400


def machine_key(value):
    return tuple((0, int(part)) if part.isdigit() else (1, part)
                 for part in re.split(r'(\d+)', str(value)) if part)


def moment(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(TZ)


def number(value):
    return float(value or 0)


def percentage(after, before):
    return (after / before - 1) * 100 if before and after is not None else None


def build_intervals(data):
    places = {p['id']: p for p in data['placements']}
    groups = defaultdict(list)
    for service in data['services']:
        groups[service['placement_id']].append(service)
    result = []
    for pid, services in groups.items():
        previous = None
        for s in sorted(services, key=lambda x: (moment(x['occurred_at']), x['id'])):
            a = moment(previous['occurred_at']) if previous else moment(places[pid]['started_at'])
            b = moment(s['occurred_at'])
            row = dict(s, start=a, end=b, days=(b-a).total_seconds()/DAY,
                       price=number(s['price_per_game_snapshot']),
                       previous_price=number(previous['price_per_game_snapshot']) if previous else None,
                       previous_kind=previous['kind'] if previous else None,
                       previous_anomaly=previous['is_financial_anomaly'] if previous else False,
                       first=previous is None)
            if b > a:
                result.append(row)
            previous = s
    return sorted(result, key=lambda x: (machine_key(x['machine_number']), x['start'], x['id']))


def allocation(intervals, start, end):
    """Uniform allocation of closed intervals only; an unknown tail stays unknown."""
    days = revenue = games = flagged = first_days = 0.
    for r in intervals:
        overlap = max(0., (min(end, r['end'])-max(start, r['start'])).total_seconds()/DAY)
        if not overlap:
            continue
        days += overlap
        revenue += number(r['revenue']) * overlap / r['days']
        games += number(r['new_games']) * overlap / r['days']
        flagged += overlap if r['is_financial_anomaly'] else 0
        first_days += overlap if r['first'] else 0
    return dict(observed_days=days, revenue=revenue if days else None,
                games=games if days else None, rate=revenue/days if days else None,
                anomaly_days=flagged, initial_interval_days=first_days)


def pure_regular(r):
    return r['kind'] == r['previous_kind'] == 'REGULAR' and 1 <= r['days'] <= 28


def stable_regular(r):
    return pure_regular(r) and r['price'] == r['previous_price']


def rate_stats(rows):
    days = sum(r['days'] for r in rows)
    revenue = sum(number(r['revenue']) for r in rows)
    games = sum(number(r['new_games']) for r in rows)
    return dict(n=len(rows), days=days, rate=revenue/days if days else None,
                games_day=games/days if days else None)


def frequency_contrast(rows):
    """Match placement, closing month AND price; never pool changing compositions."""
    groups = defaultdict(list)
    for r in rows:
        if stable_regular(r) and not r['is_financial_anomaly'] and not r['previous_anomaly']:
            groups[(r['placement_id'], r['end'].strftime('%Y-%m'), r['price'])].append(r)
    pairs = []
    for key, group in groups.items():
        short = rate_stats([r for r in group if r['days'] <= 5])
        long = rate_stats([r for r in group if r['days'] > 5])
        if short['n'] >= 2 and long['n'] >= 2:
            pairs.append((key, short, long, min(short['days'], long['days'])))
    if not pairs:
        return dict(strata=0, short_rate=None, long_rate=None, change=None,
                    short_n=0, long_n=0)
    weight = sum(p[3] for p in pairs)
    a = sum(p[1]['rate']*p[3] for p in pairs)/weight
    b = sum(p[2]['rate']*p[3] for p in pairs)/weight
    return dict(strata=len(pairs), short_rate=a, long_rate=b, change=percentage(b, a),
                short_n=sum(p[1]['n'] for p in pairs), long_n=sum(p[2]['n'] for p in pairs))


def tariff_rate(rows, audit, horizon):
    """Reject partial/contradictory reconstructions; never extrapolate evidence."""
    days = sum(r['days'] for r in rows)
    if not days:
        return None, ['no_intervals']
    errors = []
    total = 0.
    for r in rows:
        a = audit.get(r['id'])
        if r['end'] > horizon:
            errors.append('outside_evidence_horizon')
        if not a or a.get('revenue_reconstructed') is None:
            errors.append('incomplete_tariff')
        else:
            errors.extend(a['flags'])
            if a.get('overstatement_low') is None or a.get('overstatement_high') is None:
                errors.append('unknown_delivery_sensitivity')
            total += number(a['revenue_reconstructed'])
    return (None if errors else total/days), sorted(set(errors))


def price_comparison(rows, start, end, audit, horizon):
    transitions = [r for r in rows if r['price'] == 20 and r['previous_price'] not in (20, None)
                   and r['end'] >= start and r['start'] < end]
    if not transitions:
        return None
    # The latest transition is the relevant current regime; preserve earlier events in JSON.
    event = transitions[-1]
    left, right = event['start'], event['end']
    stop = min(end, horizon, right + timedelta(days=28))
    reversal = [r['end'] for r in rows if r['placement_id'] == event['placement_id']
                and r['end'] > right and r['price'] != 20]
    if reversal:
        stop = min(stop, min(reversal))
    eligible = [r for r in rows if r['placement_id'] == event['placement_id'] and stable_regular(r)]
    before = [r for r in eligible if r['price'] == event['previous_price']
              and r['start'] >= max(start, left-timedelta(days=28)) and r['end'] <= left]
    after = [r for r in eligible if r['price'] == 20 and r['start'] >= right and r['end'] <= stop]
    b, a = rate_stats(before), rate_stats(after)
    br, be = tariff_rate(before, audit, horizon)
    ar, ae = tariff_rate(after, audit, horizon)
    enough = b['n'] >= 2 and a['n'] >= 2 and min(b['days'], a['days']) >= 7
    flags = sorted(set(be+ae))
    mature = right+timedelta(days=28) <= min(end, horizon)
    return dict(start=left, end=right, old_price=event['previous_price'],
                before=b, after=a, raw_change=percentage(a['rate'], b['rate']),
                games_change=percentage(a['games_day'], b['games_day']),
                tariff_before=br, tariff_after=ar, tariff_change=percentage(ar, br),
                tariff_flags=flags, enough=enough, mature=mature,
                earlier_transitions=len(transitions)-1,
                before_ids=[r['id'] for r in before], after_ids=[r['id'] for r in after])


def fmt(value, digits=0):
    return '—' if value is None else f'{value:,.{digits}f}'.replace(',', '\u202f').replace('.', ',')


def pct(value):
    return '—' if value is None else ('+' if value > 0 else '')+fmt(value, 1)+'%'


def write_csv(path, rows):
    if not rows:
        return
    with path.open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0]), delimiter=';')
        writer.writeheader()
        writer.writerows(rows)


def json_default(value):
    if isinstance(value, datetime):
        return value.isoformat()
    raise TypeError(type(value).__name__)


def price_note(row):
    if not row:
        return 'Нет сопоставимых обслуживаний до и после перехода'
    if not row['enough']:
        text = 'Мало данных: нужно ≥2 интервалов и ≥7 наблюдаемых дней с каждой стороны'
        if any(f != 'no_intervals' for f in row['tariff_flags']):
            text += '; тарифная реконструкция также неполна или противоречива'
        return text
    if row['tariff_flags']:
        return 'Учет сравним; тарифный результат не определен из-за противоречий данных'
    prefix = 'Первые недели: ' if not row['mature'] else ''
    return prefix+'тарифный сценарий '+pct(row['tariff_change'])


def frequency_note(row):
    change = row['change']
    if change is None:
        return 'Недостаточно одинаковых условий для личного сравнения частоты'
    if change <= -15:
        return 'Приоритет проверки режима 3–5 дней: длинные интервалы слабее'
    if change >= 15:
        return 'Длинные интервалы не слабее; учащать только по состоянию аппарата'
    return 'Явного личного сигнала в пользу учащения нет'


def build_report(data, frequency, audit, start, end, horizon):
    intervals = build_intervals(data)
    by_machine = defaultdict(list)
    for r in intervals:
        by_machine[r['machine_number']].append(r)
    locations = {l['id']: l for l in data['locations']}
    months = []
    cursor = start
    while cursor < end:
        nxt = cursor.replace(year=cursor.year+1, month=1) if cursor.month == 12 else cursor.replace(month=cursor.month+1)
        months.append((cursor, min(nxt, end)))
        cursor = nxt
    audit_by_id = {r['service_id']: r for r in audit['details']}
    rows, monthly = [], []
    for m in sorted(data['machines'], key=lambda x: machine_key(x['machine_number'])):
        n = m['machine_number']
        ins = by_machine[n]
        places = [p for p in data['placements'] if p['machine_number'] == n]
        ordered = sorted(places, key=lambda p: moment(p['started_at']))
        def address(p):
            loc = locations.get(p['location_id'], {})
            return p.get('address') or loc.get('address') or loc.get('name') or 'адрес не указан'
        current_address = address(ordered[-1]) if ordered else 'нет размещения'
        selected = [r for r in ins if pure_regular(r) and r['start'] >= start and r['end'] <= end]
        contrast = frequency_contrast(selected)
        month_rows = []
        for a, b in months:
            stats = allocation(ins, a, b)
            active_days = sum(max(0., (min(b, moment(p['ended_at']) if p['ended_at'] else b)
                                     -max(a, moment(p['started_at']))).total_seconds()/DAY) for p in places)
            gaps = [r['days'] for r in selected if a <= r['end'] < b]
            services = [r for r in ins if a <= r['end'] < b]
            addresses = list(dict.fromkeys(address(p) for p in ordered if moment(p['started_at']) < b
                             and (not p['ended_at'] or moment(p['ended_at']) > a)))
            item = dict(machine=n, month=a.strftime('%Y-%m'), addresses=' / '.join(addresses),
                        active_days=active_days, **stats, regular_intervals=len(gaps),
                        median_service_gap=median(gaps) if gaps else None,
                        service_visits=len(services),
                        prices='/'.join(str(int(v)) for v in sorted({r['price'] for r in ins if r['end']>a and r['start']<b})))
            assert stats['observed_days'] <= active_days+1e-6, 'overlapping/invalid placement coverage'
            month_rows.append(item)
            monthly.append(item)
        price = price_comparison(ins, start, end, audit_by_id, horizon)
        rows.append(dict(machine=n, machine_type=m['machine_type'], status=m['status'],
                         current_price=number(m['price_per_game']), address=current_address,
                         months=month_rows, frequency=contrast, price=price,
                         latest_reading=max((r['end'] for r in ins), default=None),
                         relevant_placements=sum(moment(p['started_at']) < end and
                             (not p['ended_at'] or moment(p['ended_at']) > start) for p in places)))
    # A common complete calendar and unchanged address prevent open-tail/new-site bias.
    cohort = []
    for row in rows:
        ins = by_machine[row['machine']]
        first = allocation(ins, start, start+timedelta(days=28))
        recent_start = end-timedelta(days=28)
        recent = allocation(ins, recent_start, end)
        place = [p for p in data['placements'] if p['machine_number'] == row['machine']
                 and moment(p['started_at']) <= start and
                 (not p['ended_at'] or moment(p['ended_at']) >= end)]
        if place and abs(first['observed_days']-28) < 1e-6 and abs(recent['observed_days']-28) < 1e-6:
            prices = {r['price'] for r in ins if r['end']>start and r['start']<end}
            cohort.append(dict(machine=row['machine'], first_rate=first['rate'], recent_rate=recent['rate'],
                               unchanged_price=len(prices)==1))
    return dict(start=start, end=end, tariff_horizon=horizon, snapshot=data['snapshot_reference'],
                machines=rows, monthly=monthly, cohort=cohort, frequency=frequency)


def render(report, out):
    rows = report['machines']
    price_rows = [r for r in rows if r['current_price'] == 20 or r['price']]
    mature = [r for r in price_rows if r['price'] and r['price']['mature'] and
              r['price']['enough'] and not r['price']['tariff_flags']]
    effects = [r['price']['tariff_change'] for r in mature]
    qualifying = [r for r in rows if r['frequency']['change'] is not None]
    priority = sorted([r for r in qualifying if r['frequency']['change'] <= -15],
                      key=lambda r: r['frequency']['change'])
    f = report['frequency']['intervals']
    model = f['models']['placement_month']['coefficients']['days']
    categories = f['models']['categories_month']['coefficients']
    raw_positive = sum(r['price']['tariff_change']>0 for r in mature)
    headlines = [
        f"Период: 01.09–26.12.2026 включительно. Срез прода: {moment(report['snapshot']).strftime('%d.%m.%Y %H:%M МСК')}. В таблице все {len(rows)} аппаратов, включая закрытые и новые.",
        f"Цена 20 ₽ сейчас стоит у {sum(r['current_price']==20 for r in rows)} аппаратов. Строгое сравнение с достаточной базой, полным 28-дневным сроком после перехода и непротиворечивой тарифной реконструкцией доступно у {len(mature)}: рост у {raw_positive}, снижение у {len(mature)-raw_positive}. Медианное изменение выручки в день: {pct(median(effects) if effects else None)}. Это наблюдение по отобранным аппаратам, а не эффект для всех 25.",
        f"Частота: {f['intervals']} закрытых интервалов у {f['machines']} аппаратов. Дополнительный день между визитами связан примерно с {pct(model['percent'])} выручки в день, после учета установки, месяца, цены и выходных. Интервал оценки: {pct(model['percent_ci'][0])}…{pct(model['percent_ci'][1])}. Причинное влияние не доказано.",
        f"По всей сети паузы 7–10 дней связаны с {pct(categories['days_7_10']['percent'])} относительно 3–5 дней; 10–28 дней — с {pct(categories['days_10_28']['percent'])}. Между 1–3, 3–5 и 5–7 днями убедительной разницы в общей модели нет. Практический ориентир для проверки — не растягивать визиты свыше недели; обязательный перевод всех на 3 дня данные не обосновывают.",
        f"Личное сравнение коротких и длинных интервалов в одинаковом месте, месяце и при одинаковой цене возможно у {len(qualifying)} аппаратов. У {len(priority)} длинные интервалы слабее минимум на 15%; это приоритет проверки, а не доказанная потеря денег.",
    ]
    caveats = [
        'В месячных строках — учетная выручка по счетчику и исторической цене. Безнал уже входит в нее. Фактически пересчитанная наличность и прибыль здесь не измеряются.',
        'Календарные суммы распределены равномерно внутри закрытого интервала. Это оценка времени получения денег. Неизвестный хвост после последнего показания не считается нулем: рядом указано покрытие дней.',
        'Учетные суммы с 20 ₽ могут завышать реальный результат, когда терминал давал игру по 10 ₽; обратная разница также возможна. Отдельная таблица использует проверенную ранее историю Pulse и историческую цену наличных каждого визита.',
        'Тарифная таблица ограничена интервалами, закрытыми до 22.12 00:00 МСК: история проверялась 21–22 декабря и не переносится на последующие дни. Вычитание импульсов терминала из счетчика — сценарная реконструкция, а не доказательство фактически сыгранных игр или наличности.',
        'Переход цены известен только между последним визитом со старой ценой и первым с новой; смешанный интервал исключен. С каждой стороны берутся только целые REGULAR–REGULAR интервалы в окне 28 дней, на том же месте и со стабильным снимком цены. Требуется ≥2 интервалов и ≥7 дней с каждой стороны; «первые недели» означают неполный срок наблюдения.',
        'Первый интервал новой установки может искажаться исходным счетчиком. В месячных CSV его покрытие показано отдельно; в сравнении цены и частоты он исключен. Переезды не объединяются в одно сравнение места.',
        'Частота зависит от спроса, поломок и маршрута. Личная таблица сравнивает ≤5 и >5 дней только внутри одинаковых места, месяца и цены, минимум по два интервала каждой длины в одной группе; финансовые аномалии исключены. Общие веса групп равны меньшему покрытию двух режимов. Различия дня недели в личной таблице отдельно не устранены.',
        'Проверка по дневному безналу неоднозначна: простое сравнение ранних и поздних дней показывает спад, но при учете недели и дня недели эффект неустойчив. Поэтому гарантированный прирост от дополнительных выездов не рассчитан.',
        'Рекомендация: сначала проверить состояние и запас игрушек у аппаратов с личным сигналом; затем сравнить заранее назначенные режимы обслуживания на нескольких сопоставимых точках, сохраняя цену и настройки. Учитывать стоимость выезда и прибыль.',
    ]
    md = ['# Выручка, цена 20 ₽ и обслуживание', '']
    md += ['- '+x for x in headlines]
    md += ['', '## Переход на 20 ₽', '',
           'Все значения — ₽/день. Учет и тарифный сценарий используют одинаковые интервалы. Дни указаны до/после; переходные интервалы исключены.', '',
           '| № | Адрес | Переход по визитам | Учет до → после | Изменение учета | Тарифный сценарий до → после | Изменение сценария | Дни до/после | Вывод |',
           '|---|---|---|---:|---:|---:|---:|---:|---|']
    price_html = []
    for r in price_rows:
        p = r['price']
        date = f"{p['start']:%d.%m}–{p['end']:%d.%m}" if p else 'нет пары визитов'
        values = [r['machine'], r['address'], date,
                  fmt(p['before']['rate'])+' → '+fmt(p['after']['rate']) if p else '—',
                  pct(p['raw_change']) if p else '—',
                  fmt(p['tariff_before'])+' → '+fmt(p['tariff_after']) if p else '—',
                  pct(p['tariff_change']) if p else '—',
                  fmt(p['before']['days'],1)+' / '+fmt(p['after']['days'],1) if p else '—', price_note(p)]
        if p and p['earlier_transitions']:
            values[-1] += '; ранее была другая смена на 20 ₽ и возврат'
        md.append('| '+' | '.join(str(v).replace('|','/') for v in values)+' |')
        price_html.append('<tr>'+''.join('<td>'+html.escape(str(v))+'</td>' for v in values)+'</tr>')
    md += ['', '## Частота обслуживания', '',
           '| Интервал | Интервалов | Аппаратов | Учетная выручка, ₽/день |', '|---|---:|---:|---:|']
    for b in f['buckets']:
        md.append(f"| {b['bucket']} дней | {b['intervals']} | {b['machines']} | {fmt(b['revenue_day'])} |")
    md += ['', 'Эта таблица описательная: состав аппаратов в группах различается. Выводы с учетом условий приведены выше.', '',
           '## По каждому аппарату', '',
           'Месячные ячейки: ₽/день; медиана дней между визитами. Нет данных обозначается «—», а не нулем. Суммы, покрытие дней и адреса каждого месяца — в HTML и CSV.', '',
           '| № | Адрес / статус | Цена сейчас | Сентябрь | Октябрь | Ноябрь | 1–26 декабря | ≤5 дней → >5 дней, ₽/день | Изменение |',
           '|---|---|---:|---:|---:|---:|---:|---:|---:|']
    machine_html = []
    for r in rows:
        c = r['frequency']
        month_short = [fmt(m['rate'])+'; '+fmt(m['median_service_gap'],1)+' дн.' for m in r['months']]
        values = [r['machine'],r['address']+(' [списан]' if r['status']=='RETIRED' else ''),
                  fmt(r['current_price']),*month_short,
                  fmt(c['short_rate'])+' → '+fmt(c['long_rate']),pct(c['change'])]
        md.append('| '+' | '.join(str(v).replace('|','/') for v in values)+' |')
        cells = [f'<td><b>№{html.escape(r["machine"])}</b><small>{html.escape(r["machine_type"])}</small></td>',
                 '<td>'+html.escape(r['address'])+('<small>Списан</small>' if r['status']=='RETIRED' else '')+
                 (f'<small>Размещений в периоде: {r["relevant_placements"]}</small>' if r['relevant_placements']>1 else '')+'</td>',
                 '<td>'+fmt(r['current_price'])+' ₽</td>']
        for m in r['months']:
            text = f"<b>{fmt(m['revenue'])} ₽</b><small>{fmt(m['rate'])} ₽/день · покрыто {fmt(m['observed_days'],1)} из {fmt(m['active_days'],1)} дней размещения</small><small>Пауза {fmt(m['median_service_gap'],1)} дн. · визитов {m['service_visits']}</small>"
            if m['anomaly_days']:
                text += '<small class="warn">Есть финансовая аномалия</small>'
            if m['initial_interval_days']:
                text += '<small>Включает первый интервал установки</small>'
            if m['addresses'] and m['addresses'] != r['address']:
                text += '<small>'+html.escape(m['addresses'])+'</small>'
            cells.append('<td>'+text+'</td>')
        cells.append('<td><b>'+fmt(c['short_rate'])+' → '+fmt(c['long_rate'])+'</b><small>'+pct(c['change'])+
                     f" · пар условий {c['strata']} · интервалов {c['short_n']}/{c['long_n']}</small><small>"+
                     html.escape(frequency_note(c))+'</small></td>')
        query = html.escape(' '.join([r['machine'],r['address'],r['machine_type']]).lower(),quote=True)
        machine_html.append(f'<tr class="machine" data-query="{query}" data-priority="{int(c["change"] is not None and c["change"]<=-15)}">'+''.join(cells)+'</tr>')
    md += ['', '## Ограничения и действия', '']+['- '+c for c in caveats]
    (out/'report.md').write_text('\n'.join(md)+'\n')
    cards = ''.join('<li>'+html.escape(x)+'</li>' for x in headlines)
    table_header = '<tr>'+''.join('<th>'+v+'</th>' for v in ['№','Адрес','Переход','Учет до → после','Δ учета','Тарифный сценарий до → после','Δ сценария','Дни до/после','Оценка'])+'</tr>'
    priority_text = ', '.join('№'+r['machine'] for r in priority) or 'нет'
    page = '''<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Выручка, цена 20 ₽ и обслуживание</title>
<style>body{font:15px/1.5 system-ui,sans-serif;color:#142c39;background:#f4f6f7;margin:0}main{max-width:1700px;margin:auto;padding:28px}h1{font-size:30px;margin:0}h2{font-size:23px;margin-top:35px}p,li{max-width:1100px}li{margin:10px 0}.box{background:white;border:1px solid #dce3e5;padding:20px;border-radius:10px;margin:18px 0}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;background:white;font-size:13px}th,td{text-align:left;padding:12px;border-bottom:1px solid #dce3e5;vertical-align:top}th{background:#153b48;color:white;position:sticky;top:0}small{display:block;color:#586b73;font-size:11px;margin-top:4px}td{min-width:70px}td:nth-child(2){min-width:180px}.warn{color:#a44920}input,button{padding:10px;border:1px solid #b8c5cb;border-radius:6px;margin:5px;font:inherit}input{width:300px}a{color:#075b73}footer{margin-top:30px;color:#586b73}@media print{body{background:white}main{padding:0}input,button,.controls{display:none}.scroll{overflow:visible}table{font-size:9px}td,th{padding:5px;min-width:0}small{font-size:8px}th{position:static}tr{break-inside:avoid}@page{size:A3 landscape;margin:12mm}}</style>
<main><h1>Выручка, цена 20 ₽ и обслуживание</h1><p>Сентябрь — 26 декабря 2026 · простой отчет по всем аппаратам</p>'''
    page += '<section class="box"><ul>'+cards+'</ul></section>'
    page += '<p><a href="monthly.csv">Месячные данные CSV</a> · <a href="machines.csv">Частота по аппаратам CSV</a> · <a href="price-transitions.csv">Переходы цены CSV</a> · <a href="report.md">Текстовый отчет</a> · <button onclick="window.print()">Печать / PDF</button></p>'
    page += '<h2>Что изменилось после перехода на 20 ₽</h2><p>Значения — ₽/день. Сравнение целых интервалов в окнах до 28 дней с каждой стороны; переходный интервал исключен. Здесь используются только интервалы, закрытые до 22 декабря 00:00, в пределах проверенной истории тарифов. Большое число при малом покрытии не считается надежным результатом.</p><div class="scroll"><table>'+table_header+''.join(price_html)+'</table></div>'
    page += '<h2>Как связаны выручка и частота</h2><p>По сети увеличение паузы связано со снижением выручки в день. Связь сохраняется при учете календаря и цены. Она не доказывает, что дополнительный визит сам создаст продажи. Персональный сигнал для первоочередной проверки: '+html.escape(priority_text)+'.</p>'
    page += '<h2>Все аппараты по месяцам</h2><p>Суммы — за известную часть месяца; средний темп указан в ₽/день. Покрытие показывает, сколько дней подтверждено следующим счетчиком. «Пауза» — медиана закрытых REGULAR–REGULAR интервалов по месяцу последнего визита. «Визитов» включает все виды.</p><div class="controls"><input id="search" placeholder="Номер или адрес"><label><input id="priority" type="checkbox" style="width:auto"> Только приоритет частоты</label><span id="count"></span></div><div class="scroll"><table><thead><tr>'+''.join('<th>'+x+'</th>' for x in ['Аппарат','Текущий / последний адрес','Цена','Сентябрь','Октябрь','Ноябрь','1–26 декабря','≤5 дней → >5 дней, ₽/день'])+'</tr></thead><tbody>'+''.join(machine_html)+'</tbody></table></div>'
    page += '<h2>Как читать результат и что делать</h2><ul>'+''.join('<li>'+html.escape(x)+'</li>' for x in caveats)+'</ul><footer>Источник: замороженная READ ONLY выгрузка прода; приложение и база не изменялись. Полная методика и ID сравниваемых обслуживаний сохранены рядом с отчетом в results.json.</footer></main>'
    page += '''<script>const items=[...document.querySelectorAll('tr.machine')];function filter(){let q=document.getElementById('search').value.toLowerCase().trim().replace(/^№/,'');let only=document.getElementById('priority').checked,n=0;for(let r of items){let yes=r.dataset.query.includes(q)&&(!only||r.dataset.priority==='1');r.hidden=!yes;if(yes)n++}document.getElementById('count').textContent='Показано '+n+' из '+items.length}document.getElementById('search').addEventListener('input',filter);document.getElementById('priority').addEventListener('change',filter);filter();</script></html>'''
    (out/'report.html').write_text(page)
    write_csv(out/'monthly.csv', report['monthly'])
    write_csv(out/'machines.csv', [dict(machine=r['machine'], address=r['address'], status=r['status'],
              current_price=r['current_price'], **r['frequency'], note=frequency_note(r['frequency'])) for r in rows])
    flat = []
    for r in price_rows:
        p = r['price']
        flat.append(dict(machine=r['machine'], address=r['address'], transition_from=p['start'].isoformat() if p else '',
                         transition_to=p['end'].isoformat() if p else '', raw_before=p['before']['rate'] if p else None,
                         raw_after=p['after']['rate'] if p else None, raw_change=p['raw_change'] if p else None,
                         tariff_before=p['tariff_before'] if p else None, tariff_after=p['tariff_after'] if p else None,
                         tariff_change=p['tariff_change'] if p else None, enough=p['enough'] if p else False,
                         mature=p['mature'] if p else False, note=price_note(p)))
    write_csv(out/'price-transitions.csv', flat)
    return dict(machines=len(rows), price20=len(price_rows), mature_tariff_comparisons=len(mature),
                median_tariff_change=median(effects) if effects else None, priority=[r['machine'] for r in priority])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dataset', type=Path)
    parser.add_argument('frequency_summary', type=Path)
    parser.add_argument('tariff_scenario', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--start', required=True)
    parser.add_argument('--end', required=True, help='exclusive Moscow calendar cutoff')
    parser.add_argument('--tariff-horizon', required=True, help='exclusive verified-evidence cutoff, ISO with timezone')
    args = parser.parse_args()
    data = json.loads(args.dataset.read_text())
    freq = json.loads(args.frequency_summary.read_text())
    audit = json.loads(args.tariff_scenario.read_text())
    start, end = [datetime.fromisoformat(v).replace(tzinfo=TZ) for v in [args.start, args.end]]
    horizon = moment(args.tariff_horizon)
    assert start < end <= moment(data['snapshot_reference'])
    assert moment(freq['start_inclusive']) == start and moment(freq['end_exclusive']) == end
    digest = hashlib.sha256(args.dataset.read_bytes()).hexdigest()
    assert digest == freq['dataset_sha256'], 'frequency results belong to a different snapshot'
    # The second extraction is separate. Reject mismatched service money/price/counter inputs.
    services = {s['id']: s for s in data['services']}
    for row in audit['details']:
        s = services[row['service_id']]
        assert s['machine_number'] == row['machine'] and s['placement_id'] == row['placement_id']
        assert moment(s['occurred_at']) == moment(row['end'])
        assert number(s['revenue']) == number(row['revenue_system'])
        assert number(s['price_per_game_snapshot']) == number(row['price'])
        assert number(s['new_games']) == number(row['games'])
        assert number(s['cashless_amount']) == number(row['cashless_system_saved'])
    report = build_report(data, freq, audit, start, end, horizon)
    report['dataset_sha256'] = digest
    args.output.mkdir(parents=True, exist_ok=True)
    summary = render(report, args.output)
    (args.output/'results.json').write_text(json.dumps(report, ensure_ascii=False, indent=2, default=json_default, allow_nan=False))
    (args.output/'summary.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2))
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == '__main__':
    main()
