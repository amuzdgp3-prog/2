// Read-only iVend export; run in /app of the API container.
// Private JSON on stdin: {serials, until?, historyStartYear?}.
// Explicit empty pages and the earlier nonzero inventory establish coverage.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pool } from '/app/dist/db/pool.js';
import { ivendLogin } from '/app/dist/integrations/ivend.js';
const sourceConfig=JSON.parse(readFileSync(0,'utf8'));
const serials=sourceConfig.serials;
assert(Array.isArray(serials) && serials.length>0 && serials.every(s=>typeof s==='string' && s.trim()));
assert.equal(new Set(serials).size,serials.length);
const until=sourceConfig.until ? new Date(sourceConfig.until).getTime() : Date.now();
assert(Number.isSafeInteger(until) && until>0);
const settings=(await pool.query("SELECT login,password FROM parser_settings WHERE provider='ivend'")).rows[0];
await pool.end();
assert(settings?.login && settings.password,'Missing provider configuration');
const auth=await ivendLogin(settings.login,settings.password);
assert(auth.ok && auth.token,'iVend authentication failed');
const endpoint=process.env.IVEND_GRAPHQL_URL??'https://graphql.ivend.pro/graphql';
async function call(operationName,query,variables){
 for(let attempt=0;attempt<3;attempt++){
  try{
   const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${auth.token}`},body:JSON.stringify({operationName,query,variables}),signal:AbortSignal.timeout(30000)});
   assert(response.ok,`iVend HTTP ${response.status}`);
   const body=await response.json();
   if(body.errors?.length) throw new Error('Provider response: '+JSON.stringify(body.errors.map(e=>e.message)).slice(0,2000)); assert(body.data,'Missing provider data');
   return body.data;
  }catch(error){if(attempt===2)throw error;}
 }
}
const inventoryQuery=`query getMachinesSales($filter:MachinesSalesFilterInput,$sort:SortInput,$pagination:PaginationInput!,$forceUpdate:Boolean){
 getMachinesSales(filter:$filter,sort:$sort,pagination:$pagination,forceUpdate:$forceUpdate){machines{id name controller{uid} groups{id name}}}}`;
const inventory=new Map();let pages=0;
for(const zeroSales of [false,true]){
 let exhausted=false;const seen=new Set();
 for(let page=0;page<100;page++){
  const data=await call('getMachinesSales',inventoryQuery,{filter:{name:'',zeroSales,groups:[],globalSearch:'',period:{from:0,to:until}},sort:{sortField:'name',sortOrder:'ASC'},pagination:{page,pageSize:100},forceUpdate:false});
  pages++;
  const rows=data.getMachinesSales.machines;assert(Array.isArray(rows));
  if(!rows.length){exhausted=true;break;}
  for(const row of rows){assert(!seen.has(row.id),'Repeated inventory page');seen.add(row.id);inventory.set(row.id,row);}
 }
 assert(exhausted,'Inventory pagination not exhausted');
}

const wanted=[...inventory.values()].filter(m=>serials.includes(m.controller?.uid));
const historyStartYear=sourceConfig.historyStartYear ?? new Date(until).getUTCFullYear();
assert(Number.isInteger(historyStartYear) && historyStartYear>=1971 && historyStartYear<=new Date(until).getUTCFullYear());
let historyFrom=Date.UTC(historyStartYear,0,1),prefixProof=[];
for(let attempt=0;attempt<10;attempt++){
 let exhausted=false;const early=[];
 for(let page=0;page<100;page++){
  const data=await call('getMachinesSales',inventoryQuery,{filter:{name:'',zeroSales:false,groups:[],globalSearch:'',period:{from:0,to:historyFrom-1}},sort:{sortField:'name',sortOrder:'ASC'},pagination:{page,pageSize:100},forceUpdate:false});
  pages++;const rows=data.getMachinesSales.machines;assert(Array.isArray(rows));
  if(!rows.length){exhausted=true;break;}early.push(...rows);
 }
 assert(exhausted,'Early inventory pagination not exhausted');
 const overlap=early.filter(m=>wanted.some(w=>w.id===m.id));
 prefixProof.push({before:new Date(historyFrom).toISOString(),nonzeroMachineCount:early.length,targetIds:overlap.map(m=>m.id),pagination_exhausted:true});
 if(!overlap.length)break;
 historyFrom=Date.UTC(new Date(historyFrom).getUTCFullYear()-1,0,1);
 assert(attempt<9,'Cannot establish history lower bound');
}
console.error(JSON.stringify({phase:'history-bound',from:new Date(historyFrom).toISOString(),targets:wanted.length,prefixProof}));
const query=`query getSalesByMachine($filter:MachineSalesFilterInput!,$sort:SortInput!,$machineId:Int!,$pagination:PaginationInput!){getSalesByMachine(filter:$filter,sort:$sort,machineId:$machineId,pagination:$pagination){sales{id type price createdAt}}}`;
const targets=[];let index=0;
async function read(source){
 const serial=source.controller.uid,sales=[],seen=new Set(),windows=[];let windowPages=0;
 for(let from=historyFrom;from<until;from+=27*86400000){
  const to=Math.min(until,from+27*86400000),windowSeen=new Set();let exhausted=false,count=0;
  for(let page=0;page<1000;page++){
   const data=await call('getSalesByMachine',query,{machineId:source.id,filter:{name:'',type:null,period:{from,to}},sort:{sortField:'createdAt',sortOrder:'ASC'},pagination:{page,pageSize:200}});
   pages++;windowPages++;const rows=data.getSalesByMachine.sales;assert(Array.isArray(rows));
   if(!rows.length){exhausted=true;break;}
   for(const sale of rows){
    assert(Number.isSafeInteger(sale.createdAt)&&sale.createdAt>=from&&sale.createdAt<=to,'Source outside window');
    const id=String(sale.id);assert(!windowSeen.has(id),'Repeated provider page');windowSeen.add(id);
    if(sale.createdAt===to && to<until)continue;
    assert(!seen.has(id),'Overlapping provider windows');seen.add(id);
    assert(/^\d+(\.\d{1,2})?$/.test(String(sale.price)),'Invalid amount scale');sales.push(sale);count++;
   }
  }
  assert(exhausted,'Source pagination not exhausted');windows.push({from:new Date(from).toISOString(),to:new Date(to).toISOString(),count,pagination_exhausted:true});
 }
 sales.sort((a,b)=>a.createdAt-b.createdAt||a.id-b.id);
 const typeCounts={};for(const sale of sales)typeCounts[sale.type]=(typeCounts[sale.type]??0)+1;
 targets.push({serial,source,sales,pages:windowPages,windows,pagination_exhausted:true,typeCounts});
 console.error(JSON.stringify({phase:'complete',serial,name:source.name,count:sales.length,typeCounts,first:sales.length?new Date(sales[0].createdAt).toISOString():null,last:sales.length?new Date(sales.at(-1).createdAt).toISOString():null}));
}
await Promise.all(Array.from({length:3},async()=>{while(index<wanted.length)await read(wanted[index++]);}));
for(const serial of serials)if(!targets.some(t=>t.serial===serial))targets.push({serial,source:null,sales:[],pagination_exhausted:false});
console.log(JSON.stringify({until:new Date(until).toISOString(),checkedAt:new Date().toISOString(),historyFrom:new Date(historyFrom).toISOString(),prefixProof,pages,inventory:[...inventory.values()],targets}));
