// Add modeled costs to an existing games/revenue plan, preserving both original measures.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { SpreadsheetFile, FileBlob } from '@oai/artifact-tool';
process.on('uncaughtException',error=>{console.error(`${error.name}: ${error.message}`);process.exitCode=1;});

const [input, output, ratesPath, evidencePath] = process.argv.slice(2);
assert(input&&output&&ratesPath&&evidencePath,'INPUT.xlsx OUTPUT.xlsx PRIVATE/rates.json PRIVATE/evidence.json');
const inputBytes=await fs.readFile(input);
const wb=await SpreadsheetFile.importXlsx(await FileBlob.load(input));
const sheet=wb.worksheets.getItemAt(0);
const column=i=>{let n=i+1,s='';while(n){n--;s=String.fromCharCode(65+n%26)+s;n=Math.floor(n/26);}return s;};
const rates=JSON.parse(await fs.readFile(ratesPath,'utf8'));
const rateByKey=new Map(rates.records.map(r=>[`${r.number}/${r.month}`,r.rate]));
assert.equal(sheet.getRange('D5').values[0][0],'Игры');
assert.equal(sheet.getRange('E5').values[0][0],'Выручка, ₽');
assert.equal(sheet.getRange('A24').values[0][0],'Общий итог');
const members=[];
for(let row=7;row<=22;row++) {
  const number=String(sheet.getRange(`A${row}`).values[0][0]??'');
  if(!/^\d+$/.test(number))continue;
  members.push({number,row,address:sheet.getRange(`B${row}`).values[0][0],price:sheet.getRange(`C${row}`).values[0][0],
    gamesTotal:sheet.getRange(`P${row}`).values[0][0],revenueTotal:sheet.getRange(`Q${row}`).values[0][0],
    months:Array.from({length:6},(_,i)=>({month:i+7,
      games:sheet.getRange(`${column(3+2*i)}${row}`).values[0][0],
      revenue:sheet.getRange(`${column(4+2*i)}${row}`).values[0][0]}))});
}
assert(members.length>0);
const originalGames=Number(sheet.getRange('P24').values[0][0]);
const originalRevenue=Number(sheet.getRange('Q24').values[0][0]);
// Imported XLSX files use an older collaboration schema without native axis edits.
// Move the bounded plan columns right-to-left and rebuild their simple formulas.
for(let i=6;i>=0;i--)for(const kind of [1,0]) {
  const source=column(3+2*i+kind),target=column(3+3*i+2*kind);
  if(source===target)continue;
  const width=sheet.getRange(`${source}1:${source}24`).format.columnWidth;
  sheet.getRange(`${target}1:${target}24`).copyFrom(sheet.getRange(`${source}1:${source}24`),'all');
  if(typeof width==='number')sheet.getRange(`${target}1:${target}24`).format.columnWidth=width;
}
const money='#,##0.00;[Red](#,##0.00);0.00';
for(let i=0;i<7;i++) {
  const cost=column(4+3*i),revenue=column(5+3*i);
  sheet.getRange(`${cost}1:${cost}24`).copyFrom(sheet.getRange(`${revenue}1:${revenue}24`),'all');
  sheet.getRange(`${cost}5`).values=[['Затраты, ₽']];
  sheet.getRange(`${cost}7:${cost}24`).setNumberFormat(money);
  sheet.getRange(`${cost}7:${cost}24`).format.horizontalAlignment='right';
  sheet.getRange(`${cost}1:${cost}24`).format.columnWidth=18;
}
const records=[];
sheet.getRange('AA8:AD8').values=[['Аппарат','Месяц','Доля затрат модели','Выручка плана, ₽']];
let totalCents=0;
for(const m of members) {
  const costs=[];
  for(let i=0;i<6;i++) {
    const source=m.months[i],costCell=`${column(4+3*i)}${m.row}`,revenueCell=`${column(5+3*i)}${m.row}`;
    const hasRevenue=typeof source.revenue==='number';
    const record={number:m.number,row:m.row,month:source.month,costCell,revenueCell,
      gamesCell:`${column(3+3*i)}${m.row}`,games:source.games,revenue:source.revenue,rate:null,cost:null};
    if(hasRevenue) {
      assert.equal(source.revenue,Number(source.games)*Number(m.price),'Plan revenue must equal games × price');
      sheet.getRange(revenueCell).formulas=[[`=${record.gamesCell}*$C${m.row}`]];
      record.rate=rateByKey.get(`${m.number}/${source.month}`);
      assert(record.rate>0.25&&record.rate<0.30,`Missing authorized rate for ${m.number}/${source.month}`);
      const r=records.length+10;
      sheet.getRange(`AA${r}:AD${r}`).values=[[m.number,source.month,record.rate,source.revenue]];
      sheet.getRange(costCell).formulas=[[`=ROUND(${revenueCell}*$AC$${r},2)`]];
      record.cost=Math.round(source.revenue*record.rate*100)/100;
      totalCents+=Math.round(record.cost*100);
    } else {
      sheet.getRange(costCell).values=[['—']];
      sheet.getRange(revenueCell).values=[[source.revenue]];
    }
    costs.push(costCell);records.push(record);
  }
  sheet.getRange(`W${m.row}`).formulas=[[`=SUM(${costs.join(',')})`]];
  sheet.getRange(`V${m.row}`).formulas=[[`=SUM(${Array.from({length:6},(_,i)=>`${column(3+3*i)}${m.row}`).join(',')})`]];
  sheet.getRange(`X${m.row}`).formulas=[[`=SUM(${Array.from({length:6},(_,i)=>`${column(5+3*i)}${m.row}`).join(',')})`]];
}
for(let i=3;i<24;i++) {
  const c=column(i);
  sheet.getRange(`${c}24`).formulas=[[`=SUM(${members.map(m=>`${c}${m.row}`).join(',')})`]];
}
sheet.getRange('A1').values=[['Игры, затраты и выручка']];
sheet.getRange('A2').values=[['Июль–декабрь 2026. Затраты смоделированы в диапазоне 25–30% выручки.']];
sheet.getRange('A26').values=[['Затраты — модель. Игры, выручка, номера и адреса сохранены из исходного файла.']];
sheet.getRange('A27').values=[['Общий процент затрат']];
sheet.getRange('A28').formulas=[['=W24/X24']];
sheet.getRange('A28').setNumberFormat('0.00%');
sheet.getRange('A26:X28').format.font={name:'Helvetica Neue',size:10,color:'#555555'};
sheet.getRange('A26:X28').format.horizontalAlignment='left';
sheet.getRange('A1:A28').format.columnWidth=14;
sheet.getRange('A28').format.horizontalAlignment='left';
for(const row of [26,27,28])sheet.mergeCells(`A${row}:X${row}`);
sheet.getRange('AC10:AC99').setNumberFormat('0.00%');
sheet.getRange('Z:AD').format.columnHidden=true;
wb.recalculate();
assert.equal(Math.round(Number(sheet.getRange('W24').values[0][0])*100),totalCents);
assert.equal(Number(sheet.getRange('V24').values[0][0]),originalGames);
assert.equal(Number(sheet.getRange('X24').values[0][0]),originalRevenue);
const verify=s=>{
  for(const m of members) {
    assert.equal(s.getRange(`B${m.row}`).values[0][0],m.address);
    assert.equal(s.getRange(`C${m.row}`).values[0][0],m.price);
    assert.equal(s.getRange(`V${m.row}`).values[0][0],m.gamesTotal);
    assert.equal(s.getRange(`X${m.row}`).values[0][0],m.revenueTotal);
  }
  for(const r of records) {
    assert.equal(s.getRange(r.gamesCell).values[0][0],r.games);
    assert.equal(s.getRange(r.revenueCell).values[0][0],r.revenue);
    if(r.cost!==null)assert.equal(Math.round(Number(s.getRange(r.costCell).values[0][0])*100),Math.round(r.cost*100));
  }
};
verify(sheet);
await fs.mkdir(path.dirname(output),{recursive:true});
await(await SpreadsheetFile.exportXlsx(wb)).save(output);
const reopened=await SpreadsheetFile.importXlsx(await FileBlob.load(output));
const saved=reopened.worksheets.getItemAt(0);
verify(saved);
const first=records.find(r=>r.revenue>0);
const previousCost=first.cost;
saved.getRange(first.gamesCell).values=[[Number(first.games)+100]];
reopened.recalculate();
const price=members.find(m=>m.number===first.number).price;
assert.equal(saved.getRange(first.revenueCell).values[0][0],first.revenue+100*price);
assert.equal(saved.getRange(first.costCell).values[0][0],Math.round((first.revenue+100*price)*first.rate*100)/100);
assert.notEqual(saved.getRange(first.costCell).values[0][0],previousCost);
const errors=await wb.inspect({kind:'match',searchTerm:'#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!|#SPILL!|#CALC!',options:{useRegex:true,maxResults:10},maxChars:1200});
const result={source_sha256:crypto.createHash('sha256').update(inputBytes).digest('hex'),members,records,
  total_cost:totalCents/100,total_games:originalGames,total_revenue:originalRevenue,total_rate:totalCents/(originalRevenue*100),
  saved_reopen:true,propagation:true,formula_scan:errors.ndjson};
await fs.writeFile(evidencePath,JSON.stringify(result,null,2));
const preview=await wb.render({sheetName:sheet.name,range:'A1:X28',scale:1.1,format:'png'});
await fs.writeFile(path.join(path.dirname(evidencePath),'preview.png'),new Uint8Array(await preview.arrayBuffer()));
console.log(JSON.stringify({output,machines:members.length,total_cost:result.total_cost,total_games:originalGames,
  total_revenue:originalRevenue,total_rate:result.total_rate,saved_reopen:true,propagation:true}));
