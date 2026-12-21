// Auditable workbook from frozen, privately stored research inputs. No network or DB writes.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const [inputDir, outputDir] = process.argv.slice(2);
assert(inputDir && outputDir, 'Usage: node vendista-pulse-workbook.mjs PRIVATE_INPUT_DIR OUTPUT_DIR');
const modules = process.env.SITE2_WORKBOOK_NODE_MODULES;
assert(modules, 'Set SITE2_WORKBOOK_NODE_MODULES to the bundled runtime node_modules');
const require = createRequire(path.join(modules, '_vendista_entry.cjs'));
const { Workbook, SpreadsheetFile } = await import(pathToFileURL(require.resolve('@oai/artifact-tool')).href);
const read = async name => JSON.parse(await fs.readFile(path.join(inputDir, name), 'utf8'));
const [result, data, evidence, reconciliation, cashInput, cashResult] = await Promise.all([
  'result.json', 'dataset.json', 'pulse-evidence.json', 'provider-reconciliation.json',
  'cash-20261215-input.json', 'cash-20261215-result.json',
].map(read));
assert.equal(reconciliation.missing_in_database, 0);
assert.equal(reconciliation.extra_in_database, 0);
assert.equal(reconciliation.changed_time_or_amount, 0);
const num = x => x === null || x === undefined ? null : Number(x);
const excelDate = value => (typeof value === 'number' ? value : Date.parse(value)) / 86400000 + 25569;
const date = x => excelDate(Date.parse(x) + 3 * 3600000); // Excel local wall-clock dates, MSK.
const monthDate = m => excelDate(`${m}-01T00:00:00Z`);
const kopeks = '#,##0.00;(#,##0.00);"—"';
const whole = '#,##0;(#,##0);"—"';
const count = '#,##0.0;(#,##0.0);"—"';
const names = { '2026-09': 'Сентябрь', '2026-10': 'Октябрь', '2026-11': 'Ноябрь', '2026-12': 'Декабрь' };
const wb = Workbook.create({ defaultFont: 'Helvetica Neue' });
wb.calculationSettings = { ...wb.calculationSettings, mode: 'autoNoTable' };
const sheets = {};
for (const name of ['Сводка', ...Object.values(names), 'Инкассация 15.12', 'Расчёт', 'Данные', 'Тарифы', 'Данные кассы', 'Проверка']) {
  sheets[name] = wb.worksheets.add(name);
}
const source = sheets['Данные'], build = sheets['Расчёт'], rates = sheets['Тарифы'];
const first = 9, last = first + result.details.length - 1;
const original = new Map(data.services.map(s => [s.id, s]));
const performer = new Map(cashInput.services.map(s => [s.id, s.performer_id]));
const master = [...cashResult.rows].sort((a,b) => a.name.trim().localeCompare(b.name.trim(),'ru'));
const col = n => { let s=''; for (n++;n;n=Math.floor((n-1)/26)) s=String.fromCharCode(65+(n-1)%26)+s; return s; };
function prepare(s, title, end='J', rows=40) {
  const range = s.getRange(`A1:${end}${rows}`);
  range.format.font = { name:'Helvetica Neue',size:10,color:'#20252B' };
  range.format.verticalAlignment = 'center';
  range.format.rowHeight = 14;
  s.showGridLines = false;
  s.getRange(`B2:${end}2`).format.borders = { bottom:{style:'thin',color:'#CBD2D9'} };
  s.getRange('B2').values = [[title]];
  s.getRange('B2').format.font.size = 14;
  s.getRange(`B2:${end}2`).format.rowHeight = 24;
  s.getRange('B3').values = [[s.name]];
  s.getRange('B3').format.font.color = '#69717B';
  s.getRange('A2').values = [['x']];
  s.getRange('A2').format.font.color = '#CBD2D9';
  s.getRange(`B1:${end}${rows}`).format.columnWidth = 16;
  s.getRange('A:A').format.columnWidth = 2.83203125;
  s.getRange('1:1').format.rowHeight = 15;
}
function header(s, address, values) {
  s.getRange(address).values = [values];
  s.getRange(address).format = { fill:'#F2F2F2',font:{name:'Helvetica Neue',size:10,bold:true,color:'#20252B'},
    horizontalAlignment:'center',verticalAlignment:'center',wrapText:true,rowHeight:30 };
}
function total(s, row, end='J') {
  s.getRange(`B${row}:${end}${row}`).format.font.bold = true;
  s.getRange(`B${row}:${end}${row}`).format.borders = { top:{style:'thin',color:'#A9B2BC'} };
  s.getRange(`B${row}:${end}${row}`).format.rowHeight = 14;
}
function formula(s, cell, text, linked=false) {
  s.getRange(cell).formulas = [[text]];
  s.getRange(cell).format.font.color = linked ? '#008000' : '#20252B';
}
const flags = text => text.includes('cashless_games_exceed_total_games') ? 'Безналичных импульсов больше игр по счётчику' : text.join('; ');

prepare(source,'Исходные интервалы и платежи','Y',last);
source.getRange('B5').values = [['Снимок системы: 21.12.2026 15:00 МСК. Безнал сверен с iVend по ID, времени и сумме.']];
source.getRange('B6').values = [['Суммы Q:R — платежи внутри полного интервала, разделённые по доставленным настройкам Vendista.']];
header(source,'B8:Y8',['ID визита','Аппарат','Адрес','Месяц визита','Начало, МСК','Конец, МСК','Счётчик','Предыдущий','Делитель','Тестовые','Игры системы','Цена, ₽','Выручка, ₽','Безнал системы, ₽','Нал системы, ₽','Безнал 10 ₽','Безнал 20 ₽','Платежи у смены','Операций','Замечание','Доп. импульсы мин.','Доп. импульсы макс.','Дата визита','Исполнитель']);
for (let i=0;i<result.details.length;i++) {
  const d=result.details[i], s=original.get(d.service_id), row=first+i, price=num(d.price);
  source.getRange(`B${row}:Y${row}`).values = [[String(d.service_id),String(d.machine),d.address,monthDate(d.month),date(d.start),date(d.end),
    num(s.game_counter),num(s.previous_counter),num(d.divisor),num(s.test_games),num(d.games),price,num(d.revenue_system),
    num(d.cashless_system_saved),num(d.cash_system_saved),num(d.amount10),num(d.amount20),num(d.uncertain_amount),
    d.payment_count,flags(d.flags),price ? (num(d.overstatement_low)-num(d.overstatement))/price : 0,
    price ? (num(d.overstatement_high)-num(d.overstatement))/price : 0,excelDate(`${d.service_date.slice(0,10)}T00:00:00Z`),performer.get(d.service_id)??null]];
}
source.getRange(`H9:T${last}`).format.font.color='#0000FF';
source.getRange(`H9:T${last}`).format.horizontalAlignment='right';
source.getRange(`M9:S${last}`).setNumberFormat(kopeks);
source.getRange(`E9:E${last}`).setNumberFormat('mm.yyyy');
source.getRange(`F9:G${last}`).setNumberFormat('dd.mm.yyyy hh:mm');
source.getRange(`X9:X${last}`).setNumberFormat('dd.mm.yyyy');
source.getRange('D:D').format.columnWidth=44;
source.getRange('F:G').format.columnWidth=22;
source.getRange('U:U').format.columnWidth=62;
source.freezePanes.freezeRows(8); source.freezePanes.freezeColumns(3);
const rawTable=source.tables.add(`B8:Y${last}`,true,'ServiceInputs');rawTable.showFilterButton=true;

prepare(rates,'История цены импульса Vendista','G',160);
rates.getRange('B5:C6').values=[['Цена импульса 10 ₽',10],['Цена импульса 20 ₽',20]];
rates.getRange('C5:C6').format.font.color='#0000FF';rates.getRange('C5:C6').setNumberFormat('0.00');
rates.getRange('B7').values=[['Время — отправка команды, не подтверждённое время доставки. Недоставленные команды исключены из расчёта.']];
header(rates,'B9:G9',['Терминал','Отправлена, МСК','Вес, коп.','Доставка','Цена, ₽','Источник']);
let rateRow=10;
const hyperlinks=[];
for (const h of evidence.terminals) {
  for (const [historyRow,sent,kopeksValue,delivered] of h.denominations) {
    const [day,month,year,hour,minute]=sent.match(/\d+/g).map(Number);
    rates.getRange(`B${rateRow}:E${rateRow}`).values=[[String(h.terminal),excelDate(Date.UTC(year,month-1,day,hour,minute)),kopeksValue,delivered?'Доставлено':'Не доставлено']];
    formula(rates,`F${rateRow}`,`=D${rateRow}/100`);
    rates.getRange(`G${rateRow}`).values=[[`История, строка ${historyRow}`]];
    hyperlinks.push({sheet:'Тарифы',cell:`G${rateRow}`,url:`https://p.vendista.ru/Terminals/Command/${h.terminal}?OrderByColumn=1&OrderDesc=True`});
    rateRow++;
  }
}
rates.getRange(`C10:C${rateRow-1}`).setNumberFormat('dd.mm.yyyy hh:mm');
rates.getRange(`F10:F${rateRow-1}`).setNumberFormat('0.00');
rates.getRange('B:B').format.columnWidth=26;rates.getRange('C:C').format.columnWidth=24;rates.getRange('E:E').format.columnWidth=20;rates.getRange('G:G').format.columnWidth=25;
rates.freezePanes.freezeRows(9);

prepare(build,'Расчёт по каждому обслуживанию','Y',last);
build.getRange('B5').values=[['Пересчёт предполагает, что оплаченные импульсы соответствуют платным играм в том же интервале.']];
build.getRange('B6').values=[['Цена наличных — историческая цена обслуживания. Отрицательный остаток игр оставлен видимым.']];
header(build,'B8:Y8',['ID визита','Аппарат','Месяц','Конец, МСК','Цена наличных, ₽','Игры по счётчику','Безнал 10 ₽','Безнал 20 ₽','Импульсы по 10','Импульсы по 20','Все безнал. имп.','Безнал, ₽','Осталось налич. игр','Наличка, ₽','Пересчёт, ₽','Система, ₽','Завышение, ₽','Спорный интервал','Платежи у смены','Замечание','Завышение мин.','Завышение макс.','Дата визита','Исполнитель']);
for(let row=first;row<=last;row++) {
  const links={B:`'Данные'!B${row}`,C:`'Данные'!C${row}`,D:`'Данные'!E${row}`,E:`'Данные'!G${row}`,F:`'Данные'!M${row}`,H:`'Данные'!Q${row}`,I:`'Данные'!R${row}`,Q:`'Данные'!N${row}`,T:`'Данные'!S${row}`,U:`'Данные'!U${row}`,X:`'Данные'!X${row}`,Y:`'Данные'!Y${row}`};
  for(const [c,ref] of Object.entries(links))formula(build,`${c}${row}`,`=${ref}`,true);
  const formulas={G:`ROUND(('Данные'!H${row}-'Данные'!I${row})/'Данные'!J${row}-'Данные'!K${row},4)`,J:`H${row}/'Тарифы'!$C$5`,K:`I${row}/'Тарифы'!$C$6`,L:`SUM(J${row}:K${row})`,M:`SUM(H${row}:I${row})`,N:`G${row}-L${row}`,O:`N${row}*F${row}`,P:`M${row}+O${row}`,R:`Q${row}-P${row}`,S:`IF(N${row}<0,1,0)`,V:`R${row}+F${row}*'Данные'!V${row}`,W:`R${row}+F${row}*'Данные'!W${row}`};
  for(const [c,f] of Object.entries(formulas))formula(build,`${c}${row}`,`=${f}`);
}
build.getRange(`D9:D${last}`).setNumberFormat('mm.yyyy');build.getRange(`E9:E${last}`).setNumberFormat('dd.mm.yyyy hh:mm');build.getRange(`X9:X${last}`).setNumberFormat('dd.mm.yyyy');
build.getRange(`F9:W${last}`).setNumberFormat(kopeks);build.getRange(`S9:S${last}`).setNumberFormat(whole);
build.getRange(`F9:Y${last}`).format.horizontalAlignment='right';
build.getRange(`N9:N${last}`).conditionalFormats.add('cellIs',{operator:'lessThan',formula:0,format:{fill:'#FCE8E6',font:{color:'#9C2420',bold:true}}});
build.getRange('E:E').format.columnWidth=23;build.getRange('U:U').format.columnWidth=62;
build.freezePanes.freezeRows(8);build.freezePanes.freezeColumns(3);
const buildTable=build.tables.add(`B8:Y${last}`,true,'ServiceCalculations');buildTable.showFilterButton=true;

for (const [month,name] of Object.entries(names)) {
  const s=sheets[name], rows=result.rows.filter(r=>r.month===month);
  prepare(s,`${name} 2026: система и пересчёт`,'J',31);
  s.getRange('B5').values=[['Период']];s.getRange('C5').values=[[monthDate(month)]];s.getRange('C5').setNumberFormat('mm.yyyy');
  s.getRange('B6').values=[['Полные интервалы обслуживаний этого месяца. Завышение = система − пересчёт; минус означает занижение.']];
  header(s,'B8:J8',['Аппарат','Адрес','Терминал в интервалах','Импульсы по 10 ₽','Импульсы по 20 ₽','Система, ₽','По тарифам, ₽','Завышение, ₽','Спорных интервалов']);
  s.getRange('B:B').format.columnWidth=10;s.getRange('C:C').format.columnWidth=44;s.getRange('D:D').format.columnWidth=23;
  for(let i=0;i<rows.length;i++){
    const r=rows[i], n=9+i;s.getRange(`B${n}:D${n}`).values=[[String(r.machine),r.addresses.join(' / '),r.terminals.join(', ')]];
    for (const [target,field] of Object.entries({E:'J',F:'K',G:'Q',H:'P',I:'R',J:'S'})) {
      formula(s,`${target}${n}`,`=SUMIFS('Расчёт'!$${field}$9:$${field}$${last},'Расчёт'!$C$9:$C$${last},$B${n},'Расчёт'!$D$9:$D$${last},$C$5)`);
    }
  }
  const end=9+rows.length; s.getRange(`B${end}`).values=[['Итого']];
  for(const c of ['E','F','G','H','I','J'])formula(s,`${c}${end}`,`=SUM(${c}9:${c}${end-1})`);
  s.getRange(`E9:F${end}`).setNumberFormat(whole);s.getRange(`G9:I${end}`).setNumberFormat(whole);s.getRange(`J9:J${end}`).setNumberFormat(whole);
  s.getRange(`E9:J${end}`).format.horizontalAlignment='right';total(s,end);
  s.getRange('B29').values=[['Спорные интервалы включены как расчётный сценарий. Их нельзя считать подтверждённой фактической выручкой.']];
  s.getRange(`J9:J${end-1}`).conditionalFormats.add('cellIs',{operator:'greaterThan',formula:0,format:{fill:'#FFF1D6',font:{bold:true,color:'#8B5700'}}});
  s.freezePanes.freezeRows(8);s.freezePanes.freezeColumns(3);
}

const summary=sheets['Сводка'];prepare(summary,'Выручка: система и тарифы Vendista','J',29);
summary.getRange('B5').values=[[`${result.checks.machines} аппаратов с текущей ценой 20 ₽. Сентябрь–декабрь 2026, по месяцу обслуживания.`]];
summary.getRange('B6').values=[['Срез 21.12.2026 15:00 МСК. Незакрытый хвост после последнего визита не включён.']];
header(summary,'B8:J8',['Месяц','Система, ₽','По тарифам, ₽','Завышение, ₽','Импульсы по 10 ₽','Импульсы по 20 ₽','Спорных интервалов','Завышение мин.','Завышение макс.']);
for(let i=0;i<result.totals.length;i++){
  const t=result.totals[i],row=9+i,name=names[t.month];summary.getRange(`B${row}`).values=[[monthDate(t.month)]];
  for(const [c,ref] of Object.entries({C:'G27',D:'H27',E:'I27',F:'E27',G:'F27',H:'J27'}))formula(summary,`${c}${row}`,`='${name}'!${ref}`);
  for(const [c,field] of Object.entries({I:'V',J:'W'}))formula(summary,`${c}${row}`,`=SUMIFS('Расчёт'!$${field}$9:$${field}$${last},'Расчёт'!$D$9:$D$${last},$B${row})`);
}
summary.getRange('B9:B12').setNumberFormat('mm.yyyy');summary.getRange('C9:J13').setNumberFormat(whole);summary.getRange('C9:J13').format.horizontalAlignment='right';
summary.getRange('B13').values=[['Итого']];for(const c of ['C','D','E','F','G','H','I','J'])formula(summary,`${c}13`,`=SUM(${c}9:${c}12)`);total(summary,13);
summary.getRange('B16').values=[['Как читать результат']];summary.getRange('B16').format.font.bold=true;
summary.getRange('B17').values=[['Пересчёт = (игры счётчика − безналичные импульсы) × историческая цена наличных + фактический безнал.']];
summary.getRange('B18').values=[['Импульсы — расчёт по оплаченным кредитам. Фактически сыгранные игры и неиспользованный кредит не наблюдались.']];
summary.getRange('B19').values=[[`В ${result.checks.flags.cashless_games_exceed_total_games??0} интервалах безналичных импульсов больше общего числа игр: требуется проверка счётчиков, делителей и границ.`]];
summary.getRange('B20').values=[['Для сентября и октября показан диапазон из-за неизвестного времени доставки изменявших тариф команд.']];
summary.getRange('B21').values=[[`${reconciliation.provider_rows.toLocaleString('ru-RU')} платежей сверены с iVend: ID, время и сумма совпали. Тарифная поправка не является доказанной недостачей.`]];
summary.getRange('B22').values=[['Инкассация на 15.12 по всей сети вынесена на отдельный лист. Другие аппараты сохранены по расчёту системы.']];
summary.getRange('B:B').format.columnWidth=14;summary.getRange('D:D').format.columnWidth=20;

const cashSource=sheets['Данные кассы'];prepare(cashSource,'Исходные движения наличных 1–15 декабря','J',650);
cashSource.getRange('B5').values=[['Данные системы на 21.12.2026. Только расходы источника TECHNICIAN вычитаются из налички техника.']];
header(cashSource,'B8:C8',['Исполнитель ID','Имя']);master.forEach((s,i)=>cashSource.getRange(`B${9+i}:C${9+i}`).values=[[s.staff_id,s.name.trim()]]);
header(cashSource,'B18:J18',['Тип','Исполнитель ID','Имя','Дата','Аппарат','Категория','Сумма, ₽','Источник','ID записи']);
const staff=new Map(cashInput.staff.map(s=>[s.id,s.name.trim()]));let cr=19;
for(const s of cashInput.services){cashSource.getRange(`B${cr}:J${cr}`).values=[['Выручка',s.performer_id,staff.get(s.performer_id)??'Без исполнителя',excelDate(s.service_date.slice(0,10)+'T00:00:00Z'),String(s.machine_number),'CASH',num(s.cash_amount),'SERVICE',String(s.id)]];cr++;}
for(const e of cashInput.expenses){cashSource.getRange(`B${cr}:J${cr}`).values=[['Расход',e.staff_id,staff.get(e.staff_id)??'',excelDate(e.expense_date.slice(0,10)+'T00:00:00Z'),' ',e.category,num(e.amount),e.source,String(e.id)]];cr++;}
const cashLast=cr-1;header(cashSource,`B${cr+2}:H${cr+2}`,['ID инкассации','Исполнитель ID','Начало','Конец','Получено','Ожидалось, ₽','Фактически, ₽']);
const collectionFirst=cr+3;
for(const c of cashInput.collections??[]){const n=cr+3;cashSource.getRange(`B${n}:H${n}`).values=[[String(c.id),c.technician_id,excelDate(c.period_from.slice(0,10)+'T00:00:00Z'),excelDate(c.period_to.slice(0,10)+'T00:00:00Z'),excelDate(c.received_on.slice(0,10)+'T00:00:00Z'),num(c.expected),num(c.actual)]];cr++;}
const collectionLast=Math.max(collectionFirst,cr+2);
cashSource.getRange(`E19:E${cashLast}`).setNumberFormat('dd.mm.yyyy');cashSource.getRange(`H19:H${cashLast}`).setNumberFormat(kopeks);
cashSource.getRange(`D${collectionFirst}:F${collectionLast}`).setNumberFormat('dd.mm.yyyy');cashSource.getRange(`G${collectionFirst}:H${collectionLast}`).setNumberFormat(kopeks);
cashSource.getRange('D:D').format.columnWidth=20;cashSource.freezePanes.freezeRows(18);

const cash=sheets['Инкассация 15.12'];prepare(cash,'Наличка к инкассации на 15.12.2026','K',30);
cash.getRange('B5:C6').values=[['Дата окончания',excelDate('2026-12-15T00:00:00Z')],['Начало учёта',excelDate('2026-12-01T00:00:00Z')]];cash.getRange('C5:C6').setNumberFormat('dd.mm.yyyy');
header(cash,'B8:K8',['Исполнитель','Нал системы, ₽','Поправка, ₽','Нал по тарифам, ₽','Расходы, ₽','К сдаче всего, ₽','Закрыто ожидание, ₽','К новой сдаче, ₽','Уже получено, ₽','Старая разница, ₽']);
for(let i=0;i<master.length;i++){
  const row=9+i,sourceRow=9+i,id=`'Данные кассы'!$B$${sourceRow}`;
  formula(cash,`B${row}`,`='Данные кассы'!C${sourceRow}`);
  const movements=`'Данные кассы'!$H$19:$H$${cashLast},'Данные кассы'!$C$19:$C$${cashLast},${id},'Данные кассы'!$E$19:$E$${cashLast},">="&$C$6,'Данные кассы'!$E$19:$E$${cashLast},"<="&$C$5`;
  formula(cash,`C${row}`,`=SUMIFS(${movements},'Данные кассы'!$B$19:$B$${cashLast},"Выручка")`);
  formula(cash,`D${row}`,`=SUMIFS('Расчёт'!$R$9:$R$${last},'Расчёт'!$Y$9:$Y$${last},${id},'Расчёт'!$X$9:$X$${last},">="&$C$6,'Расчёт'!$X$9:$X$${last},"<="&$C$5)`);
  formula(cash,`E${row}`,`=C${row}-D${row}`);
  formula(cash,`F${row}`,`=SUMIFS(${movements},'Данные кассы'!$B$19:$B$${cashLast},"Расход",'Данные кассы'!$I$19:$I$${cashLast},"TECHNICIAN")`);
  formula(cash,`G${row}`,`=E${row}-F${row}`);
  for(const [target,field] of Object.entries({H:'G',J:'H'}))formula(cash,`${target}${row}`,`=SUMIFS('Данные кассы'!$${field}$${collectionFirst}:$${field}$${collectionLast},'Данные кассы'!$C$${collectionFirst}:$C$${collectionLast},${id},'Данные кассы'!$F$${collectionFirst}:$F$${collectionLast},"<="&$C$5)`);
  formula(cash,`I${row}`,`=G${row}-H${row}`);formula(cash,`K${row}`,`=H${row}-J${row}`);
}
const cashTotal=9+master.length;cash.getRange(`B${cashTotal}`).values=[['Итого']];for(let c=2;c<=10;c++)formula(cash,`${col(c)}${cashTotal}`,`=SUM(${col(c)}9:${col(c)}${cashTotal-1})`);total(cash,cashTotal,'K');
cash.getRange(`C9:K${cashTotal}`).setNumberFormat(whole);cash.getRange(`C9:K${cashTotal}`).format.horizontalAlignment='right';cash.getRange('B:B').format.columnWidth=16;
cash.getRange('B19').values=[[`Поправка рассчитана по ${result.checks.machines} проверенным аппаратам. Остальная сеть оставлена по расчёту системы.`]];
cash.getRange('B20').values=[['Закрытая инкассация вычитается по ожиданию, как в системе. Старая разница с фактически полученными деньгами не переносится в долг.']];
cash.getRange('B21').values=[['Пересчёт включает интервалы с несогласованными счётчиками. До их проверки сумма к сдаче остаётся расчётной оценкой.']];

const check=sheets['Проверка'];prepare(check,'Независимые контрольные суммы','E',30);
header(check,'B8:E8',['Проверка','Независимо, ₽','Книга, ₽','Разница, ₽']);let ck=9;
for(let i=0;i<result.totals.length;i++)for(const [field,c,label] of [['revenue_system','C','система'],['revenue_reconstructed','D','пересчёт'],['overstatement','E','поправка']]){
  check.getRange(`B${ck}:C${ck}`).values=[[`${names[result.totals[i].month]}: ${label}`,num(result.totals[i][field])]];
  formula(check,`D${ck}`,`='Сводка'!${c}${9+i}`);formula(check,`E${ck}`,`=D${ck}-C${ck}`);ck++;
}
for(const [field,c,label] of [['net_adjusted','G','К сдаче за 1–15'],['remaining_ui_adjusted','I','К новой инкассации']]){
  check.getRange(`B${ck}:C${ck}`).values=[[label,num(cashResult.totals[field])]];formula(check,`D${ck}`,`='Инкассация 15.12'!${c}${cashTotal}`);formula(check,`E${ck}`,`=D${ck}-C${ck}`);ck++;
}
check.getRange('B:B').format.columnWidth=30;check.getRange(`C9:E${ck}`).setNumberFormat('0.00');
check.getRange(`E9:E${ck-1}`).conditionalFormats.addCustom('=ABS(E9)>0.005',{fill:'#FCE8E6',font:{color:'#9C2420',bold:true}});
check.getRange('B25').values=[[`iVend: все страницы прочитаны, ${reconciliation.provider_rows.toLocaleString('ru-RU')} операций, расхождений ID/времени/суммы нет.`]];

wb.recalculate();
for(let i=0;i<result.totals.length;i++)for(const [c,field] of [['C','revenue_system'],['D','revenue_reconstructed'],['E','overstatement']]){
  const actual=summary.getRange(`${c}${9+i}`).values[0][0];assert(Math.abs(Number(actual)-Number(result.totals[i][field]))<.005,`${c}${9+i}: ${actual} != ${result.totals[i][field]}`);
}
assert(Math.abs(Number(cash.getRange(`I${cashTotal}`).values[0][0])-Number(cashResult.totals.remaining_ui_adjusted))<.005,'Cash collection mismatch');
// Recalculate a representative source change through the build and output, then restore.
const testIndex=result.details.findIndex(d=>d.month==='2026-12'&&Number(d.cash_games)>0),testRow=9+testIndex;
const before=Number(summary.getRange('D12').values[0][0]),oldPrice=source.getRange(`M${testRow}`).values[0][0];
source.getRange(`M${testRow}`).values=[[Number(oldPrice)+1]];wb.recalculate();
const after=Number(summary.getRange('D12').values[0][0]);assert(Math.abs(after-before-Number(result.details[testIndex].cash_games))<.005,'Input propagation failed');
source.getRange(`M${testRow}`).values=[[oldPrice]];wb.recalculate();
const errors=await wb.inspect({kind:'match',searchTerm:'#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!|#SPILL!|#CALC!',options:{useRegex:true,maxResults:20},maxChars:2500});
await fs.mkdir(outputDir,{recursive:true});
await fs.writeFile(path.join(outputDir,'formula-scan.ndjson'),errors.ndjson??'');
const file=await SpreadsheetFile.exportXlsx(wb);await file.save(path.join(outputDir,'vendista-revenue-sep-dec-2026.xlsx'));
await fs.writeFile(path.join(outputDir,'hyperlinks.json'),JSON.stringify(hyperlinks));
for(const s of Object.values(sheets)){
  const range=s.name==='Сводка'?'B2:J22':Object.values(names).includes(s.name)?'B2:J29':s.name==='Инкассация 15.12'?'B2:K21':s.name==='Расчёт'?'B2:S16':s.name==='Данные'?'B2:R16':s.name==='Тарифы'?'B2:G18':s.name==='Данные кассы'?'B2:J25':'B2:E25';
  const image=await wb.render({sheetName:s.name,range,scale:1.5,format:'png'});
  await fs.writeFile(path.join(outputDir,`preview-${s.name.replaceAll('/','-')}.png`),new Uint8Array(await image.arrayBuffer()));
}
console.log(JSON.stringify({workbook:path.join(outputDir,'vendista-revenue-sep-dec-2026.xlsx'),sheets:Object.keys(sheets),sourceChangePropagation:true,controlTotals:true}));
