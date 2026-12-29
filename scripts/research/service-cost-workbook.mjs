// Run a copy in a private directory with the bundled node_modules symlink.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { Workbook, SpreadsheetFile, FileBlob } from '@oai/artifact-tool';

const [mode, input, cohortPath, outputDir] = process.argv.slice(2);
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const save = async (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2));
const cents = value => {
  assert.match(String(value), /^\d+(?:\.\d{1,2})?$/);
  const [whole, fraction = ''] = String(value).split('.');
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  assert(Number.isSafeInteger(result));
  return result;
};
const date = value => Date.parse(`${value}T00:00:00Z`) / 86400000 + 25569;
const money = '#,##0.00;[Red](#,##0.00);0.00';
const integer = '#,##0;[Red](#,##0);0';
const font = 'Helvetica Neue';

if (mode === 'prepare') {
  assert(input && cohortPath, 'prepare PLAN.xlsx PRIVATE/cohort.json');
  const wb = await SpreadsheetFile.importXlsx(await FileBlob.load(input));
  const sheet = wb.worksheets.getItemAt(0);
  const rows = sheet.getUsedRange().values;
  const header = rows.findIndex(row => row.includes('№ аппарата') && row.includes('Адрес'));
  assert(header >= 0, 'Expected machine/address headings in the supplied plan');
  const numberColumn = rows[header].indexOf('№ аппарата');
  const addressColumn = rows[header].indexOf('Адрес');
  const year = String(rows.slice(0, header).flat().join(' ')).match(/20\d{2}/)?.[0];
  assert(year, 'Missing plan year');
  const monthNames = ['Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
  const monthColumns = monthNames.map((name, i) => ({
    month: `${year}-${String(i + 7).padStart(2, '0')}`,
    column: rows[header].indexOf(name) + 1,
  })).filter(item => item.column > 0);
  let group = '';
  const members = [];
  for (const [offset, row] of rows.slice(header + 1).entries()) {
    const number = String(row[numberColumn] ?? '').trim();
    const address = String(row[addressColumn] ?? '').trim();
    if (/^(Большие хватайки|Прищепки)$/i.test(number)) group = number;
    if (!/^\d[\dA-Za-zА-Яа-я-]*$/.test(number)) continue;
    assert(address && group, `Missing address or group for ${number}`);
    const plan_revenue = Object.fromEntries(monthColumns.map(({month, column}) =>
      [month, row[column] === null || row[column] === undefined || row[column] === '' ? null : Number(row[column])]));
    members.push({ number, address, group, plan_revenue, row_number: header + offset + 2 });
  }
  assert(members.length > 0);
  assert.equal(new Set(members.map(m => m.number)).size, members.length);
  await save(cohortPath, { source: path.basename(input), source_path: path.resolve(input), sha256: sha256(await fs.readFile(input)),
    sheet: sheet.name, members });
  console.log(JSON.stringify({ machines: members.length, groups: [...new Set(members.map(m => m.group))] }));
} else if (mode === 'build') {
  const [adjustmentsPath] = process.argv.slice(6);
  assert(input && cohortPath && outputDir && adjustmentsPath,
    'build PRIVATE/snapshot.json PRIVATE/cohort.json OUTPUT_DIR PRIVATE/adjustments.json');
  const [data, cohort, adjustments] = await Promise.all([input, cohortPath, adjustmentsPath].map(read));
  const { computeCosts } = await import('./service-cost-allocation.mjs');
  const computed = computeCosts(data, cohort, adjustments);
  assert.equal(computed.months.length, 6, 'The reference layout is July–December');
  assert.equal(sha256(await fs.readFile(cohort.source_path)),cohort.sha256);
  const wb = await SpreadsheetFile.importXlsx(await FileBlob.load(cohort.source_path));
  const sheet = wb.worksheets.getItem(cohort.sheet);
  const set = (address, value) => { sheet.getRange(address).values = [[value]]; };
  const fx = (address, formula) => { sheet.getRange(address).formulas = [[formula]]; };
  const column = i => { let n = i + 1, s = ''; while(n) { n--; s=String.fromCharCode(65+n%26)+s; n=Math.floor(n/26); } return s; };
  const last = 9 + computed.records.length;
  const serviceLast = 9 + data.services.length;
  const cr = c => `$${c}$10:$${c}$${last}`;
  const sr = c => `$${c}$10:$${c}$${serviceLast}`;
  sheet.showGridLines = false;
  sheet.getRange(`T8:AW${Math.max(last, serviceLast)}`).format = {
    font: {name: font,size:10,color:'#202020'},verticalAlignment:'center',rowHeight:16,
  };
  const lookup = new Map();
  sheet.getRange('T8:AL8').values = [['Аппарат','Месяц','Модель','Факт выручка, коп.','Факт затраты, коп.',
    'Выручка плана, коп.','Выручка для доли, коп.','База затрат, коп.','Общий расход, коп.',
    'Выручка группы, коп.','Числитель','Целая доля, коп.','Остаток','Группа','Ранг остатка',
    'Распределено, коп.','Итого, ₽','Есть данные','Число визитов']];
  sheet.getRange('AN8:AR8').values = [['ID визита','Аппарат','Дата учёта','Стоимость игрушек, коп.','Выручка, коп.']];
  sheet.getRange(`AN10:AR${serviceLast}`).values = data.services.map(s =>
    [String(s.id),s.machine_number,date(s.service_date),cents(s.toy_cost),cents(s.revenue)]);
  sheet.getRange(`AP10:AP${serviceLast}`).setNumberFormat('dd.mm.yyyy');
  sheet.getRange('AT8:AU8').values = [['Месяц','Расход владельца, коп.']];
  sheet.getRange('AT10:AU15').values = computed.months.map(m =>
    [date(`${m}-01`),cents(adjustments.monthly_extra_costs[m] ?? '0')]);
  sheet.getRange('AT10:AT15').setNumberFormat('mmmm yyyy');
  set('AW8','Группа распределения'); set('AW10',adjustments.eligible_group);
  set('AW11','Начало модели'); set('AW12',date(`${adjustments.model_start}-01`));
  set('AN5',`Источник: 2.apixspb.ru, services.toy_cost, revenue и service_date. Срез ${data.metadata.extracted_at}.`);
  set('AT5',adjustments.source);
  set('T5',`Состав и выручка модели: ${cohort.source}, лист ${cohort.sheet}.`);
  computed.records.forEach((record, i) => {
    const r = i + 10;
    lookup.set(`${record.number}/${record.month}`,r);
    const member = cohort.members.find(m => m.number === record.number);
    set(`T${r}`,record.number); set(`U${r}`,date(`${record.month}-01`));
    set(`V${r}`,record.modeled?1:0); set(`AG${r}`,record.group);
    set(`Y${r}`,member.plan_revenue[record.month] === null || member.plan_revenue[record.month] === undefined?null:cents(member.plan_revenue[record.month]));
    const until = new Date(`${record.month}-01T00:00:00Z`); until.setUTCMonth(until.getUTCMonth()+1);
    const end = Math.min(date(data.metadata.report_to)+1,date(until.toISOString().slice(0,10)));
    const start = Math.max(date(data.metadata.report_from),date(`${record.month}-01`));
    const criteria = `${sr('AO')},T${r},${sr('AP')},">="&${start},${sr('AP')},"<"&${end}`;
    fx(`W${r}`,`=SUMIFS(${sr('AR')},${criteria})`);
    fx(`X${r}`,`=SUMIFS(${sr('AQ')},${criteria})`);
    fx(`AL${r}`,`=COUNTIFS(${criteria})`);
    fx(`AK${r}`,`=IF(V${r}=1,IF(AND(Y${r}<>"",U${r}>=$AW$12),1,0),IF(AL${r}>0,1,0))`);
    fx(`Z${r}`,`=IF(V${r}=1,IF(AK${r}=1,Y${r},0),W${r})`);
    const group = `${cr('AG')},$AW$10,${cr('U')},U${r},${cr('V')},0`;
    fx(`AA${r}`,`=IF(V${r}=1,IF(AK${r}=0,0,ROUND(Z${r}*SUMIFS(${cr('X')},${group})/SUMIFS(${cr('W')},${group}),0)),X${r})`);
    fx(`AB${r}`,`=IF(AG${r}=$AW$10,SUMIFS($AU$10:$AU$15,$AT$10:$AT$15,U${r}),0)`);
    fx(`AC${r}`,`=SUMIFS(${cr('Z')},${cr('AG')},$AW$10,${cr('U')},U${r})`);
    fx(`AD${r}`,`=AB${r}*Z${r}`);
    fx(`AE${r}`,`=IF(AC${r}=0,0,INT(AD${r}/AC${r}))`);
    fx(`AF${r}`,`=IF(AC${r}=0,0,MOD(AD${r},AC${r}))`);
    const same = `${cr('U')},U${r},${cr('AG')},AG${r}`;
    fx(`AH${r}`,`=COUNTIFS(${same},${cr('AF')},">"&AF${r})+COUNTIFS(${same},${cr('AF')},AF${r},${cr('T')},"<"&T${r})+1`);
    fx(`AI${r}`,`=AE${r}+IF(AND(AB${r}>0,Z${r}>0,AH${r}<=AB${r}-SUMIFS(${cr('AE')},${same})),1,0)`);
    fx(`AJ${r}`,`=(AA${r}+AI${r})/100`);
  });
  sheet.getRange(`U10:U${last}`).setNumberFormat('mmmm yyyy');
  sheet.getRange(`AJ10:AJ${last}`).setNumberFormat(money);
  set('A1','Затраты и выручка');
  const observed = new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'short',timeStyle:'short'}).format(new Date(data.metadata.extracted_at));
  set('A2',`Июль–декабрь 2026. Выручка из целевого плана. Затраты по данным на ${observed} МСК.`);
  const memberRows=cohort.members.map(m=>({number:m.number,row:m.row_number}));
  for(const member of cohort.members) {
    const r=member.row_number;
    assert.equal(String(sheet.getRange(`A${r}`).values[0][0]),member.number);
    for(let i=0;i<computed.months.length;i++) {
      const sourceRow=lookup.get(`${member.number}/${computed.months[i]}`);
      const costCol=column(3+2*i),revenueCol=column(4+2*i);
      fx(`${costCol}${r}`,`=IF(AK${sourceRow}=0,"—",AJ${sourceRow})`);
      fx(`${revenueCol}${r}`,`=IF(Y${sourceRow}="","—",Y${sourceRow}/100)`);
      set(`${costCol}5`,'Затраты, ₽');set(`${revenueCol}5`,'Выручка, ₽');
    }
    fx(`P${r}`,`=SUM(D${r},F${r},H${r},J${r},L${r},N${r})`);
    fx(`Q${r}`,`=SUM(E${r},G${r},I${r},K${r},M${r},O${r})`);
    if(adjustments.modeled_machines.includes(member.number)) {
      set(`B${r}`,`${member.address} (модель)`);
      sheet.getRange(`A${r}:Q${r}`).format.fill='#FEF9C3';
    }
  }
  const totalRow=24;
  assert.equal(sheet.getRange('A24').values[0][0],'Общий итог');
  set('P5','Затраты, ₽');set('Q5','Выручка, ₽');
  for(let i=3;i<=16;i++)fx(`${column(i)}24`,`=SUM(${memberRows.map(m=>`${column(i)}${m.row}`).join(',')})`);
  sheet.getRange('D7:Q24').setNumberFormat(money);
  sheet.getRange('D7:Q24').format.horizontalAlignment='right';
  for(let i=3;i<=16;i++)sheet.getRange(`${column(i)}4:${column(i)}24`).format.columnWidth=18;
  set('A26',`Модель №${adjustments.modeled_machines.join(', ')}: выручка из плана и доля затрат остальных аппаратов группы.`);
  set('A27','Декабрь по состоянию на дату среза. «—» означает отсутствие данных за месяц.');
  set('A28','Затраты на призы. Зарплата, аренда и бензин не включены.');
  for(const row of [26,27,28])sheet.mergeCells(`A${row}:Q${row}`);
  sheet.getRange('A26:Q28').format.font={name:font,size:10,color:'#555555'};
  sheet.getRange('R:AW').format.columnHidden=true;
  wb.recalculate();
  for(const record of computed.records) {
    const i=lookup.get(`${record.number}/${record.month}`);
    assert.equal(Math.round(Number(sheet.getRange(`AJ${i}`).values[0][0])*100),record.total,`${record.number}/${record.month}`);
    assert.equal(Number(sheet.getRange(`AI${i}`).values[0][0]),record.extra);
  }
  assert.equal(Math.round(Number(sheet.getRange(`P${totalRow}`).values[0][0])*100),computed.total);
  const expectedRevenue=cohort.members.reduce((sum,m)=>sum+Object.values(m.plan_revenue).reduce((a,v)=>a+(v===null?0:cents(v)),0),0);
  assert.equal(Math.round(Number(sheet.getRange('Q24').values[0][0])*100),expectedRevenue);
  const errors=await wb.inspect({kind:'match',searchTerm:'#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!|#SPILL!|#CALC!',options:{useRegex:true,maxResults:20},maxChars:1500});
  await fs.mkdir(outputDir,{recursive:true});
  const output=path.join(outputDir,'План_аппаратов.xlsx');
  await(await SpreadsheetFile.exportXlsx(wb)).save(output);
  const reopened=await SpreadsheetFile.importXlsx(await FileBlob.load(output));
  const saved=reopened.worksheets.getItem(cohort.sheet);
  assert.equal(Math.round(Number(saved.getRange(`P${totalRow}`).values[0][0])*100),computed.total);
  assert(saved.getRange(`P${totalRow}`).formulas[0][0]);
  saved.getRange('AU11').values=[[Number(saved.getRange('AU11').values[0][0])+100]];
  reopened.recalculate();
  assert.equal(Math.round(Number(saved.getRange(`P${totalRow}`).values[0][0])*100),computed.total+100);
  const preview=await wb.render({sheetName:sheet.name,range:'A1:Q28',scale:1.5,format:'png'});
  await fs.writeFile(path.join(path.dirname(input),'summary.png'),new Uint8Array(await preview.arrayBuffer()));
  const validation={snapshot_sha256:sha256(await fs.readFile(input)),cohort_sha256:sha256(await fs.readFile(cohortPath)),
    adjustments_sha256:sha256(await fs.readFile(adjustmentsPath)),services:data.services.length,
    machines:cohort.members.length,base:computed.base/100,extra:computed.extra/100,total:computed.total/100,
    modeled:adjustments.modeled_machines,saved_reopen:true,propagation:true,formula_scan:errors.ndjson,
    member_rows:memberRows,total_cell:`P${totalRow}`,records:computed.records};
  await save(path.join(path.dirname(input),'validation.json'),validation);
  console.log(JSON.stringify({output,total:computed.total/100,base:computed.base/100,extra:computed.extra/100,saved_reopen:true,propagation:true}));
} else {
  throw new Error('Use prepare or build');
}
