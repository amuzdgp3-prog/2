#!/usr/bin/env python3
"""Frozen-data monthly revenue bands, transitions and decline sensitivities.

No database/network access. Financial rows, addresses and outputs stay outside Git.
"""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
import hashlib
import html
import importlib.util
import json
from pathlib import Path
import re

spec = importlib.util.spec_from_file_location('price_report', Path(__file__).with_name('price-frequency-report.py'))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)

THRESHOLDS = (200, 400, 600, 800, 1000, 1500)
LABELS = ('<200', '200–399', '400–599', '600–799', '800–999', '1 000–1 499', '1 500+')
NAMES = ('Сентябрь', 'Октябрь', 'Ноябрь', '1–26 декабря')


def band(rate):
    return None if rate is None else sum(rate >= v for v in THRESHOLDS)


def direction(old, new):
    if old is None or new is None:
        return 'unknown'
    return 'up' if new > old else 'down' if new < old else 'same'


def comparable(months, minimum=14):
    return len(months) == 4 and all(m['rate'] is not None and m['observed_days'] >= minimum for m in months)


def address_key(value):
    return re.sub(r'[^\w]+', ' ', value.lower().replace('ё', 'е')).strip()


def flow(rows, old, new):
    counts = Counter(direction(r['bands'][old], r['bands'][new]) for r in rows)
    matrix = [[0]*7 for _ in range(7)]
    for r in rows:
        matrix[r['bands'][old]][r['bands'][new]] += 1
    assert sum(map(sum, matrix)) == len(rows)
    return dict(from_month=old, to_month=new, up=counts['up'], down=counts['down'], same=counts['same'],
                rate_up=sum(r['rates'][new] > r['rates'][old] for r in rows),
                rate_down=sum(r['rates'][new] < r['rates'][old] for r in rows), matrix=matrix)


def analyse(dataset, previous, minimum=14):
    start, end = [base.moment(previous[k]) for k in ['start', 'end']]
    intervals = base.build_intervals(dataset)
    grouped = defaultdict(list)
    for r in intervals:
        grouped[r['machine_number']].append(r)
    # Preserve the last distribution's cohort definition; require coverage in ALL months.
    december = [r for r in previous['machines'] if r['status'] == 'ACTIVE' and
                r['months'][-1]['rate'] is not None and r['months'][-1]['observed_days'] >= minimum]
    selected = [r for r in december if comparable(r['months'], minimum)]
    rows = []
    for machine in selected:
        months = machine['months']
        rates = [m['rate'] for m in months]
        n = machine['machine']
        ins = grouped[n]
        oct1 = datetime(start.year, 10, 1, tzinfo=base.TZ)
        late_start = datetime(start.year, 9, 15, tzinfo=base.TZ)
        no_first = base.allocation([r for r in ins if not r['first']], start, oct1)
        late = base.allocation(ins, late_start, oct1)
        prices = {r['price'] for r in ins if r['start'] < end and r['end'] > start}
        addresses = {address_key(p.get('address') or '') for p in dataset['placements']
                     if p['machine_number'] == n and base.moment(p['started_at']) < end and
                     (not p['ended_at'] or base.moment(p['ended_at']) > start)} - {''}
        change = base.percentage(rates[-1], rates[0])
        no_first_change = base.percentage(rates[-1], no_first['rate'])
        late_change = base.percentage(rates[-1], late['rate'])
        flags = []
        if len(prices) > 1:
            flags.append('Менялась учетная цена игры')
        if len(addresses) > 1:
            flags.append('Несколько адресов в истории')
        if any(m['anomaly_days'] for m in months):
            flags.append('Есть финансовые аномалии исходных записей')
        sensitive = change is None or no_first_change is None or abs(change-no_first_change) >= 15
        if sensitive:
            flags.append('Размер изменения чувствителен к первым показаниям')
        # A practical review flag, not proof of cause or a statistical certificate.
        persistent_fall = all(v is not None and v <= -25 for v in [change, no_first_change, late_change])
        review = persistent_fall and len(prices) == 1 and len(addresses) <= 1 and no_first['observed_days'] >= 7
        rows.append(dict(machine=n, address=machine['address'].strip().rstrip(','), months=months,
                         rates=rates, bands=[band(v) for v in rates],
                         band_move=direction(band(rates[0]), band(rates[-1])),
                         rate_move=direction(rates[0], rates[-1]), change_percent=change,
                         change_per_day=rates[-1]-rates[0],
                         december_november_percent=base.percentage(rates[-1], rates[-2]),
                         december_november_per_day=rates[-1]-rates[-2],
                         no_first_september=no_first, late_september=late,
                         no_first_change=no_first_change, late_change=late_change,
                         price_changed=len(prices)>1, address_changed=len(addresses)>1,
                         baseline_sensitive=sensitive, review_decline=review, flags=flags))
    counts = [[sum(r['bands'][month] == b for r in rows) for month in range(4)] for b in range(7)]
    assert all(sum(counts[b][m] for b in range(7)) == len(rows) for m in range(4))
    return dict(snapshot=dataset['snapshot_reference'], start=start, end=end, minimum_days=minimum,
                december_cohort=len(december), comparable_cohort=len(rows),
                omitted_monthly_coverage=[r['machine'] for r in december if not comparable(r['months'], minimum)],
                machines=rows, band_counts=counts,
                transitions=[flow(rows,a,b) for a,b in [(0,1),(1,2),(2,3),(0,3)]])


def table_rows(rows, include_flags=True):
    for r in rows:
        values = [r['machine'], r['address'], *[base.fmt(v) for v in r['rates']],
                  ' → '.join(LABELS[b] for b in r['bands']), base.pct(r['change_percent']),
                  base.fmt(r['change_per_day']), base.pct(r['december_november_percent'])]
        if include_flags:
            values.append('; '.join(r['flags']) or '—')
        yield values


def render(result, out):
    rows = result['machines']
    n = len(rows)
    if not n:
        raise ValueError('No common cohort with sufficient monthly coverage')
    totals = result['transitions'][-1]
    decline = sorted([r for r in rows if r['change_percent'] is not None], key=lambda r:r['change_percent'])[:12]
    absolute_decline = sorted(rows, key=lambda r:r['change_per_day'])[:10]
    recent_decline = sorted([r for r in rows if r['december_november_percent'] is not None], key=lambda r:r['december_november_percent'])[:10]
    growth = sorted([r for r in rows if not r['price_changed'] and not r['address_changed'] and r['change_percent'] is not None and r['change_percent']>0],
                    key=lambda r:-r['change_percent'])[:10]
    growth_price = sorted([r for r in rows if r['price_changed'] and r['change_percent'] is not None and r['change_percent']>0],
                          key=lambda r:-r['change_percent'])
    review = sorted([r for r in rows if r['review_decline']],key=lambda r:r['change_percent'])
    header = ['№','Адрес',*NAMES,'Диапазоны по месяцам','Дек. к сент.','Δ ₽/день','Дек. к нояб.','Уточнения']
    headline = [
        f"Одинаковые {n} действующих аппаратов во всех четырех месяцах; минимум {result['minimum_days']} подтвержденных дней в каждом. Это тот же декабрьский состав, что в предыдущей разбивке: {result['december_cohort']} аппаратов, исключено по истории {len(result['omitted_monthly_coverage'])}.",
        f"Сентябрь → декабрь: диапазон выше у {totals['up']}, ниже у {totals['down']}, прежний у {totals['same']}. Выручка в день выросла у {totals['rate_up']}, снизилась у {totals['rate_down']}; внутри диапазона тоже бывает заметное изменение.",
        f"Ноябрь → декабрь: диапазон выше у {result['transitions'][2]['up']}, ниже у {result['transitions'][2]['down']}, прежний у {result['transitions'][2]['same']}.",
        'В таблицах — средняя учетная выручка в ₽/день, до расходов; декабрь ограничен 1–26 числом. Неизвестный хвост не равен нулю. Переход на 20 ₽ может увеличить учетную сумму без равного роста числа игр.',
    ]
    notes = [
        'Месячный темп — сумма распределенных долей закрытых интервалов / покрытые сутки. Равномерное распределение внутри интервала — предположение; точное число наблюдаемых дней сохранено по каждому месяцу.',
        'Диапазон определяется точной ставкой, до округления. Последний столбец сравнивает декабрь с ноябрем; общий процент — декабрь с сентябрем. Это разные сравнения.',
        'Сравнивается один и тот же состав, чтобы новые и закрытые аппараты не создавали ложное изменение распределения. Вывод не описывает всю историческую сеть вместе с выбывшими точками.',
        'Первый интервал новой установки может зависеть от исходного счетчика. Проверки отдельно исключают такие интервалы из сентября и сравнивают декабрь с 15–30 сентября. При изменении оценки на 15 процентных пунктов и более ставится отметка чувствительности; это не доказывает ошибку исходных данных.',
        'Менявшиеся исторические снимки цены и несколько записей адреса отмечены. Административная новая установка по тому же адресу сама по себе не считается новым адресом. Реальная дата физической смены тарифа здесь не восстанавливается.',
        'Рост при неизменной цене не доказывает улучшение спроса или качества обслуживания. История терминальных тарифов заново не проверялась; это учетная выручка исходного отчета, не пересчитанная наличность и не прибыль.',
        'Метка устойчивого сильного снижения требует падения минимум на 25% в трех базах: весь сентябрь, сентябрь без первых интервалов и 15–30 сентября, при прежней цене и адресе и минимум семи наблюдаемых днях очищенной базы. Это приоритет проверки, а не установленная причина или статистическая гарантия.',
        'Финансовые аномалии не обнуляются и не удаляются молча из общего рейтинга; флаги и покрытие аномальных периодов показаны в подробных данных. При выборе действий проверить исходные записи, доступность аппарата, игрушки, оплату и местный спрос.',
    ]
    md=['# Изменение диапазонов выручки по месяцам','']+['- '+v for v in headline]
    md+=['','## Распределение одного состава по месяцам','','| ₽/день | '+' | '.join(NAMES)+' |','|---|---:|---:|---:|---:|']
    distribution=[]
    for b in reversed(range(7)):
        values=[f'{v} ({v/n*100:.1f}%)'.replace('.',',') for v in result['band_counts'][b]]
        md.append('| '+LABELS[b]+' | '+' | '.join(values)+' |')
        distribution.append([LABELS[b],*values])
    md+=['','## Переходы между диапазонами','','| Сравнение | Выше | Ниже | Прежний |','|---|---:|---:|---:|']
    for t in result['transitions']:
        md.append(f"| {NAMES[t['from_month']]} → {NAMES[t['to_month']]} | {t['up']} | {t['down']} | {t['same']} |")
    def md_table(group):
        return ['| '+' | '.join(header)+' |','|'+'---|'*len(header)]+[
            '| '+' | '.join(str(v).replace('|','/') for v in values)+' |' for values in table_rows(group)]
    sections=[('Сильнейшее снижение к сентябрю, в процентах',decline),
              ('Сильнейшее снижение к сентябрю, в рублях в день',absolute_decline),
              ('Самые сильные недавние падения: декабрь к ноябрю',recent_decline),
              ('Наибольший рост при неизменной учетной цене и адресе',growth),
              ('Рост с изменением учетной цены',growth_price),
              ('Сильное снижение сохраняется при разных сентябрьских базах',review),
              ('Перешли в более высокий диапазон к сентябрю',[r for r in rows if r['band_move']=='up']),
              ('Перешли в более низкий диапазон к сентябрю',[r for r in rows if r['band_move']=='down']),
              ('Остались в прежнем диапазоне',[r for r in rows if r['band_move']=='same'])]
    for title, group in sections:
        md+=['','## '+title,'']+md_table(group)
    md+=['','## Проверки сентябрьской базы','','| № | Адрес | Сентябрь | Без первых интервалов | 15–30 сентября | Дек. к полному сент. | Дек. к очищенному сент. | Дек. к 15–30 сент. |','|---|---|---:|---:|---:|---:|---:|---:|']
    for r in sorted(rows,key=lambda r:base.machine_key(r['machine'])):
        md.append('| '+' | '.join([r['machine'],r['address'],base.fmt(r['rates'][0]),
            base.fmt(r['no_first_september']['rate']),base.fmt(r['late_september']['rate']),
            base.pct(r['change_percent']),base.pct(r['no_first_change']),base.pct(r['late_change'])])+' |')
    md+=['','## Как читать результат','']+['- '+v for v in notes]
    (out/'report.md').write_text('\n'.join(md)+'\n')
    colors=['#f7e4e0','#f4e3ce','#f5eccb','#e6edda','#d5e8e7','#c2dfe5','#9fc9d3']
    def html_table(group):
        body=''
        for r,values in zip(group,table_rows(group)):
            cells=[]
            for i,v in enumerate(values):
                style=f' style="background:{colors[r["bands"][i-2]]}"' if 2<=i<=5 else ''
                cells.append('<td'+style+'>'+html.escape(str(v))+'</td>')
            query=html.escape((r['machine']+' '+r['address']).lower(),quote=True)
            body+=f'<tr data-query="{query}" data-move="{r["band_move"]}">'+''.join(cells)+'</tr>'
        return '<div class="scroll"><table><thead><tr>'+''.join('<th>'+v+'</th>'for v in header)+'</tr></thead><tbody>'+body+'</tbody></table></div>'
    page='''<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Выручка: диапазоны по месяцам</title><style>body{font:15px/1.5 system-ui,sans-serif;background:#f4f6f7;color:#17333d;margin:0}main{max-width:1700px;padding:28px;margin:auto}h1{font-size:30px}h2{font-size:22px;margin-top:30px}li{margin:8px 0;max-width:1100px}.box{padding:18px;border:1px solid #d5dfe2;background:white;border-radius:8px}.scroll{overflow:auto}table{border-collapse:collapse;font-size:12px;width:100%;background:white}th,td{text-align:left;padding:10px;border-bottom:1px solid #dce4e7;vertical-align:top}th{background:#163e49;color:white}td:nth-child(2){min-width:170px}input,select,button{padding:9px;font:inherit;border:1px solid #b8c5c9;border-radius:5px;margin:6px}a{color:#075c73}.stack{display:flex;height:30px;margin:6px 0}.stack span{display:inline-block;text-align:center;font-size:11px;overflow:hidden}p{max-width:1150px}@media print{body{background:white}main{padding:0}input,select,button,.links{display:none}.scroll{overflow:visible}table{font-size:9px}td,th{padding:5px}tr{break-inside:avoid}@page{size:A3 landscape;margin:12mm}}</style><main><h1>Выручка: диапазоны по месяцам</h1>'''
    page+='<div class="box"><ul>'+''.join('<li>'+html.escape(v)+'</li>'for v in headline)+'</ul></div>'
    page+='<p class="links"><a href="report.md">Полный текстовый отчет</a> · <a href="machines.csv">Все аппараты CSV</a> · <a href="band-counts.csv">Распределение CSV</a> · <button onclick="print()">Печать / PDF</button></p>'
    page+='<h2>Как менялось распределение</h2><p>Один и тот же состав. Подпись сегмента — диапазон ₽/день; наведение показывает число аппаратов.</p>'
    for m in range(4):
        page+='<b>'+NAMES[m]+'</b><div class="stack">'
        for b in range(7):
            v=result['band_counts'][b][m]
            if v:page+=f'<span style="width:{v/n*100}%;background:{colors[b]}" title="{LABELS[b]}: {v}">{LABELS[b]}</span>'
        page+='</div>'
    page+='<div class="scroll"><table><tr><th>₽/день</th>'+''.join('<th>'+v+'</th>'for v in NAMES)+'</tr>'+''.join('<tr>'+''.join('<td>'+html.escape(v)+'</td>'for v in values)+'</tr>'for values in distribution)+'</table></div>'
    for title,group in sections[:6]:
        page+='<h2>'+title+'</h2>'+html_table(group)
    page+='<h2>Каждый аппарат</h2><p>Цвет показывает диапазон. Числа в месячных ячейках — ₽/день. Переход диапазона и изменение самой ставки различаются.</p><input id="search" placeholder="Номер или адрес"><select id="move"><option value="">Все переходы</option><option value="up">Диапазон выше</option><option value="down">Диапазон ниже</option><option value="same">Прежний диапазон</option></select><span id="count"></span><section id="all">'+html_table(rows)+'</section>'
    page+='<h2>Ограничения и проверки</h2><ul>'+''.join('<li>'+html.escape(v)+'</li>'for v in notes)+'</ul></main>'
    page+='''<script>const rows=[...document.querySelectorAll('#all tbody tr')];function filter(){let q=document.getElementById('search').value.toLowerCase().trim().replace(/^№/,'');let m=document.getElementById('move').value,n=0;for(let r of rows){r.hidden=!(r.dataset.query.includes(q)&&(!m||r.dataset.move===m));if(!r.hidden)n++}document.getElementById('count').textContent='Показано '+n+' из '+rows.length}document.getElementById('search').addEventListener('input',filter);document.getElementById('move').addEventListener('change',filter);filter();</script></html>'''
    (out/'report.html').write_text(page)
    flat=[]
    for r in rows:
        item=dict(machine=r['machine'],address=r['address'])
        for i,m in enumerate(r['months']):
            item[m['month']+'_rate']=m['rate'];item[m['month']+'_band']=LABELS[r['bands'][i]]
            item[m['month']+'_covered_days']=m['observed_days']
        item.update(band_move=r['band_move'],rate_move=r['rate_move'],change_percent=r['change_percent'],
                    change_per_day=r['change_per_day'],december_november_percent=r['december_november_percent'],
                    no_first_change=r['no_first_change'],late_change=r['late_change'],
                    price_changed=r['price_changed'],address_changed=r['address_changed'],flags='; '.join(r['flags']))
        flat.append(item)
    base.write_csv(out/'machines.csv',flat)
    base.write_csv(out/'band-counts.csv',[dict(month=NAMES[m],band=LABELS[b],count=result['band_counts'][b][m],
                                            percent=result['band_counts'][b][m]/n*100)for m in range(4)for b in range(7)])
    steps=[]
    for t in result['transitions']:
        for r in rows:
            a,b=t['from_month'],t['to_month']
            steps.append(dict(machine=r['machine'],address=r['address'],from_month=NAMES[a],to_month=NAMES[b],
                              from_band=LABELS[r['bands'][a]],to_band=LABELS[r['bands'][b]],
                              move=direction(r['bands'][a],r['bands'][b]),change_percent=base.percentage(r['rates'][b],r['rates'][a])))
    base.write_csv(out/'step-moves.csv',steps)
    return dict(cohort=n,transitions=result['transitions'],
                review_declines=[r['machine']for r in review],
                top_growth_same_price=[r['machine']for r in growth],
                top_recent_decline=[r['machine']for r in recent_decline])


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dataset',type=Path)
    parser.add_argument('previous_results',type=Path)
    parser.add_argument('output',type=Path)
    args=parser.parse_args()
    raw=args.dataset.read_bytes();data=json.loads(raw);previous=json.loads(args.previous_results.read_text())
    assert previous['dataset_sha256']==hashlib.sha256(raw).hexdigest(), 'Different source snapshots'
    result=analyse(data,previous)
    result['dataset_sha256']=previous['dataset_sha256']
    result['previous_results_sha256']=hashlib.sha256(args.previous_results.read_bytes()).hexdigest()
    args.output.mkdir(parents=True,exist_ok=True)
    summary=render(result,args.output)
    (args.output/'results.json').write_text(json.dumps(result,ensure_ascii=False,indent=2,default=base.json_default,allow_nan=False))
    (args.output/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2))
    print(json.dumps({k:v for k,v in summary.items()if k!='transitions'},ensure_ascii=False))


if __name__=='__main__':
    main()
