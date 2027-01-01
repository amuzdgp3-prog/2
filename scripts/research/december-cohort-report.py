#!/usr/bin/env python3
"""Read-only October/November/December comparison; private outputs, no network/DB.

Calendar revenue is a uniform allocation of closed service intervals. Matched
calendar windows use one continuous-placement cohort with complete coverage.
Tariff reconstruction is a separately labelled December-only sensitivity.
"""
import argparse
from collections import defaultdict
import csv
from datetime import datetime, timedelta
import hashlib
import html
import importlib.util
import json
from pathlib import Path
from statistics import median


def helpers():
    spec = importlib.util.spec_from_file_location('price_frequency_report', Path(__file__).with_name('price-frequency-report.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


H = helpers()


def boundary(month):
    return datetime(2026, month, 1, tzinfo=H.TZ)


def december_end(snapshot):
    """Include all December on January 1; never include January sales."""
    january = datetime(2027, 1, 1, tzinfo=H.TZ)
    if not boundary(12) < snapshot < january + timedelta(days=1):
        raise ValueError('This report requires a December 2026 or January 1 snapshot')
    return min(snapshot.replace(hour=0, minute=0, second=0, microsecond=0), january)


def allocate(rows, start, end):
    totals = dict(days=0., revenue=0., cashless=0., cash=0., adjusted=0., adjusted_low=0., anomaly_days=0.)
    for r in rows:
        overlap = max(0., (min(end, r['end']) - max(start, r['start'])).total_seconds() / H.DAY)
        if not overlap:
            continue
        fraction = overlap / r['days']
        totals['days'] += overlap
        for key, source in [('revenue', 'revenue'), ('cashless', 'cashless_amount'), ('cash', 'cash_amount'), ('adjusted', 'adjusted'), ('adjusted_low', 'adjusted_low')]:
            totals[key] += float(r[source]) * fraction
        totals['anomaly_days'] += overlap if r['is_financial_anomaly'] else 0.
    if not totals['days']:
        return {key: (0. if key in ['days', 'anomaly_days'] else None) for key in [*totals, 'rate', 'cashless_share', 'adjusted_rate', 'adjusted_share']}
    totals.update(rate=totals['revenue'] / totals['days'], adjusted_rate=totals['adjusted'] / totals['days'],
                  cashless_share=100 * totals['cashless'] / totals['revenue'] if totals['revenue'] else None,
                  adjusted_share=100 * totals['cashless'] / totals['adjusted'] if totals['adjusted'] else None)
    return totals


def cohort_for(by_machine, placements, candidates, days):
    start, end = boundary(10), boundary(12) + timedelta(days=days)
    stable = {m for m in candidates if any(H.moment(p['started_at']) <= start and
              (not p['ended_at'] or H.moment(p['ended_at']) >= end) for p in placements[m])}
    return sorted([m for m in stable if all(abs(allocate(by_machine[m], boundary(month), boundary(month) + timedelta(days=days))['days'] - days) < 1e-8 for month in [10, 11, 12])], key=H.machine_key)


def combine(by_machine, machines, start, end):
    rows = [r for m in machines for r in by_machine[m]]
    result = allocate(rows, start, end)
    result['machines'] = len(machines)
    result['network_day'] = result['revenue'] / ((end-start).total_seconds()/H.DAY) if result['revenue'] is not None else None
    result['sum_machine_rates'] = sum(a['rate'] for m in machines if (a := allocate(by_machine[m], start, end))['rate'] is not None)
    return result


def frequency(rows, machines, start, end):
    selected = [r for r in rows if r['machine_number'] in machines and H.pure_regular(r) and r['start'] >= start and r['end'] <= end]
    visits = [r for r in rows if r['machine_number'] in machines and start <= r['end'] < end]
    return dict(intervals=len(selected), visits=len(visits), median_days=median(r['days'] for r in selected) if selected else None,
                mean_days=sum(r['days'] for r in selected)/len(selected) if selected else None,
                over5_share=100*sum(r['days']>5 for r in selected)/len(selected) if selected else None,
                over7_share=100*sum(r['days']>7 for r in selected)/len(selected) if selected else None,
                visits_per_machine_30_days=len(visits)/len(machines)*30/((end-start).total_seconds()/H.DAY) if machines else None)


def build(data, corrections, days=25):
    snapshot = H.moment(data['snapshot_reference'])
    end = december_end(snapshot)
    rows = H.build_intervals(data)
    corrections = {r['service_id']: r for r in corrections['details']}
    by_machine, placements = defaultdict(list), defaultdict(list)
    for p in data['placements']:
        placements[p['machine_number']].append(p)
    for r in rows:
        r['adjusted'] = r['adjusted_low'] = float(r['revenue'])
        if r['end'] > boundary(12) and r['start'] < end:
            if r['id'] not in corrections:
                raise ValueError(f'Missing tariff audit for December interval {r["id"]}')
            c = corrections[r['id']]
            for key, source in [('revenue', 'revenue_system'), ('cashless_amount', 'cashless_system_saved'), ('cash_amount', 'cash_system_saved'), ('new_games', 'games'), ('price_per_game_snapshot', 'price')]:
                if float(r[key]) != float(c[source]):
                    raise ValueError(f'Stale tariff audit: {r["id"]}/{key}')
            if c['placement_id'] != r['placement_id'] or H.moment(c['start']) != r['start'] or H.moment(c['end']) != r['end']:
                raise ValueError(f'Stale tariff audit: {r["id"]}/interval bounds')
            r['adjusted'] = float(c['revenue_reconstructed'])
            r['adjusted_low'] = float(r['revenue']) - float(c['overstatement_high'])
        by_machine[r['machine_number']].append(r)
    synthetic = sorted(m['machine_number'] for m in data['machines'] if m['machine_number'].startswith('QA-'))
    first = {m:min(H.moment(p['started_at']) for p in ps) for m, ps in placements.items()}
    old = sorted([m for m,t in first.items() if t < boundary(12) and m not in synthetic], key=H.machine_key)
    new = sorted([m for m,t in first.items() if boundary(12) <= t <= snapshot and t < datetime(2027, 1, 1, tzinfo=H.TZ) and m not in synthetic], key=H.machine_key)
    cohort = cohort_for(by_machine, placements, old, days)
    windows, extended, freq = {}, {}, {}
    for month in [10, 11, 12]:
        key = f'2026-{month:02}'
        windows[key] = combine(by_machine, cohort, boundary(month), boundary(month)+timedelta(days=days))
        until = boundary(month+1) if month < 12 else end
        extended[key] = combine(by_machine, cohort, boundary(month), until)
        freq[key] = frequency(rows, cohort, boundary(month), boundary(month)+timedelta(days=days))
    sensitivity = []
    for count in [21, 25, 28]:
        matched = cohort_for(by_machine, placements, old, count)
        values = [combine(by_machine, matched, boundary(month), boundary(month)+timedelta(days=count))['revenue'] for month in [10, 11, 12]]
        sensitivity.append(dict(days=count, machines=len(matched), revenues=values, dec_vs_nov=H.percentage(values[2], values[1]), dec_vs_oct=H.percentage(values[2], values[0])))
    machine_rows = []
    status = {m['machine_number']:m['status'] for m in data['machines']}
    for machine in old:
        vals = [allocate(by_machine[machine], boundary(month), boundary(month)+timedelta(days=days)) for month in [10,11,12]]
        ps = placements[machine]
        active = sorted(ps, key=lambda x:H.moment(x['started_at']))[-1]
        prices = sorted(set(float(r['price']) for r in by_machine[machine] if r['end'] > boundary(10) and r['start'] < end))
        row = dict(machine=machine, address=active.get('address'), status=status[machine], cohort=machine in cohort, prices=prices,
                   multiple_placements=len([p for p in ps if H.moment(p['started_at']) < end and (not p['ended_at'] or H.moment(p['ended_at']) > boundary(10))]) > 1,
                   oct=vals[0], nov=vals[1], dec=vals[2], dec_vs_nov=H.percentage(vals[2]['rate'], vals[1]['rate']),
                   dec_vs_oct=H.percentage(vals[2]['rate'], vals[0]['rate']),
                   change_day=vals[2]['rate']-vals[1]['rate'] if vals[1]['rate'] is not None and vals[2]['rate'] is not None else None)
        row['priority'] = bool(row['cohort'] and row['dec_vs_nov'] is not None and row['dec_vs_nov'] <= -20 and row['change_day'] <= -100)
        row['adjusted_priority'] = bool(row['cohort'] and vals[1]['rate'] and H.percentage(vals[2]['adjusted_rate'], vals[1]['rate']) <= -20 and vals[2]['adjusted_rate']-vals[1]['rate'] <= -100)
        reasons=[]
        if not any(H.moment(p['started_at']) <= boundary(10) and (not p['ended_at'] or H.moment(p['ended_at']) >= boundary(12)+timedelta(days=days)) for p in ps):
            reasons.append('нет одной непрерывной установки на всём сравнении')
        for label,value in zip(['октябрь','ноябрь','декабрь'],vals):
            if abs(value['days']-days)>1e-8:
                reasons.append(f"{label}: закрыто {value['days']:.2f} из {days} дней")
        row['exclusion_reason']='; '.join(reasons)
        machine_rows.append(row)
    new_rows = []
    for machine in new:
        a = allocate(by_machine[machine], boundary(12), end)
        elapsed = max(0., (end-first[machine]).total_seconds()/H.DAY)
        visits = [r for r in data['services'] if r['machine_number'] == machine and H.moment(r['occurred_at']) < end]
        new_rows.append(dict(machine=machine, address=placements[machine][-1].get('address'), installed=first[machine].isoformat(),
                             elapsed_days=elapsed, uncovered_days=max(0.,elapsed-a['days']), services=len(visits), **a))
    exact_bank = {}
    for month in [10,11,12]:
        start, until=boundary(month), boundary(month)+timedelta(days=days)
        exact_bank[f'2026-{month:02}'] = sum(float(r['amount']) for r in data['cashless_daily'] if r['machine_number'] in cohort and r['match_status']=='MATCHED' and start.date() <= datetime.fromisoformat(r['day']).date() < until.date())
    full_old = {}
    for month in [10,11,12]:
        until=boundary(month+1) if month<12 else end
        full_old[f'2026-{month:02}'] = combine(by_machine, old, boundary(month), until)
    quality=[]
    for label, selected in [('Без аппаратов с финансовыми флагами', [r for r in machine_rows if r['cohort'] and not any(r[m]['anomaly_days'] for m in ['oct','nov','dec'])]),
                            ('Неизменная учётная цена', [r for r in machine_rows if r['cohort'] and len(r['prices'])==1])]:
        sums=[sum(r[m]['revenue']for r in selected)for m in ['oct','nov','dec']]
        quality.append(dict(label=label,machines=len(selected),dec_vs_nov=H.percentage(sums[2],sums[1]),dec_vs_oct=H.percentage(sums[2],sums[0])))
    return dict(snapshot=snapshot.isoformat(), end=end.isoformat(), matched_days=days, cohort=cohort, old=old, new=new,
                synthetic_excluded=synthetic, matched=windows, extended=extended, all_old=full_old, sensitivity=sensitivity,
                frequency=freq, frequency_contrast=H.frequency_contrast([r for r in rows if r['machine_number'] in cohort and r['start']>=boundary(10) and r['end']<=end]),
                quality_sensitivity=quality, exact_cashless=exact_bank, machines=machine_rows, new_machines=new_rows,
                adjusted_audit_ids=sorted(corrections), services=len(data['services']))


def fmt(value, digits=0):
    return '—' if value is None else f'{value:,.{digits}f}'.replace(',', ' ')


def pct(value):
    return '—' if value is None else f'{value:+.1f}%'


def csv_write(path, rows):
    if not rows:
        return
    with path.open('w', encoding='utf-8-sig', newline='') as f:
        writer=csv.DictWriter(f, fieldnames=list(rows[0]), delimiter=';')
        writer.writeheader(); writer.writerows(rows)


def markdown_html(text):
    """Render the small, controlled Markdown subset emitted by this report."""
    import re
    output=[]; table=False
    def inline(value):
        return re.sub(r'\*\*(.*?)\*\*', r'<strong>\1</strong>', html.escape(value))
    for line in text.splitlines():
        if line.startswith('|'):
            if line.startswith('|---'):
                continue
            header=not table
            if header: output.append('<table class="addresses"><tbody>' if 'Адрес' in line else '<table><tbody>'); table=True
            cell='th' if header else 'td'
            output.append('<tr>'+''.join(f'<{cell}>{inline(c.strip())}</{cell}>' for c in line.strip('|').split('|'))+'</tr>')
            continue
        if table:output.append('</tbody></table>');table=False
        if line.startswith('# '):output.append('<h1>'+inline(line[2:])+'</h1>')
        elif line.startswith('## '):output.append('<h2>'+inline(line[3:])+'</h2>')
        elif line:output.append('<p>'+inline(line)+'</p>')
    if table:output.append('</tbody></table>')
    return ''.join(output)


def render(report, out):
    last_day = (H.moment(report['end']) - timedelta(days=1)).day
    a,b,c=[report['matched'][f'2026-{m:02}'] for m in [10,11,12]]
    ranked=sorted([r for r in report['machines'] if r['cohort']], key=lambda r:r['change_day'])
    priority=[r for r in ranked if r['priority']]
    negative=sum(r['change_day'] for r in ranked if r['change_day']<0)
    positive=sum(r['change_day'] for r in ranked if r['change_day']>0)
    lines=['# Выручка аппаратов: октябрь, ноябрь, декабрь 2026', '',
        f"Срез: {H.moment(report['snapshot']).strftime('%d.%m.%Y %H:%M МСК')}. Последний полный календарный день — {last_day} декабря. Незакрытые счётчиками хвосты неизвестны.", '',
        f"**Основное сравнение: {len(report['cohort'])} одинаковых аппаратов, 1–{report['matched_days']} число каждого месяца, полное покрытие показаниями, одно размещение на всём сравнении.** Из {len(report['old'])} старых аппаратов {len(report['old'])-len(report['cohort'])} не проходят этот фильтр. Декабрьских новинок {len(report['new'])}; синтетическая карточка QA исключена.", '',
        f"Декабрь к ноябрю: **{pct(H.percentage(c['revenue'],b['revenue']))}**, к октябрю: **{pct(H.percentage(c['revenue'],a['revenue']))}**. Ноябрь к октябрю: {pct(H.percentage(b['revenue'],a['revenue']))}.", '',
        '## Сопоставимые периоды, учётная выручка', '',
        '| Показатель | Октябрь | Ноябрь | Декабрь |', '|---|---:|---:|---:|',
        '| Выручка, ₽ | '+' | '.join(fmt(x['revenue']) for x in [a,b,c])+' |',
        '| На аппарат в день, ₽ | '+' | '.join(fmt(x['rate'],1) for x in [a,b,c])+' |',
        '| Наличные, ₽ | '+' | '.join(fmt(x['cash']) for x in [a,b,c])+' |',
        '| Безналичные, ₽ | '+' | '.join(fmt(x['cashless']) for x in [a,b,c])+' |',
        '| Доля безнала | '+' | '.join(fmt(x['cashless_share'],1)+'%' for x in [a,b,c])+' |',
        '| Доля наличных | '+' | '.join(fmt(100-x['cashless_share'],1)+'%' for x in [a,b,c])+' |', '',
        f"Декабрь к ноябрю: наличные {pct(H.percentage(c['cash'],b['cash']))}; безналичные {pct(H.percentage(c['cashless'],b['cashless']))}. Доля безнала изменилась на {c['cashless_share']-b['cashless_share']:+.1f} п.п.", '',
        'Выручка и её части распределены равномерно внутри закрытых интервалов между показаниями; это оценка календарной выручки, не точная ежедневная касса. Наличные — расчётный остаток после безнала, не физический пересчёт денег. Инкассации и прибыль сюда не входят.', '',
        '## Уточнение по тарифам терминалов', '',
        f"Декабрьская модель с проверенными тарифами на тех же интервалах: выручка {fmt(c['adjusted'])} ₽, с чувствительностью к моментам доставки тарифов {fmt(c['adjusted_low'])}–{fmt(c['adjusted'])} ₽; наличные {fmt(c['adjusted']-c['cashless'])} ₽; доля безнала {fmt(c['adjusted_share'],1)}%. Учётный декабрь выше этой модели на {fmt(c['revenue']-c['adjusted'])} ₽.", '',
        f"Если сохранить октябрьскую и ноябрьскую учётные базы, декабрьская модель даёт {pct(H.percentage(c['adjusted'],b['revenue']))} к ноябрю и {pct(H.percentage(c['adjusted'],a['revenue']))} к октябрю. Это чувствительность, **не полностью пересчитанное историческое сравнение**: аналогичный аудит тарифов октября/ноября здесь не выполнен. Модель не доказывает физическую наличность, потребление всех оплаченных кредитов или недостачу. Спорные отрицательные остатки не обнулены.", '',
        '## Какие аппараты просели', '',
        f"Снижение к ноябрю: {sum(r['change_day']<0 for r in ranked)} из {len(ranked)}; рост: {sum(r['change_day']>0 for r in ranked)}. Приоритет проверки: {len(priority)} аппаратов с падением не менее 20% и 100 ₽ в день одновременно. Порог описательный, не статистический тест.", '',
        f"Потери снижающихся аппаратов: {fmt(negative)} ₽/день, рост остальных компенсировал {fmt(positive)} ₽/день. Первые 10 по денежному снижению: {fmt(sum(r['change_day'] for r in ranked[:10]))} ₽/день.", '',
        '| № | Адрес | Окт., ₽/день | Ноя., ₽/день | Дек., ₽/день | Дек./ноя. | Δ ₽/день | Дек./окт. | Примечание |',
        '|---|---|---:|---:|---:|---:|---:|---:|---|']
    for r in ranked:
        notes=[]
        if r['priority']:notes.append('приоритет')
        if len(r['prices'])>1:notes.append('разные учётные цены')
        if any(r[k]['anomaly_days'] for k in ['oct','nov','dec']):notes.append('финансовый флаг')
        lines.append(f"| {r['machine']} | {str(r['address'] or 'Адрес не указан').replace('|','/')} | {fmt(r['oct']['rate'])} | {fmt(r['nov']['rate'])} | {fmt(r['dec']['rate'])} | {pct(r['dec_vs_nov'])} | {fmt(r['change_day'])} | {pct(r['dec_vs_oct'])} | {'; '.join(notes)} |")
    lines += ['', '## Устойчивость к выбору дат', '', '| Первые дни месяца | Аппаратов с полным покрытием | Дек./ноя. | Дек./окт. |', '|---|---:|---:|---:|']
    for r in report['sensitivity']:lines.append(f"| 1–{r['days']} | {r['machines']} | {pct(r['dec_vs_nov'])} | {pct(r['dec_vs_oct'])} |")
    for r in report['quality_sensitivity']:lines.append(f"| 1–25, {r['label'].lower()} | {r['machines']} | {pct(r['dec_vs_nov'])} | {pct(r['dec_vs_oct'])} |")
    lines += ['', 'Состав между строками меняется из-за даты последнего показания. Нельзя приписывать разницу процентов между строками исключительно последним дням месяца.', '',
        f'Для основного состава также показана вся доступная календарная история: октябрь полностью, ноябрь полностью, декабрь 1–{last_day}. Выручка каждого аппарата делится только на покрытые дни, после чего показатели выручки в день суммируются. Это проверка чувствительности к незакрытым хвостам, без предположения о нулевых продажах.', '',
        '| Период | Покрыто аппаратодней | Выручка на покрытии, ₽ | Сумма выручки/день по аппаратам, ₽ |', '|---|---:|---:|---:|']
    for month,r in report['extended'].items():lines.append(f"| {month} | {fmt(r['days'],1)} | {fmt(r['revenue'])} | {fmt(r['sum_machine_rates'])} |")
    lines += ['', '## Частота обслуживания — общая по сопоставимому составу', '',
        '| Период, 1–25 | Визиты | Визитов/аппарат за 30 дней | Интервалы | Средняя пауза, дней | Медиана | Доля пауз >5 дней | >7 дней |', '|---|---:|---:|---:|---:|---:|---:|---:|']
    for month,r in report['frequency'].items():lines.append(f"| {month} | {r['visits']} | {fmt(r['visits_per_machine_30_days'],2)} | {r['intervals']} | {fmt(r['mean_days'],2)} | {fmt(r['median_days'],2)} | {fmt(r['over5_share'],1)}% | {fmt(r['over7_share'],1)}% |")
    f=report['frequency_contrast']
    lines += ['', 'Паузы считаются только между REGULAR–REGULAR визитами одной установки, 1–28 дней, полностью внутри окна; визиты посчитаны отдельно. Краевые неполные интервалы в паузы не входят.', '',
        f"**Обслуживали чаще, выручка при этом снизилась.** Число визитов декабря к ноябрю выросло на {pct(H.percentage(report['frequency']['2026-12']['visits'],report['frequency']['2026-11']['visits']))}. Более редкие обслуживания не объясняют общее падение. Возможный положительный эффект учащения визитов мог сдерживать снижение, но его величину из этого сравнения установить нельзя.", '',
        f"Сравнение ≤5 и >5 дней внутри одной установки, месяца и неизменной учётной цены: {f['strata']} подходящих групп (минимум 2 интервала с каждой стороны). При одинаковых весах двух режимов выручка {fmt(f['short_rate'])} против {fmt(f['long_rate'])} ₽/день; длинные паузы {pct(f['change'])}. Эта связь наблюдательная: спрос, поломки, подготовка и маршрут могут влиять одновременно. Она не доказывает причинный эффект дополнительных выездов.", '']
    if report.get('frequency_models'):
        models=report['frequency_models']['intervals']['models']
        coef=models['placement_month']['coefficients']['days']
        lines += [f"Модель на {models['placement_month']['n']} закрытых интервалах октября–декабря с эффектами установки, месяца, учётной ценой и долей выходных: дополнительный день паузы связан с {pct(coef['percent'])} изменения показателя «выручка/день + 1», 95% интервал {pct(coef['percent_ci'][0])}…{pct(coef['percent_ci'][1])}. Контроли недель, исключение аномалий и предыдущий спрос сохраняют отрицательную связь. Это не расчёт гарантированного прироста от выезда.", '',
            'Дневной безнал проверен отдельно: в одинаковых циклах с наблюдаемыми днями 1–2 и 4–5 более поздние дни слабее. С эффектами самого цикла, недели и дня недели линейный возраст цикла не идентифицирован; причинное объяснение только частотой не установлено. Полные модели и ограничения — frequency/frequency_summary.json.', '']
    lines += [
        '## Новые установки декабря — отдельный отчёт', '',
        'Новинка определяется первой известной установкой аппарата в базе, а не датой создания карточки или переезда. День установки неполный. Открытый хвост не оценивается; короткая история не является прогнозом месяца.', '',
        '| № | Адрес | Установлен, МСК | Визитов | Покрыто дней | Не закрыто дней | Выручка, ₽ | ₽/день | Безнал, % | Модель тарифов, ₽ | Модель, ₽/день |', '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|']
    for r in report['new_machines']:lines.append(f"| {r['machine']} | {r['address']} | {H.moment(r['installed']).strftime('%d.%m %H:%M')} | {r['services']} | {fmt(r['days'],2)} | {fmt(r['uncovered_days'],2)} | {fmt(r['revenue'])} | {fmt(r['rate'])} | {fmt(r['cashless_share'],1)} | {fmt(r['adjusted'])} | {fmt(r['adjusted_rate'])} |")
    observed=[r for r in report['new_machines'] if r['days']]
    lines += ['', f"Итого новинки на закрытом покрытии: {fmt(sum(r['revenue'] for r in observed))} ₽, наличные {fmt(sum(r['cash'] for r in observed))} ₽, безналичные {fmt(sum(r['cashless'] for r in observed))} ₽. Тарифная модель: {fmt(sum(r['adjusted'] for r in observed))} ₽. Без закрытых показаний: {', '.join(r['machine'] for r in report['new_machines'] if not r['days']) or 'нет'}. Отсутствие закрытого показания не означает нулевую выручку.", '',
        'Выручка в день — сумма на закрытом покрытии, делённая на длительность этого покрытия. Это не цена игры. При покрытии меньше трёх дней или единственном первом интервале её нельзя считать устойчивой дневной выручкой или прогнозом. Начальный счётчик может особенно сильно влиять на короткую базу. Нулевой учётный безнал требует отдельной проверки привязки и загрузки, сам по себе не доказывает неисправность терминала.', '',
        'В тарифной модели расчётная наличность новинок: '+fmt(sum(r['adjusted']-r['cashless'] for r in observed))+' ₽. Отрицательные остатки сохранены. Аппараты с безналом выше модельной выручки: '+('; '.join(f"№{r['machine']} ({r['address']}): модель {fmt(r['adjusted'])} ₽, безнал {fmt(r['cashless'])} ₽, остаток {fmt(r['adjusted']-r['cashless'])} ₽" for r in observed if r['adjusted']<r['cashless']) or 'нет')+'. Это требует сверки счётчиков и оплаченных кредитов; физическую недостачу не доказывает.', '',
        '## Исключения из основного сравнения', '',
        ', '.join(r['machine'] for r in report['machines'] if not r['cohort'])+'. Непрерывное одно размещение и/или полное покрытие 1–25 во всех трёх месяцах не подтверждено; подробные покрытия сохранены в all-old-machines.csv.', '',
        'Все старые аппараты вне основного состава показаны ниже, включая помеченные списанными. Выручка в день рассчитана на фактическом покрытии 1–25; длины покрытий различаются, поэтому проценты — дополнительные сигналы для проверки. Покрытие меньше трёх дней особенно ненадёжно.', '',
        '| № | Адрес | Статус в базе | Покрыто окт./ноя./дек., дней | Ноябрь, ₽/день | Декабрь, ₽/день | Дек./ноя. | Причина исключения |', '|---|---|---|---:|---:|---:|---:|---|']
    for r in report['machines']:
        if not r['cohort']:
            lines.append(f"| {r['machine']} | {r['address'] or 'Адрес не заполнен'} | {r['status']} | {' / '.join(fmt(r[m]['days'],2) for m in ['oct','nov','dec'])} | {fmt(r['nov']['rate'])} | {fmt(r['dec']['rate'])} | {pct(r['dec_vs_nov'])} | {r['exclusion_reason']} |")
    lines += ['',
        '## Проверка безнала по фактическим датам платежей', '',
        'Те же аппараты, 1–25: '+ '; '.join(f"{m}: {fmt(v)} ₽" for m,v in report['exact_cashless'].items())+'. Это фактически датированные сопоставленные транзакции, отдельно от равномерного распределения сумм по обслуживаниям. Наличие привязок не гарантирует полноту внешней загрузки и работу терминала; сплошная внешняя сверка октября/ноября не проводилась.', '',
        'Все суммы округлены только для отображения. Исходные данные, номера, адреса и финансовые результаты остаются в приватном каталоге. База и приложение не изменялись.']
    text='\n'.join(lines)+'\n'
    (out/'report.md').write_text(text)
    # Self-contained searchable report; no remote assets or transmitted business data.
    body=markdown_html(text)
    (out/'report.html').write_text('<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Выручка: октябрь–декабрь</title><style>body{font:16px/1.5 system-ui;max-width:1450px;margin:40px auto;padding:0 24px;color:#182c3a;background:#f7f8fa}h1,h2{color:#12495a}table{border-collapse:collapse;font-size:14px;width:100%;margin:24px 0;background:white}td,th{padding:9px;border-bottom:1px solid #d5dee3;text-align:right}td:first-child,th:first-child{text-align:left}table.addresses td:nth-child(2){text-align:left}th{background:#e8f0f3;position:sticky;top:0}strong{color:#9c401e}input{font:inherit;padding:12px;width:320px;max-width:80%;border:1px solid #9aafb9;border-radius:6px}p{max-width:1100px}@media print{input{display:none}th{position:static}body{margin:0;padding:0;font-size:11px}table{font-size:9px}}</style><input id="search" placeholder="Поиск по номеру или адресу">'+body+'<script>document.getElementById("search").addEventListener("input",e=>{let q=e.target.value.toLowerCase();document.querySelectorAll("tbody tr").forEach(r=>r.hidden=!!r.querySelector("td")&&q&&!r.textContent.toLowerCase().includes(q))});</script></html>')
    flat=[]
    for r in report['machines']:
        row={k:v for k,v in r.items() if k not in ['oct','nov','dec']}
        for month in ['oct','nov','dec']:
            row.update({month+'_'+k:v for k,v in r[month].items()})
        flat.append(row)
    csv_write(out/'all-old-machines.csv',flat)
    csv_write(out/'new-machines.csv',report['new_machines'])
    csv_write(out/'monthly.csv',[dict(month=m,**r)for m,r in report['matched'].items()])
    (out/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
    new_text='# Новые аппараты декабря 2026\n\n'+lines[2]+'\n\n'+text.split('## Новые установки декабря — отдельный отчёт\n',1)[1].split('## Исключения из основного сравнения',1)[0]
    (out/'new-machines-report.md').write_text(new_text)
    (out/'new-machines-report.html').write_text('<!doctype html><meta charset="utf-8"><title>Новые аппараты декабря</title><style>body{font:16px/1.5 system-ui;margin:32px;color:#18323c}table{border-collapse:collapse;font-size:14px}td,th{padding:9px;border:1px solid #ccc}th{background:#e8f0f3}</style>'+markdown_html(new_text))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dataset',type=Path);parser.add_argument('tariff_adjustments',type=Path);parser.add_argument('output',type=Path)
    parser.add_argument('--frequency-summary',type=Path)
    args=parser.parse_args();raw=args.dataset.read_bytes()
    report=build(json.loads(raw),json.loads(args.tariff_adjustments.read_text()))
    report['dataset_sha256']=hashlib.sha256(raw).hexdigest()
    args.output.mkdir(parents=True,exist_ok=True)
    # Same cohort, complete service history retained for lag/first-interval logic.
    data=json.loads(raw);selected=set(report['cohort']);data['services']=[r for r in data['services']if r['machine_number']in selected]
    frequency_raw=json.dumps(data,ensure_ascii=False).encode()
    (args.output/'frequency-dataset.json').write_bytes(frequency_raw)
    if args.frequency_summary:
        frequency_summary=json.loads(args.frequency_summary.read_text())
        if frequency_summary['dataset_sha256'] != hashlib.sha256(frequency_raw).hexdigest():
            raise ValueError('Frequency models belong to a different cohort or snapshot')
        report['frequency_models']=frequency_summary
    render(report,args.output)
    print(json.dumps(dict(cohort=len(report['cohort']),new=len(report['new']),monthly=report['matched'],frequency=report['frequency']),ensure_ascii=False))


if __name__=='__main__':
    main()
