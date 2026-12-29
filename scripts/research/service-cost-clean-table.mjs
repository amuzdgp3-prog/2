// Restore agreed modeled costs as ordinary numbers; keep every dependency inside the table.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { SpreadsheetFile, FileBlob } from '@oai/artifact-tool';
process.on('uncaughtException',error=>{console.error(`${error.name}: ${error.message}`);process.exitCode=1;});

const [input,output,modelPath,evidencePath]=process.argv.slice(2);
assert(input&&output&&modelPath&&evidencePath,'INPUT.xlsx OUTPUT.xlsx PRIVATE/model.json PRIVATE/evidence.json');
const inputBytes=await fs.readFile(input);
const model=JSON.parse(await fs.readFile(modelPath,'utf8'));
const wb=await SpreadsheetFile.importXlsx(await FileBlob.load(input));
const sheet=wb.worksheets.getItemAt(0);
assert.equal(sheet.getRange('A24').values[0][0],'Общий итог');
assert.equal(sheet.getRange('E5').values[0][0],'Затраты, ₽');
assert.equal(sheet.getRange('F5').values[0][0],'Выручка, ₽');
const before=sheet.getRange('A1:X24').values;
const members=[];
for(let row=7;row<24;row++) {
  const number=String(before[row-1][0]??'');
  if(/^\d+$/.test(number))members.push({number,row});
}
const rowByNumber=new Map(members.map(m=>[m.number,m.row]));
assert.equal(rowByNumber.size,members.length);
assert(members.length>0);
const column=i=>{let n=i+1,s='';while(n){n--;s=String.fromCharCode(65+n%26)+s;n=Math.floor(n/26);}return s;};
const expected=[];
let totalCents=0;
for(const record of model.records) {
  const row=rowByNumber.get(record.number);
  assert(row,`Missing machine ${record.number}`);
  assert(record.month>=7&&record.month<=12);
  const index=record.month-7;
  const costCell=`${column(4+3*index)}${row}`;
  const revenueCell=`${column(5+3*index)}${row}`;
  const revenue=sheet.getRange(revenueCell).values[0][0];
  if(typeof revenue!=='number') {
    sheet.getRange(costCell).values=[['—']];
    expected.push({number:record.number,month:record.month,costCell,revenueCell,revenue:null,cost:null});
    continue;
  }
  assert(record.rate>0.25&&record.rate<0.30,'Missing agreed model rate');
  const revenueCents=BigInt(Math.round(revenue*100));
  const basisPoints=BigInt(Math.round(record.rate*10000));
  const amount=Number((revenueCents*basisPoints+5000n)/10000n);
  sheet.getRange(costCell).values=[[amount/100]];
  totalCents+=amount;
  expected.push({number:record.number,month:record.month,costCell,revenueCell,revenue,cost:amount/100});
}
assert.equal(expected.length,members.length*6);
for(const m of members)for(const kind of [0,1,2]) {
  const target=`${column(21+kind)}${m.row}`;
  sheet.getRange(target).formulas=[[
    `=SUM(${Array.from({length:6},(_,i)=>`${column(3+3*i+kind)}${m.row}`).join(',')})`]];
}
for(let c=3;c<24;c++)sheet.getRange(`${column(c)}24`).formulas=[[
  `=SUM(${members.map(m=>`${column(c)}${m.row}`).join(',')})`]];

const used=sheet.getUsedRange().address.split('!').pop().replaceAll('$','');
const end=used.split(':').pop().match(/^([A-Z]+)(\d+)$/);
assert(end);
const lastRow=Math.max(24,Number(end[2])),lastColumn=end[1];
if(lastColumn.length>1||lastColumn>'X')sheet.getRange(`Y1:${lastColumn}${lastRow}`).clear({applyTo:'all'});
if(lastRow>24)sheet.getRange(`A25:${lastColumn}${lastRow}`).clear({applyTo:'all'});
// Clear the former footer merges as well, so they cannot expand the visible report.
for(const row of [26,27,28])sheet.unmergeCells(`A${row}:X${row}`);
wb.recalculate();
assert.equal(Math.round(Number(sheet.getRange('W24').values[0][0])*100),totalCents);
const verify=s=>{
  for(let row=1;row<=24;row++)for(let c=0;c<24;c++) {
    const changedCost=members.some(m=>m.row===row)&&[4,7,10,13,16,19,22].includes(c);
    const rebuiltTotal=row===24||c>=21;
    if(changedCost||rebuiltTotal)continue;
    assert.equal(s.getRange(`${column(c)}${row}`).values[0][0],before[row-1][c],`${column(c)}${row}`);
  }
  for(const record of expected) {
    assert.equal(s.getRange(record.costCell).values[0][0],record.cost??'—');
    assert(!s.getRange(record.costCell).formulas[0][0],`Cost must be a value: ${record.costCell}`);
  }
  const outside=s.getRange(`Y1:${lastColumn}${lastRow}`).values.flat();
  assert(outside.every(v=>v===null||v===undefined||v===''));
  if(lastRow>24)assert(s.getRange(`A25:${lastColumn}${lastRow}`).values.flat().every(v=>v===null||v===undefined||v===''));
};
verify(sheet);
await fs.mkdir(path.dirname(output),{recursive:true});
await(await SpreadsheetFile.exportXlsx(wb)).save(output);
const reopened=await SpreadsheetFile.importXlsx(await FileBlob.load(output));
const saved=reopened.worksheets.getItemAt(0);
verify(saved);
saved.getRange('Y1:AD99').clear({applyTo:'all'});
saved.getRange('A25:AD99').clear({applyTo:'all'});
reopened.recalculate();
assert.equal(Math.round(Number(saved.getRange('W24').values[0][0])*100),totalCents);
const first=expected.find(r=>r.cost!==null);
saved.getRange(first.costCell).values=[[first.cost+100]];
reopened.recalculate();
assert.equal(Math.round(Number(saved.getRange('W24').values[0][0])*100),totalCents+10000);
const errors=await wb.inspect({kind:'match',searchTerm:'#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!|#SPILL!|#CALC!',options:{useRegex:true,maxResults:10},maxChars:1200});
await fs.writeFile(evidencePath,JSON.stringify({source_sha256:crypto.createHash('sha256').update(inputBytes).digest('hex'),
  records:expected,machines:members.length,total_cost:totalCents/100,
  total_revenue:Number(sheet.getRange('X24').values[0][0]),saved_reopen:true,outside_clear_safe:true,
  direct_cost_values:true,totals_update:true,formula_scan:errors.ndjson},null,2));
const preview=await wb.render({sheetName:sheet.name,range:'A1:X24',scale:1.1,format:'png'});
await fs.writeFile(path.join(path.dirname(evidencePath),'preview.png'),new Uint8Array(await preview.arrayBuffer()));
console.log(JSON.stringify({output,machines:members.length,total_cost:totalCents/100,direct_cost_values:true,outside_clear_safe:true,totals_update:true}));
