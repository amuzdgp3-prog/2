// Read each explicitly requested machine/time window sequentially in iVend.
// Settings are used only for authentication; no stored payment rows are read.
// SITE2_AUDIT_CONFIG: {targets:[{machine_number,placement_id,address,machineId,
// serial,provider_name,from,until}]}. Run in the API container, save privately.
import assert from 'node:assert/strict';
const { pool } = await import(`file://${process.cwd()}/dist/db/pool.js`);
const { ivendLogin } = await import(`file://${process.cwd()}/dist/integrations/ivend.js`);
const { targets } = JSON.parse(process.env.SITE2_AUDIT_CONFIG ?? '{}');
assert(Array.isArray(targets) && targets.length > 0);
for (const target of targets) {
  assert(Number.isSafeInteger(target.machineId));
  assert(typeof target.serial === 'string' && target.serial);
  assert(+new Date(target.from) < +new Date(target.until));
}
const client = await pool.connect();
let settings;
try {
  await client.query('BEGIN TRANSACTION READ ONLY');
  settings = (await client.query("SELECT login,password FROM parser_settings WHERE provider='ivend'")).rows[0];
  await client.query('COMMIT');
} finally { client.release(); await pool.end(); }
const auth = await ivendLogin(settings.login, settings.password);
assert(auth.ok && auth.token, 'Provider authentication failed');
const endpoint = process.env.IVEND_GRAPHQL_URL ?? 'https://graphql.ivend.pro/graphql';
const query = `query getSalesByMachine($filter:MachineSalesFilterInput!,$sort:SortInput!,$machineId:Int!,$pagination:PaginationInput!){
 getSalesByMachine(filter:$filter,sort:$sort,machineId:$machineId,pagination:$pagination){sales{id type price createdAt}}}`;
const payments = new Map(), checks = [];
let pages = 0;
const kopeks = value => {
  const text = String(value);
  assert.match(text, /^\d+(\.\d{1,2})?$/);
  const [whole, fraction=''] = text.split('.');
  return BigInt(whole)*100n + BigInt(fraction.padEnd(2, '0'));
};
const money = value => `${value/100n}.${String(value%100n).padStart(2,'0')}`;
for (const target of targets) {
  const from = +new Date(target.from), until = +new Date(target.until);
  const started = new Date().toISOString();
  const local = new Map();
  let exhausted = false, windowPages = 0, sum = 0n;
  for (let page=0; page<400; page++) {
    let rows;
    for (let attempt=0; attempt<3; attempt++) {
      try {
        const response = await fetch(endpoint, {method:'POST',
          headers:{'content-type':'application/json',authorization:`Bearer ${auth.token}`},
          body:JSON.stringify({operationName:'getSalesByMachine',query,variables:{
            machineId:target.machineId, filter:{name:'',type:null,period:{from,to:until}},
            sort:{sortField:'createdAt',sortOrder:'ASC'},pagination:{page,pageSize:200}}}),
          signal:AbortSignal.timeout(30000)});
        assert(response.ok, 'Provider HTTP failure');
        const body = await response.json();
        assert(!body.errors?.length && body.data, 'Provider GraphQL failure');
        rows = body.data.getSalesByMachine.sales;
        assert(Array.isArray(rows));
        break;
      } catch(error) { if(attempt===2) throw error; }
    }
    pages++; windowPages++;
    if (!rows.length) { exhausted=true; break; }
    for (const sale of rows) {
      assert(Number.isSafeInteger(sale.createdAt) && sale.createdAt>=from && sale.createdAt<=until);
      if(sale.type!=='CASHLESS' || sale.createdAt===until) continue;
      const id=String(sale.id);
      assert(!local.has(id),'Duplicate provider ID within a window');
      assert(!payments.has(id),'Overlapping machine/time windows');
      const item={id,occurred_at:new Date(sale.createdAt).toISOString(),amount:String(sale.price),
        machine_id:target.machineId,current_serial:target.serial};
      sum+=kopeks(sale.price); local.set(id,item); payments.set(id,item);
    }
  }
  assert(exhausted,'Pagination not exhausted');
  const times=[...local.values()].map(s=>s.occurred_at).sort();
  const check={...target,checked_from:started,checked_at:new Date().toISOString(),
    pagination_exhausted:true,pages:windowPages,count:local.size,amount:money(sum),
    first_payment:times[0]??null,last_payment:times.at(-1)??null};
  checks.push(check);
  console.error(JSON.stringify({finished:checks.length,total:targets.length,machine:target.machine_number,
    from:target.from,until:target.until,count:check.count,amount:check.amount}));
}
const inventory=[...new Map(targets.map(t=>[t.machineId,{machineId:t.machineId,serial:t.serial,name:t.provider_name}])).values()];
console.log(JSON.stringify({read_only:true,mode:'sequential_per_machine_exact_timestamps',
  from:new Date(Math.min(...targets.map(t=>+new Date(t.from)))).toISOString(),
  until:new Date(Math.max(...targets.map(t=>+new Date(t.until)))).toISOString(),
  checked_at:new Date().toISOString(),pagination_exhausted:true,pages,
  selected_machines:inventory,payments:[...payments.values()],machine_checks:checks}));
