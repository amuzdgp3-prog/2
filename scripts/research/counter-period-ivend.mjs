// Read-only provider reconciliation at a fixed, explicitly supplied audit cutoff.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const { pool } = await import(`file://${process.cwd()}/dist/db/pool.js`);
const { ivendLogin, fetchIvendMachines } = await import(`file://${process.cwd()}/dist/integrations/ivend.js`);
const cutoff = new Date(process.env.SITE2_AUDIT_CUTOFF);
const from = new Date(process.env.SITE2_AUDIT_FROM);
assert.ok(Number.isFinite(+cutoff) && Number.isFinite(+from) && from < cutoff);
const monthStart = new Date(cutoff.toISOString().slice(0,7) + '-01T00:00:00+03:00');
const cents = value => {
  const text = String(value);
  assert.match(text, /^\d+(\.\d{1,2})?$/);
  const [whole, decimal=''] = text.split('.');
  return BigInt(whole)*100n + BigInt(decimal.padEnd(2,'0'));
};
const money = value => `${value<0n?'-':''}${(value<0n?-value:value)/100n}.${String((value<0n?-value:value)%100n).padStart(2,'0')}`;
const time = value => +new Date(value);
const contains = (row, at) => time(row.started_at)<=at && (!row.ended_at || at<time(row.ended_at));
let settings, terminals, bindings, placements, services, stored;
const client=await pool.connect();
try {
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  settings=(await client.query("SELECT login,password FROM parser_settings WHERE provider='ivend'")).rows[0];
  terminals=(await client.query('SELECT id,serial FROM terminals')).rows;
  bindings=(await client.query('SELECT terminal_id,machine_number,started_at,ended_at FROM terminal_bindings')).rows;
  placements=(await client.query('SELECT id,machine_number,started_at,ended_at FROM machine_placements')).rows;
  services=(await client.query(`WITH chain AS (
    SELECT s.id,s.placement_id,s.machine_number,s.service_date,s.occurred_at,s.cashless_amount,
      coalesce(lag(s.occurred_at) OVER(PARTITION BY s.placement_id ORDER BY s.occurred_at,s.id),p.started_at) AS period_start
    FROM services s JOIN machine_placements p ON p.id=s.placement_id WHERE s.occurred_at<=$1
  ) SELECT * FROM chain WHERE service_date>=($2 AT TIME ZONE 'Europe/Moscow')::date ORDER BY occurred_at,id`,[cutoff,monthStart])).rows;
  stored=(await client.query(`SELECT provider_transaction_id,terminal_external_id,occurred_at,amount,
    match_status,matched_machine_number,matched_placement_id,raw_payload->>'machineId' AS source_machine_id
    FROM cashless_transactions WHERE provider='ivend' AND occurred_at>=$1 AND occurred_at<=$2`,[from,cutoff])).rows;
  await client.query('COMMIT');
} finally { client.release(); }
try {
  const login=await ivendLogin(settings.login,settings.password);
  assert.ok(login.ok && login.token,'iVend authentication failed');
  const listing=await fetchIvendMachines(login.token);
  const bySerial=new Map(terminals.map(t=>[t.serial,t]));
  const sourceIds=new Set(stored.map(t=>Number(t.source_machine_id)).filter(n=>Number.isSafeInteger(n)&&n>0));
  const targets=new Map(listing.machines.filter(m=>bySerial.has(m.terminalUid)||sourceIds.has(m.machineId)).map(m=>[m.machineId,m]));
  for(const id of sourceIds) if(!targets.has(id)) targets.set(id,{machineId:id,terminalUid:null});
  const local=new Map(stored.map(t=>[String(t.provider_transaction_id),t]));
  assert.equal(local.size,stored.length,'Duplicate local provider IDs');
  const source=new Map();
  let index=0,pages=listing.pagesFetched;
  const machines=[...targets.values()];
  const query=`query getSalesByMachine($filter:MachineSalesFilterInput!,$sort:SortInput!,$machineId:Int!,$pagination:PaginationInput!){
    getSalesByMachine(filter:$filter,sort:$sort,machineId:$machineId,pagination:$pagination){sales{id type price createdAt}}}`;
  async function fetchMachine(machine) {
    for(let page=0;page<400;page++) {
      let body;
      for(let attempt=0;attempt<3;attempt++) {
        try {
          const response=await fetch(process.env.IVEND_GRAPHQL_URL??'https://graphql.ivend.pro/graphql',{
            method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${login.token}`},
            body:JSON.stringify({operationName:'getSalesByMachine',query,variables:{machineId:machine.machineId,
              filter:{name:'',type:null,period:{from:+from,to:+cutoff}},sort:{sortField:'createdAt',sortOrder:'ASC'},
              pagination:{page,pageSize:200}}}),signal:AbortSignal.timeout(30000)});
          assert.ok(response.ok,'Provider HTTP failure');
          body=await response.json();
          assert.ok(!body.errors?.length && Array.isArray(body.data?.getSalesByMachine?.sales),'Invalid source response');
          break;
        } catch(error) { if(attempt===2)throw error; }
      }
      pages++;
      const sales=body.data.getSalesByMachine.sales;
      if(!sales.length)return;
      for(const sale of sales) {
        assert.ok(Number.isSafeInteger(sale.createdAt)&&sale.createdAt>=+from&&sale.createdAt<=+cutoff,'Source outside audit window');
        if(sale.type!=='CASHLESS')continue;
        const id=String(sale.id);
        assert.ok(!source.has(id),'Repeated source payment ID');
        source.set(id,{id,time:sale.createdAt,amount:cents(sale.price),machineId:machine.machineId,serial:machine.terminalUid});
      }
    }
    throw new Error('Incomplete source pagination');
  }
  await Promise.all(Array.from({length:4},async()=>{while(index<machines.length)await fetchMachine(machines[index++]);}));
  const group=new Map();
  for(const s of services) {
    const row=group.get(s.placement_id)??{machine_number:s.machine_number,placement_id:s.placement_id,
      stored_service_cashless:0n,source_closed_cashless:0n,local_closed_cashless:0n,source_open_cashless:0n};
    row.stored_service_cashless+=cents(s.cashless_amount); group.set(s.placement_id,row);
  }
  const closed=(machine,at)=>services.find(s=>s.machine_number===machine&&time(s.period_start)<=at&&at<time(s.occurred_at));
  for(const payment of stored) {
    if(payment.match_status!=='MATCHED')continue;
    const service=closed(payment.matched_machine_number,time(payment.occurred_at));
    if(service)group.get(service.placement_id).local_closed_cashless+=cents(payment.amount);
  }
  const missing=[],mismatches=[],unbound=[];
  let novTotal=0n,oldSerials=0;
  for(const sale of source.values()) {
    if(sale.time>=+monthStart)novTotal+=sale.amount;
    const existing=local.get(sale.id);
    if(existing && (cents(existing.amount)!==sale.amount || time(existing.occurred_at)!==sale.time))mismatches.push(sale.id);
    if(existing && sale.serial && sale.serial!==existing.terminal_external_id)oldSerials++;
    // Existing imported source IDs preserve the historical terminal across provider device changes.
    const serial=existing?.terminal_external_id??sale.serial;
    const terminal=bySerial.get(serial);
    const candidates=terminal?bindings.filter(b=>b.terminal_id===terminal.id&&contains(b,sale.time)):[];
    assert.ok(candidates.length<=1,'Ambiguous terminal history');
    const binding=candidates[0];
    if(!existing)missing.push({id:sale.id,machine_number:binding?.machine_number??null,
      historical_machine_hints:terminal?[...new Set(bindings.filter(b=>b.terminal_id===terminal.id).map(b=>b.machine_number))]:[],
      amount:money(sale.amount),occurred_at:new Date(sale.time).toISOString()});
    if(!binding){unbound.push(sale.id);continue;}
    const service=closed(binding.machine_number,sale.time);
    if(service)group.get(service.placement_id).source_closed_cashless+=sale.amount;
    else {
      const placement=placements.find(p=>p.machine_number===binding.machine_number&&contains(p,sale.time));
      const last=services.filter(s=>s.placement_id===placement?.id).at(-1);
      if(last && sale.time>=time(last.occurred_at))group.get(last.placement_id).source_open_cashless+=sale.amount;
    }
  }
  const localOnly=stored.filter(p=>!source.has(String(p.provider_transaction_id))).map(p=>String(p.provider_transaction_id));
  const rows=[...group.values()].map(r=>Object.fromEntries(Object.entries(r).map(([k,v])=>[k,typeof v==='bigint'?money(v):v])));
  const coverage=terminals.filter(t=>bindings.some(b=>b.terminal_id===t.id&&services.some(s=>s.machine_number===b.machine_number)));
  const absent=coverage.filter(t=>!listing.machines.some(m=>m.terminalUid===t.serial));
  console.log(JSON.stringify({cutoff:cutoff.toISOString(),from:from.toISOString(),checked_at:new Date().toISOString(),
    read_only:true,provider_machines:machines.length,pages,source_payments:source.size,source_november_cashless:money(novTotal),
    source_sha256:createHash('sha256').update(JSON.stringify([...source.values()].map(s=>[s.id,s.time,money(s.amount)]).sort())).digest('hex'),
    rows,missing,local_only:localOnly,amount_or_time_mismatches:mismatches,unbound_count:unbound.length,
    historical_serial_changes:oldSerials,terminals_absent_from_provider_count:absent.length}));
} finally {await pool.end();}
