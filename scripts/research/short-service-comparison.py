#!/usr/bin/env python3
"""Frozen-data comparison of exactly 1–2 vs 3–5 elapsed days per machine.

No database/network access. Private business outputs must remain outside Git.
Candidate labels prioritize a trial; they do not establish causal or net profit gains.
"""
import argparse
from collections import defaultdict
from datetime import datetime
import hashlib
import html
import importlib.util
import json
from pathlib import Path

import numpy as np
import pandas as pd


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


base = load('price_report', 'price-frequency-report.py')
frequency = load('frequency', 'service-frequency.py')
helpers = frequency.load_helpers()
MONTHS = {'09':'сентябрь','10':'октябрь','11':'ноябрь','12':'декабрь'}


def month_label(value):
    return MONTHS.get(value[5:], value)


def regime(row, calendar=False):
    days = (row['end'].date()-row['start'].date()).days if calendar else row['days']
    return 'short' if 1 <= days <= 2 else 'medium' if 3 <= days <= 5 else None


def match(rows, calendar=False):
    groups = defaultdict(lambda: {'short': [], 'medium': []})
    for row in rows:
        which = regime(row, calendar)
        if which:
            key = (row['placement_id'], row['end'].strftime('%Y-%m'), row['price'])
            groups[key][which].append(row)
    return [dict(placement_id=key[0], month=key[1], price=key[2], **group)
            for key, group in sorted(groups.items())
            if len(group['short']) >= 2 and len(group['medium']) >= 2]


def summarize(pairs):
    if not pairs:
        return dict(short_rate=None, medium_rate=None, change=None, short_n=0, medium_n=0,
                    strata=0, months=0, positive_strata=0, breakdown=[])
    detail = []
    for pair in pairs:
        a, b = [base.rate_stats(pair[name]) for name in ['short', 'medium']]
        if not a['n'] or not b['n']:
            raise ValueError('A matched group lost an entire regime')
        detail.append(dict(placement_id=pair['placement_id'], month=pair['month'], price=pair['price'],
                           short=a, medium=b, weight=min(a['days'], b['days']),
                           change=base.percentage(a['rate'], b['rate'])))
    weight = sum(p['weight'] for p in detail)
    a = sum(p['short']['rate']*p['weight'] for p in detail)/weight
    b = sum(p['medium']['rate']*p['weight'] for p in detail)/weight
    return dict(short_rate=a, medium_rate=b, change=base.percentage(a, b),
                short_n=sum(p['short']['n'] for p in detail), medium_n=sum(p['medium']['n'] for p in detail),
                strata=len(detail), months=len({p['month'] for p in detail}),
                positive_strata=sum(p['change'] is not None and p['change'] > 0 for p in detail), breakdown=detail)


def leave_one_out(pairs):
    if not pairs:
        return None
    values = []
    for pair in pairs:
        for row in pair['short']+pair['medium']:
            reduced = [dict(p, short=[v for v in p['short'] if v['id'] != row['id']],
                            medium=[v for v in p['medium'] if v['id'] != row['id']]) for p in pairs]
            value = summarize(reduced)['change']
            if value is not None:
                values.append(value)
    return [min(values), max(values)] if values else None


def frame_for(pairs):
    rows = []
    for pair in pairs:
        for which in ['short', 'medium']:
            for r in pair[which]:
                rows.append(dict(machine_number=r['machine_number'], short=float(which=='short'),
                                 cell=f"{r['placement_id']}_{pair['month']}_{r['price']}",
                                 week=r['end'].strftime('%G-W%V'),
                                 weekend=helpers.weekend_share(pd.Timestamp(r['start']), pd.Timestamp(r['end'])),
                                 log_rate=np.log1p(max(float(r['revenue'])/r['days'], 0.))))
    return pd.DataFrame(rows)


def adjusted_point(pairs, week=False):
    """Per-machine point sensitivity only; do not use one-machine clustered CIs."""
    if not pairs:
        return dict(identified=False, reason='no_matched_groups')
    f = frame_for(pairs)
    nuisance = [pd.get_dummies(f.cell, dtype=float)]
    if week:
        nuisance.append(pd.get_dummies(f.week, dtype=float, drop_first=True))
    nuisance.append(f[['weekend']])
    controls = pd.concat(nuisance, axis=1).to_numpy(float)
    treatment = f.short.to_numpy(float)
    y = f.log_rate.to_numpy(float)
    residual_t = treatment-controls@np.linalg.lstsq(controls, treatment, rcond=None)[0]
    residual_y = y-controls@np.linalg.lstsq(controls, y, rcond=None)[0]
    rank = np.linalg.matrix_rank(np.column_stack([controls, treatment]))
    df = len(f)-rank
    if np.linalg.norm(residual_t) < 1e-8:
        return dict(identified=False, reason='calendar_collinear', residual_df=df)
    if df < 4:
        return dict(identified=False, reason='insufficient_residual_df', residual_df=df)
    beta = float(residual_t@residual_y/(residual_t@residual_t))
    return dict(identified=True, percent=float(np.expm1(beta)*100), residual_df=df,
                limitation='point sensitivity of log(revenue/day+1), no individual confidence claim')


LABELS = {
    'trial': 'Есть смысл проверить режим 1–2 дня',
    'inconsistent': 'Общий плюс есть, но результат неустойчив',
    'no_gain': 'Убедительного личного основания учащать нет',
    'insufficient': 'Мало сопоставимых данных',
    'no_pairs': 'Нет сопоставимых пар режимов',
    'historical': 'Сравнение относится к прежней точке или цене',
}


def assessment(exact, calendar, loo, adjusted, machine, current_pid):
    if not exact['strata']:
        return 'no_pairs'
    if machine['status'] != 'ACTIVE' or any(p['placement_id'] != current_pid or
            p['price'] != float(machine['price_per_game']) for p in exact['breakdown']):
        return 'historical'
    if exact['short_n'] < 4 or exact['medium_n'] < 4 or exact['months'] < 2:
        return 'insufficient'
    if exact['change'] is None or exact['change'] < 10:
        return 'no_gain'
    consistent = exact['positive_strata'] == exact['strata']
    sensitivity = calendar['change'] is not None and calendar['change'] > 0
    single_period_safe = loo is not None and loo[0] > 0
    adjusted_positive = adjusted.get('identified') and adjusted['percent'] > 0
    return 'trial' if consistent and sensitivity and single_period_safe and adjusted_positive else 'inconsistent'


def analyse(data, start, end):
    raw = base.build_intervals(data)
    clean = [r for r in raw if base.stable_regular(r) and not r['is_financial_anomaly']
             and not r['previous_anomaly'] and r['start'] >= start and r['end'] <= end]
    places = defaultdict(list)
    for p in data['placements']:
        places[p['machine_number']].append(p)
    locations = {l['id']: l for l in data['locations']}
    rows, network_pairs, interval_rows = [], [], []
    for machine in sorted(data['machines'], key=lambda x: base.machine_key(x['machine_number'])):
        n = machine['machine_number']
        relevant = [r for r in clean if r['machine_number'] == n]
        exact_pairs, calendar_pairs = match(relevant), match(relevant, calendar=True)
        exact, calendar = summarize(exact_pairs), summarize(calendar_pairs)
        loo = leave_one_out(exact_pairs)
        adjusted = adjusted_point(exact_pairs)
        week_adjusted = adjusted_point(exact_pairs, week=True)
        ps = sorted(places[n], key=lambda p: base.moment(p['started_at']))
        current = ps[-1] if ps else None
        current_pid = current['id'] if current and not current['ended_at'] else None
        address = (current.get('address') or locations[current['location_id']].get('address') or
                   locations[current['location_id']]['name']) if current else 'нет размещения'
        address = address.strip().rstrip(',')
        category = assessment(exact, calendar, loo, adjusted, machine, current_pid)
        # A positive past average is not an instruction to add visits today.
        rows.append(dict(machine=n, address=address, status=machine['status'],
                         current_price=float(machine['price_per_game']), exact=exact, calendar=calendar,
                         total_short=sum(regime(r)=='short' for r in relevant),
                         total_medium=sum(regime(r)=='medium' for r in relevant),
                         leave_one_out_percent=loo, weekend_adjusted=adjusted, week_adjusted=week_adjusted,
                         category=category, label=LABELS[category]))
        network_pairs.extend(exact_pairs)
        for mode, pairs in [('exact', exact_pairs), ('calendar', calendar_pairs)]:
            for pair in pairs:
                for which in ['short', 'medium']:
                    for r in pair[which]:
                        interval_rows.append(dict(machine=n, mode=mode, regime=which, service_id=r['id'],
                            placement_id=r['placement_id'], month=pair['month'], price=r['price'],
                            start=r['start'].isoformat(), end=r['end'].isoformat(), days=r['days'], revenue=r['revenue']))
    f = frame_for(network_pairs)
    models = {}
    if len(f) and f.machine_number.nunique() >= 2:
        for name, effects in [('month_and_weekends', []), ('week_and_weekends', ['week'])]:
            result = frequency.model(f, 'log_rate', ['short','weekend'], absorb='cell', effects=effects)
            if result['n'] <= result['parameters']:
                raise ValueError('Saturated network model')
            models[name] = result
    return dict(snapshot=data['snapshot_reference'], start=start, end=end, machines=rows,
                clean_intervals=len(clean), exact_short=sum(regime(r)=='short' for r in clean),
                exact_medium=sum(regime(r)=='medium' for r in clean), network_models=models,
                matched_intervals=interval_rows)


def render(result, out):
    rows = result['machines']
    trial = sorted([r for r in rows if r['category']=='trial'],key=lambda r: -r['exact']['change'])
    inconsistent = sorted([r for r in rows if r['category']=='inconsistent'],key=lambda r: -r['exact']['change'])
    matched = sum(r['exact']['strata']>0 for r in rows)
    model = result['network_models'].get('week_and_weekends',{}).get('coefficients',{}).get('short',{})
    headline = [
        f"Данные: {result['start']:%d.%m.%Y} — {(result['end']-pd.Timedelta(days=1)):%d.%m.%Y}, тот же замороженный срез, что и в предыдущем отчете. Проверены все {len(rows)} аппаратов.",
        f"Чистые интервалы: строго 24–48 часов — {result['exact_short']}; строго 72–120 часов — {result['exact_medium']}. Между 48 и 72 часами и за пределами групп интервалы исключены, без округления.",
        f"Для {matched} аппаратов есть сравнимые интервалы на одном месте, в том же месяце и по одной цене. Наиболее последовательный сигнал для пробного режима 1–2 дня — у {len(trial)} аппаратов. Это кандидаты на проверку, не доказанная прибыль.",
    ]
    if model.get('identified'):
        headline.append(f"По сопоставимой части сети модель с учетом календарных недель и выходных дает {base.pct(model['percent'])}; интервал оценки {base.pct(model['percent_ci'][0])}…{base.pct(model['percent_ci'][1])}. Общий гарантированный прирост не установлен.")
    notes = [
        'Сравнивается выручка в день: сумма закрытого интервала / фактические часы × 24. Безнал входит в сумму. Учетная выручка не равна пересчитанной наличности или прибыли.',
        'Только целые REGULAR–REGULAR интервалы одной установки, со стабильными соседними снимками цены, без финансовой аномалии у обеих границ. Первые интервалы, открытые хвосты, смены цены и переезды не смешиваются.',
        'Сопоставимая группа — одно место, месяц закрытия и цена. Нужно минимум два интервала каждой длины в группе. Обе ставки получают одинаковый вес — меньшее покрытие дней двух режимов. Числа интервалов в таблице относятся только к таким группам; все доступные числа также есть в CSV.',
        'Календарная проверка: разница московских дат визитов 1–2 и 3–5 дней, при фактической длительности не менее суток. Например, 2 дня 3 часа исключены из строгой группы, но могут входить в календарную. Денежная ставка всегда делится на точную длительность.',
        'Для приоритета пробного режима дополнительно нужны ≥4 интервалов каждого режима, ≥2 месяцев, преимущество ≥10%, положительное направление в каждой сопоставимой группе, положительная календарная проверка, сохранение плюса при удалении любого одного интервала и после поправки на долю выходных. Точка и цена должны оставаться текущими. Порог 10% — организационный фильтр, не статистический уровень значимости.',
        'Индивидуальная поправка на выходные — чувствительность точечной оценки log(выручка/день+1). Доверительный интервал по одному аппарату не заявляется. При менее чем четырех остаточных степенях свободы или календарной коллинеарности коэффициент не публикуется.',
        'Полноценная индивидуальная поправка на календарные недели часто невозможна из-за малого числа визитов. Общие недели учтены в модели сети, но это не доказывает личный эффект каждого кандидата. Из многих сравнений могут случайно выделяться большие проценты.',
        'График обслуживания зависит от спроса, маршрута, неисправностей и состояния игрушек. Выручка по коротким интервалам может оказаться выше из-за выбора дней. Не следует превращать наблюдаемый процент в обещанный прирост.',
        'Расходы дополнительных выездов здесь не измерены. Имеет смысл провести ограниченный пробный режим на отмеченных аппаратах с неизменной ценой и настройками, контролем выходных, игрушек, состояния и затрат. Сравнивать чистый результат с заранее выбранными контрольными точками.',
    ]
    def values(row):
        e, c = row['exact'], row['calendar']
        return [row['machine'],row['address'],base.fmt(e['short_rate']),base.fmt(e['medium_rate']),
                base.pct(e['change']),f"{e['short_n']} / {e['medium_n']}",str(e['months']),
                base.pct(c['change']),row['label']]
    headers = ['№','Адрес','1–2 суток, ₽/день','3–5 суток, ₽/день','Разница','Интервалов 1–2 / 3–5','Месяцев','По датам визитов','Оценка']
    md = ['# Обслуживание 1–2 дня против 3–5 дней','']+['- '+v for v in headline]
    def md_table(group):
        return ['| '+' | '.join(headers)+' |','|'+'---|'*len(headers)]+[
            '| '+' | '.join(str(v).replace('|','/') for v in values(row))+' |' for row in group]
    md += ['', '## Где сначала проверить более частое обслуживание','']+md_table(trial)
    for row in trial:
        e=row['exact'];loo=row['leave_one_out_percent']
        changes=', '.join(month_label(p['month'])+': '+base.pct(p['change']) for p in e['breakdown'])
        md += ['',f"№{row['machine']} — {row['address']}: по месяцам {changes}. При удалении любого одного интервала: {base.pct(loo[0])}…{base.pct(loo[1])}. Поправка на выходные: {base.pct(row['weekend_adjusted']['percent'])}. Это проверка чувствительности, не прогноз."]
    md += ['', '## Общий плюс есть, но направление по месяцам нестабильно','']+md_table(inconsistent)
    for row in inconsistent:
        md += ['',f"№{row['machine']} — {row['address']}: "+', '.join(month_label(p['month'])+': '+base.pct(p['change']) for p in row['exact']['breakdown'])+'.']
    md += ['', '## Все аппараты','']+md_table(rows)
    md += ['', '## Как читать результат','']+['- '+n for n in notes]
    (out/'report.md').write_text('\n'.join(md)+'\n')
    def table(group):
        head='<thead><tr>'+''.join('<th>'+html.escape(h)+'</th>' for h in headers)+'</tr></thead>'
        body=''
        for row in group:
            tds=''.join('<td>'+html.escape(str(v))+'</td>' for v in values(row))
            detail=', '.join(month_label(p['month'])+': '+base.pct(p['change']) for p in row['exact']['breakdown'])
            if detail:
                tds=tds[:-5]+'<small>'+html.escape(detail)+'</small></td>'
            query=html.escape((row['machine']+' '+row['address']).lower(),quote=True)
            body+=f'<tr data-query="{query}">'+tds+'</tr>'
        return '<div class="scroll"><table>'+head+'<tbody>'+body+'</tbody></table></div>'
    page='''<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Обслуживание: 1–2 против 3–5 дней</title><style>body{font:15px/1.5 system-ui,sans-serif;color:#17333d;background:#f4f6f7;margin:0}main{max-width:1450px;margin:auto;padding:28px}h1{font-size:30px}h2{font-size:22px;margin-top:30px}p,li{max-width:1100px}li{margin:8px 0}.box{background:white;padding:18px;border:1px solid #d5dfe2;border-radius:8px}.scroll{overflow:auto}table{width:100%;border-collapse:collapse;font-size:13px;background:white}td,th{padding:10px;border-bottom:1px solid #dce4e7;text-align:left;vertical-align:top}th{background:#163e49;color:white}td:nth-child(2){min-width:170px}small{display:block;color:#63757b;font-size:11px}input,button{padding:9px;font:inherit;border:1px solid #b8c5c9;border-radius:5px;margin:6px}a{color:#075c73}@media print{body{background:white}main{padding:0}input,button,.links{display:none}.scroll{overflow:visible}table{font-size:10px}td,th{padding:6px}tr{break-inside:avoid}@page{size:A3 landscape;margin:12mm}}</style><main><h1>Обслуживание: 1–2 против 3–5 дней</h1>'''
    page+='<div class="box"><ul>'+''.join('<li>'+html.escape(v)+'</li>'for v in headline)+'</ul></div>'
    page+='<p class="links"><a href="report.md">Текстовый отчет</a> · <a href="machines.csv">Все аппараты CSV</a> · <a href="matched-intervals.csv">Сравниваемые интервалы CSV</a> · <button onclick="print()">Печать / PDF</button></p>'
    page+='<h2>Где сначала проверить более частое обслуживание</h2><p>Это приоритет ограниченного пробного режима. Прибыль дополнительных выездов пока не установлена.</p>'+table(trial)
    page+='<h2>Средний плюс есть, но направление нестабильно</h2><p>У этих аппаратов разные месяцы дают разное направление. Учащать на основании одного среднего процента преждевременно.</p>'+table(inconsistent)
    page+='<h2>Все аппараты</h2><input id="search" placeholder="Номер или адрес"><span id="count"></span><section id="all">'+table(rows)+'</section>'
    page+='<h2>Условия сравнения и ограничения</h2><ul>'+''.join('<li>'+html.escape(v)+'</li>'for v in notes)+'</ul></main>'
    page+='''<script>const rows=[...document.querySelectorAll('#all tbody tr')];function filter(){let q=document.getElementById('search').value.toLowerCase().trim().replace(/^№/,'');let n=0;for(let r of rows){r.hidden=!r.dataset.query.includes(q);if(!r.hidden)n++}document.getElementById('count').textContent='Показано '+n+' из '+rows.length}document.getElementById('search').addEventListener('input',filter);filter();</script></html>'''
    (out/'report.html').write_text(page)
    flat=[]
    for r in rows:
        e,c=r['exact'],r['calendar']
        flat.append(dict(machine=r['machine'],address=r['address'],status=r['status'],current_price=r['current_price'],
            short_rate=e['short_rate'],medium_rate=e['medium_rate'],change=e['change'],short_n=e['short_n'],medium_n=e['medium_n'],
            total_short=r['total_short'],total_medium=r['total_medium'],months=e['months'],strata=e['strata'],
            calendar_change=c['change'],leave_one_out_low=r['leave_one_out_percent'][0] if r['leave_one_out_percent']else None,
            leave_one_out_high=r['leave_one_out_percent'][1]if r['leave_one_out_percent']else None,
            weekend_adjusted=r['weekend_adjusted'].get('percent'),week_adjusted=r['week_adjusted'].get('percent'),
            category=r['category'],note=r['label']))
    base.write_csv(out/'machines.csv',flat)
    base.write_csv(out/'matched-intervals.csv',result['matched_intervals'])
    return dict(machines=len(rows),matched_machines=matched,trial=[r['machine']for r in trial],
                inconsistent=[r['machine']for r in inconsistent],network_week_adjusted=model)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dataset',type=Path)
    parser.add_argument('output',type=Path)
    parser.add_argument('--start',required=True)
    parser.add_argument('--end',required=True)
    args=parser.parse_args()
    raw=args.dataset.read_bytes();data=json.loads(raw)
    start,end=[datetime.fromisoformat(v).replace(tzinfo=base.TZ)for v in [args.start,args.end]]
    assert start<end<=base.moment(data['snapshot_reference'])
    result=analyse(data,start,end)
    result['dataset_sha256']=hashlib.sha256(raw).hexdigest()
    args.output.mkdir(parents=True,exist_ok=True)
    summary=render(result,args.output)
    (args.output/'results.json').write_text(json.dumps(helpers.clean_json(result),ensure_ascii=False,indent=2,default=base.json_default,allow_nan=False))
    (args.output/'summary.json').write_text(json.dumps(helpers.clean_json(summary),ensure_ascii=False,indent=2,allow_nan=False))
    print(json.dumps(helpers.clean_json(summary),ensure_ascii=False))


if __name__=='__main__':
    main()
