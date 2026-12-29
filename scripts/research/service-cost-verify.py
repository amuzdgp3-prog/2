"""Independent read-only verification of the saved cost workbook, using Decimal."""
import json
import sys
import zipfile
from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path
from xml.etree import ElementTree as ET

snapshot_path, cohort_path, workbook_path, adjustments_path, result_path = map(Path, sys.argv[1:])
data = json.loads(snapshot_path.read_text())
cohort = json.loads(cohort_path.read_text())
adjustments = json.loads(adjustments_path.read_text())
ns = {'x': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
relationship_ns = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
element_order = ('sheetPr dimension sheetViews sheetFormatPr cols sheetData sheetCalcPr '
                 'sheetProtection protectedRanges scenarios autoFilter sortState dataConsolidate '
                 'customSheetViews mergeCells phoneticPr conditionalFormatting dataValidations '
                 'hyperlinks printOptions pageMargins pageSetup headerFooter rowBreaks colBreaks '
                 'customProperties cellWatches ignoredErrors smartTags drawing legacyDrawing '
                 'legacyDrawingHF picture oleObjects controls webPublishItems tableParts extLst').split()


def near(actual, expected):
    assert abs(Decimal(str(actual)) - Decimal(str(expected))) < Decimal('0.000001'), (actual, expected)


def column(index):
    result = ''
    while index:
        index, rest = divmod(index - 1, 26)
        result = chr(65 + rest) + result
    return result


def excel_date(value):
    return date(1899, 12, 30) + timedelta(days=int(value))


sheets = {}
formula_count = 0
with zipfile.ZipFile(workbook_path) as archive:
    shared = []
    if 'xl/sharedStrings.xml' in archive.namelist():
        shared = [''.join(item.itertext()) for item in ET.fromstring(archive.read('xl/sharedStrings.xml'))]
    book = ET.fromstring(archive.read('xl/workbook.xml'))
    rels = {r.attrib['Id']: r.attrib['Target'] for r in ET.fromstring(archive.read('xl/_rels/workbook.xml.rels'))}
    names = [s.attrib['name'] for s in book.find('x:sheets', ns)]
    assert names == [cohort['sheet']], names
    for s in book.find('x:sheets', ns):
        target = rels[s.attrib[f'{{{relationship_ns}}}id']]
        target = target.lstrip('/') if target.startswith('/') else 'xl/' + target
        root = ET.fromstring(archive.read(target))
        order = [element_order.index(e.tag.split('}')[-1]) for e in root]
        assert order == sorted(order), (s.attrib['name'], order)
        for view in root.findall('x:sheetViews/x:sheetView', ns):
            assert len(view.findall('x:pane', ns)) <= 1
        for tag in ['hyperlinks', 'printOptions', 'pageMargins', 'pageSetup']:
            assert len(root.findall('x:' + tag, ns)) <= 1
        cells = {}
        for c in root.findall('.//x:sheetData/x:row/x:c', ns):
            assert c.attrib.get('t') != 'e', (s.attrib['name'], c.attrib['r'], ET.tostring(c))
            v = c.find('x:v', ns)
            value = v.text if v is not None else None
            if c.attrib.get('t') == 's':
                value = shared[int(value)]
            elif c.attrib.get('t') == 'inlineStr':
                value = ''.join(c.find('x:is', ns).itertext())
            f = c.find('x:f', ns)
            formula_count += f is not None
            cells[c.attrib['r']] = (value, f.text if f is not None else None)
        sheets[s.attrib['name']] = cells

costs = defaultdict(Decimal)
revenue = defaultdict(Decimal)
visit_counts = defaultdict(int)
by_service = defaultdict(Decimal)
for d in data['distributions']:
    amount = Decimal(d['unit_cost_snapshot']) * d['quantity']
    near(amount, d['amount'])
    by_service[str(d['service_id'])] += amount
for s in data['services']:
    near(by_service[str(s['id'])], s['toy_cost'])
    key = (s['machine_number'], s['service_date'][:7])
    costs[key] += Decimal(s['toy_cost'])
    revenue[key] += Decimal(s['revenue'])
    visit_counts[key] += 1

months = sorted(cohort['members'][0]['plan_revenue'])
assert len(months) == 6
group = adjustments['eligible_group']
models = set(adjustments['modeled_machines'])
records = {}
for month in months:
    reference = [m for m in cohort['members'] if m['group'] == group and m['number'] not in models]
    actual_revenue = sum((revenue[(m['number'], month)] for m in reference), Decimal(0))
    actual_cost = sum((costs[(m['number'], month)] for m in reference), Decimal(0))
    weights = {}
    for m in cohort['members']:
        key = (m['number'], month)
        base = costs[key]
        weight = revenue[key]
        available = visit_counts[key] > 0
        if m['number'] in models:
            planned = m['plan_revenue'][month]
            available = planned is not None and month >= adjustments['model_start']
            if available:
                assert actual_revenue > 0
                weight = Decimal(str(planned))
                base = (weight * actual_cost / actual_revenue).quantize(Decimal('0.01'), rounding='ROUND_HALF_UP')
        if m['group'] == group and available:
            weights[m['number']] = int(weight * 100)
        records[key] = {'base': base, 'extra': 0, 'available': available}
    budget = int(Decimal(adjustments['monthly_extra_costs'].get(month, '0')) * 100)
    denominator = sum(weights.values())
    assert denominator > 0 or budget == 0
    portions = {n: (budget * weight // denominator if denominator else 0) for n, weight in weights.items()}
    remainders = {n: (budget * weight % denominator if denominator else 0) for n, weight in weights.items()}
    priority = sorted(weights, key=lambda n: (-remainders[n], n))
    for n in priority[:budget - sum(portions.values())]:
        portions[n] += 1
    assert sum(portions.values()) == budget
    for n, amount in portions.items():
        records[(n, month)]['extra'] = amount

cells = sheets[cohort['sheet']]
checked = 0
total_cost = Decimal(0)
total_revenue = Decimal(0)
for m in cohort['members']:
    row = m['row_number']
    assert cells[f'A{row}'][0] == m['number']
    if m['number'] in models:
        assert 'модель' in cells[f'B{row}'][0]
    machine_cost = Decimal(0)
    machine_revenue = Decimal(0)
    for i, month in enumerate(months):
        cost_column = column(4 + 2 * i)
        revenue_column = column(5 + 2 * i)
        record = records[(m['number'], month)]
        expected = record['base'] + Decimal(record['extra']) / 100
        actual, formula = cells[f'{cost_column}{row}']
        assert formula
        if record['available']:
            near(actual, expected)
        else:
            assert actual == '—', (m['number'], month, actual)
        planned = m['plan_revenue'][month]
        actual_revenue, revenue_formula = cells[f'{revenue_column}{row}']
        assert revenue_formula
        if planned is None:
            assert actual_revenue == '—'
        else:
            near(actual_revenue, planned)
            machine_revenue += Decimal(str(planned))
        machine_cost += expected
        checked += 1
    near(cells[f'P{row}'][0], machine_cost)
    near(cells[f'Q{row}'][0], machine_revenue)
    total_cost += machine_cost
    total_revenue += machine_revenue
near(cells['P24'][0], total_cost)
near(cells['Q24'][0], total_revenue)
for i, month in enumerate(months):
    total = sum((r['base'] + Decimal(r['extra']) / 100 for (n, mo), r in records.items() if mo == month), Decimal(0))
    near(cells[f'{column(4+2*i)}24'][0], total)
result = {'workbook': workbook_path.name, 'machine_month_cells': checked, 'revenue_cells_preserved': checked,
          'machines': len(cohort['members']), 'services': len(data['services']),
          'modeled': sorted(models), 'cost': str(total_cost), 'revenue': str(total_revenue),
          'extra_allocations_exact': True, 'formulas': formula_count,
          'all_reconciliations_match': True, 'xlsx_structure_valid': True}
result_path.write_text(json.dumps(result, ensure_ascii=False, indent=2))
print(json.dumps(result, ensure_ascii=False))
