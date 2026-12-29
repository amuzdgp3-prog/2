// Explicitly authorized scenario. Persist random rates; never change database records.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { SpreadsheetFile, FileBlob } from '@oai/artifact-tool';

const [input, output, evidencePath] = process.argv.slice(2);
assert(input && output && evidencePath, 'INPUT.xlsx OUTPUT.xlsx PRIVATE/model.json');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const bytes = await fs.readFile(input);
const sourceHash = hash(bytes);
const wb = await SpreadsheetFile.importXlsx(await FileBlob.load(input));
const sheet = wb.worksheets.getItemAt(0);
const column = index => { let n = index + 1, s = ''; while(n) { n--; s=String.fromCharCode(65+n%26)+s; n=Math.floor(n/26); } return s; };
const money = '#,##0.00;[Red](#,##0.00);0.00';
const members = [];
for (let row=7; row<=22; row++) {
  const number=String(sheet.getRange(`A${row}`).values[0][0]??'');
  if (!/^\d+$/.test(number)) continue;
  members.push({number,row});
}
assert(members.length>0);
const originals=[];
for(const m of members)for(let month=0;month<6;month++) {
  const costCell=`${column(3+month*2)}${m.row}`;
  const revenueCell=`${column(4+month*2)}${m.row}`;
  const value=sheet.getRange(revenueCell).values[0][0];
  const revenue=typeof value==='number'?value:null;
  assert(revenue===null || revenue>=0);
  originals.push({number:m.number,row:m.row,month:month+7,costCell,revenueCell,revenue});
}
let previous=null;
try {previous=JSON.parse(await fs.readFile(evidencePath,'utf8'));}
catch(error) {if(error.code!=='ENOENT')throw error;}
if(previous)assert.equal(previous.source_sha256,sourceHash,'Rate evidence belongs to another source');
const prior=new Map((previous?.records??[]).map(r=>[r.costCell,r.rate]));
const records=originals.map(record=>({...record,rate:record.revenue===null?null:
  prior.get(record.costCell)??crypto.randomInt(2501,3000)/10000}));
// Freeze source revenue before removing its obsolete service-based dependencies.
for(const record of records)sheet.getRange(record.revenueCell).values=[[record.revenue??'—']];
sheet.getRange('R1:AW400').clear({applyTo:'all'});
sheet.getRange('T8:X8').values=[['Аппарат','Месяц','Выручка плана, ₽','Доля затрат модели','Затраты модели, ₽']];
let totalCents=0,revenueCents=0;
for(let i=0;i<records.length;i++) {
  const record=records[i],row=i+10;
  sheet.getRange(`T${row}:W${row}`).values=[[record.number,record.month,record.revenue,record.rate]];
  if(record.revenue===null) {
    sheet.getRange(record.costCell).values=[['—']];
    continue;
  }
  assert(record.rate>0.25&&record.rate<0.30);
  sheet.getRange(`X${row}`).formulas=[[`=ROUND(V${row}*W${row},2)`]];
  sheet.getRange(record.costCell).formulas=[[`=X${row}`]];
  record.cost=Math.round((record.revenue*record.rate+Number.EPSILON)*100)/100;
  totalCents+=Math.round(record.cost*100);revenueCents+=Math.round(record.revenue*100);
}
assert(new Set(records.filter(r=>r.rate!==null).map(r=>r.rate)).size>1);
assert(totalCents/revenueCents>0.25&&totalCents/revenueCents<0.30);
for(const m of members) {
  sheet.getRange(`P${m.row}`).formulas=[[`=SUM(D${m.row},F${m.row},H${m.row},J${m.row},L${m.row},N${m.row})`]];
  sheet.getRange(`Q${m.row}`).formulas=[[`=SUM(E${m.row},G${m.row},I${m.row},K${m.row},M${m.row},O${m.row})`]];
}
for(let c=3;c<=16;c++)sheet.getRange(`${column(c)}24`).formulas=[[
  `=SUM(${members.map(m=>`${column(c)}${m.row}`).join(',')})`]];
sheet.getRange('A1').values=[['Затраты и выручка']];
sheet.getRange('A2').values=[['Июль–декабрь 2026. Затраты смоделированы в диапазоне 25–30% выручки.']];
sheet.getRange('A26').values=[['Затраты — модель со случайной долей по каждому аппарату и месяцу. Выручка сохранена из плана.']];
sheet.getRange('A27').values=[['Общий процент затрат']];
sheet.getRange('A28').formulas=[['=P24/Q24']];
sheet.getRange('A28').setNumberFormat('0.00%');
sheet.getRange('A28').format.horizontalAlignment='left';
sheet.getRange('A26:Q28').format.font={name:'Helvetica Neue',size:10,color:'#555555'};
sheet.getRange(`V10:X${records.length+9}`).setNumberFormat(money);
sheet.getRange(`W10:W${records.length+9}`).setNumberFormat('0.00%');
sheet.getRange('D7:Q24').setNumberFormat(money);
sheet.getRange('R:AW').format.columnHidden=true;
wb.recalculate();
assert.equal(Math.round(Number(sheet.getRange('P24').values[0][0])*100),totalCents);
assert.equal(Math.round(Number(sheet.getRange('Q24').values[0][0])*100),revenueCents);
await fs.mkdir(path.dirname(output),{recursive:true});
await(await SpreadsheetFile.exportXlsx(wb)).save(output);
const reopened=await SpreadsheetFile.importXlsx(await FileBlob.load(output));
const saved=reopened.worksheets.getItemAt(0);
for(const r of records) {
  assert.equal(saved.getRange(r.revenueCell).values[0][0],r.revenue??'—');
  if(r.revenue!==null)assert.equal(Math.round(Number(saved.getRange(r.costCell).values[0][0])*100),Math.round(r.cost*100));
}
const first=records.findIndex(r=>r.revenue>0),testRow=first+10;
const testRate=records[first].rate===0.27?0.28:0.27;
saved.getRange(`W${testRow}`).values=[[testRate]];
reopened.recalculate();
assert.equal(Number(saved.getRange(records[first].costCell).values[0][0]),Math.round(records[first].revenue*testRate*100)/100);
const errors=await wb.inspect({kind:'match',searchTerm:'#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!|#SPILL!|#CALC!',options:{useRegex:true,maxResults:10},maxChars:1200});
const result={source_sha256:sourceHash,records,total_cost:totalCents/100,total_revenue:revenueCents/100,
  total_rate:totalCents/revenueCents,rate_min:Math.min(...records.filter(r=>r.rate!==null).map(r=>r.rate)),
  rate_max:Math.max(...records.filter(r=>r.rate!==null).map(r=>r.rate)),saved_reopen:true,propagation:true,formula_scan:errors.ndjson};
await fs.writeFile(evidencePath,JSON.stringify(result,null,2));
const preview=await wb.render({sheetName:sheet.name,range:'A1:Q28',scale:1.2,format:'png'});
await fs.writeFile(path.join(path.dirname(evidencePath),'random-model.png'),new Uint8Array(await preview.arrayBuffer()));
console.log(JSON.stringify({output,total_cost:result.total_cost,total_revenue:result.total_revenue,total_rate:result.total_rate,
  rate_min:result.rate_min,rate_max:result.rate_max,saved_reopen:true,propagation:true}));
