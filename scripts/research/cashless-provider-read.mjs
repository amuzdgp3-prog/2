// Read-only iVend detail export. Run in an API container with SITE2_AUDIT_CONFIG
// JSON: {from,until,serials,sourceMachineIds,groupName}. Keep the output private.
import assert from 'node:assert/strict';
const { pool } = await import(`file://${process.cwd()}/dist/db/pool.js`);
const { ivendLogin } = await import(`file://${process.cwd()}/dist/integrations/ivend.js`);
const config = JSON.parse(process.env.SITE2_AUDIT_CONFIG ?? '{}');
const from = +new Date(config.from), until = +new Date(config.until);
assert(Number.isFinite(from) && Number.isFinite(until) && from < until);
assert(Array.isArray(config.serials) && Array.isArray(config.sourceMachineIds));
assert.equal(typeof config.groupName, 'string');
const serials = new Set(config.serials), sourceIds = new Set(config.sourceMachineIds);
let settings;
const client = await pool.connect();
try {
  await client.query('BEGIN TRANSACTION READ ONLY');
  settings = (await client.query("SELECT login,password FROM parser_settings WHERE provider='ivend'")).rows[0];
  await client.query('COMMIT');
} finally { client.release(); await pool.end(); }
const auth = await ivendLogin(settings.login, settings.password);
assert(auth.ok && auth.token, 'Provider authentication failed');
const endpoint = process.env.IVEND_GRAPHQL_URL ?? 'https://graphql.ivend.pro/graphql';
async function call(operationName, query, variables) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(endpoint, { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({ operationName, query, variables }), signal: AbortSignal.timeout(30000) });
      assert(response.ok, 'Provider HTTP failure');
      const body = await response.json();
      assert(!body.errors?.length && body.data, 'Provider GraphQL failure');
      return body.data;
    } catch (error) { if (attempt === 2) throw error; }
  }
}
const inventoryQuery = `query getMachinesSales($filter:MachinesSalesFilterInput,$sort:SortInput,$pagination:PaginationInput!,$forceUpdate:Boolean){
 getMachinesSales(filter:$filter,sort:$sort,pagination:$pagination,forceUpdate:$forceUpdate){
 machines{id name controller{uid} groups{id name}}}}`;
const inventory = new Map();
let pages = 0;
for (const zeroSales of [false, true]) {
  const seen = new Set(); let exhausted = false;
  for (let page = 0; page < 100; page++) {
    const data = await call('getMachinesSales', inventoryQuery, {
      filter: { name: '', zeroSales, groups: [], globalSearch: '', period: { from, to: until } },
      sort: { sortField: 'name', sortOrder: 'ASC' }, pagination: { page, pageSize: 100 }, forceUpdate: false });
    pages++;
    const rows = data.getMachinesSales.machines;
    assert(Array.isArray(rows));
    if (!rows.length) { exhausted = true; break; }
    for (const row of rows) {
      assert(!seen.has(row.id), 'Repeated inventory ID across pages'); seen.add(row.id);
      inventory.set(row.id, { machineId: row.id, name: row.name, serial: row.controller?.uid ?? null, groups: row.groups });
    }
  }
  assert(exhausted, 'Inventory pagination not exhausted');
}
const inGroup = machine => machine.groups.some(g => g.name.trim().toLowerCase() === config.groupName.trim().toLowerCase());
const targets = new Map([...inventory].filter(([id,m]) => inGroup(m) || serials.has(m.serial) || sourceIds.has(id)));
for (const id of sourceIds) if (!targets.has(id)) targets.set(id, { machineId: id, name: null, serial: null, groups: [] });
const machines = [...targets.values()];
console.error(JSON.stringify({phase:'inventory',accountMachines:inventory.size,groupMachines:[...inventory.values()].filter(inGroup).length,targets:machines.length}));
const salesQuery = `query getSalesByMachine($filter:MachineSalesFilterInput!,$sort:SortInput!,$machineId:Int!,$pagination:PaginationInput!){
 getSalesByMachine(filter:$filter,sort:$sort,machineId:$machineId,pagination:$pagination){sales{id type price createdAt}}}`;
const payments = new Map(); let index = 0, finished = 0;
async function read(machine) {
  for (let page = 0; page < 400; page++) {
    const data = await call('getSalesByMachine', salesQuery, { machineId: machine.machineId,
      filter: { name: '', type: null, period: { from, to: until } },
      sort: { sortField: 'createdAt', sortOrder: 'ASC' }, pagination: { page, pageSize: 200 } });
    pages++;
    const rows = data.getSalesByMachine.sales;
    assert(Array.isArray(rows));
    if (!rows.length) { finished++; if (finished % 20 === 0) console.error(JSON.stringify({phase:'progress',finished,total:machines.length,pages})); return; }
    for (const row of rows) {
      assert(Number.isSafeInteger(row.createdAt) && row.createdAt >= from && row.createdAt <= until, 'Source outside period');
      if (row.type !== 'CASHLESS' || row.createdAt === until) continue;
      const id = String(row.id); assert(!payments.has(id), 'Repeated provider payment ID');
      const amount = String(row.price); assert.match(amount, /^\d+(\.\d{1,2})?$/);
      payments.set(id, { id, occurred_at: new Date(row.createdAt).toISOString(), amount, machine_id: machine.machineId, current_serial: machine.serial });
    }
  }
  throw new Error('Sales pagination not exhausted');
}
await Promise.all(Array.from({length:4},async () => { while(index < machines.length) await read(machines[index++]); }));
console.log(JSON.stringify({ read_only:true, from:new Date(from).toISOString(), until:new Date(until).toISOString(),
  checked_at:new Date().toISOString(), pagination_exhausted:true, pages,
  inventory:[...inventory.values()], selected_machines:machines, group_name:config.groupName,
  group_machines:[...inventory.values()].filter(inGroup), payments:[...payments.values()] }));
