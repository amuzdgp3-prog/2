import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

test('monitoring collector and dashboard: bound-only, scope, recovery, transfers, failures and pagination', async t => {
  // Business-hour scenarios must not depend on the wall-clock time of the test run.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-08T14:00:00Z') });
  const now = Date.now();
  const hour = 3_600_000;
  let mode = 'ok';
  let calls = 0;
  const event = (serial: string, message: string, hoursAgo: number) => ({
    machine: { id: Number(serial.slice(2)), controller: { uid: serial } },
    message, type: message === 'Пропала связь' ? 'CONNECTION' : 'ENABLED', createdAt: now - hoursAgo * hour,
  });
  const events = [event('501001', 'Пропала связь', 6), event('501001', 'Связь восстановлена', 4.5),
    event('501001', 'Пропала связь', 3), event('501001', 'Связь восстановлена', 1.5), event('509999', 'Пропала связь', 5)];
  const fake = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { operationName, variables } = JSON.parse(body);
    calls++;
    res.setHeader('content-type', 'application/json');
    if (mode === 'error') { res.end(JSON.stringify({ errors: [{ message: 'provider unavailable' }] })); return; }
    let data;
    if (operationName === 'userLogin') data = { userLogin: { data: { token: 'test-only-monitor-token' }, response: { status: 'OK' } } };
    else if (operationName === 'GetMachinesStates') data = { getMachinesStates: [
      { controller: { uid: '501001' }, connectionStatus: now - hour / 6, lastSaleCashlessTime: now - 25 * hour },
      { controller: { uid: '501002' }, connectionStatus: now - 3 * hour, lastSaleCashlessTime: now - 48 * hour },
      { controller: { uid: '501003' }, connectionStatus: now - hour / 6, lastSaleCashlessTime: null },
      { controller: { uid: '509999' }, connectionStatus: now - 7 * hour, lastSaleCashlessTime: null },
    ] };
    else {
      assert.deepEqual(variables.filter.groups, []);
      assert.deepEqual(variables.filter.type, ['CONNECTION', 'ENABLED']);
      data = { getMachinesEvents: { events: variables.pagination.page === 0 || mode === 'repeated' ? events : [] } };
    }
    res.end(JSON.stringify({ data }));
  });
  await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', resolve));
  const address = fake.address() as { port: number };
  process.env.IVEND_GRAPHQL_URL = `http://127.0.0.1:${address.port}/graphql`;
  const { bootstrap, installTestMachine, authHeader, pool } = await import('./helpers.js');
  const { runTerminalMonitoringSync } = await import('../src/commands/terminalMonitoring.js');
  const context = await bootstrap();
  t.after(async () => { await context.app.close(); await pool.end(); await new Promise<void>(r => fake.close(() => r())); });
  const ids = new Map<string, number>();
  const locations = new Map<string, number>();
  for (const [machine, serial, start] of [
    ['MON-1','501001',now - 30 * 24 * hour], ['MON-2','501002',now - 30 * 24 * hour],
    ['MON-3','501003',now - 2 * hour], ['MON-4','501004',now - 30 * 24 * hour],
  ] as const) {
    const installed = await installTestMachine(context, { machineNumber: machine, pricePerGame: 100 });
    locations.set(machine, installed.locationId);
    const created = await context.app.inject({ method:'POST',url:'/api/terminals',headers:authHeader(context.adminToken),payload:{serial,provider:'ivend'} });
    const id = created.json().id; ids.set(machine,id);
    const bound = await context.app.inject({method:'POST',url:'/api/terminals/bind',headers:authHeader(context.adminToken),payload:{terminalId:id,machineNumber:machine,startedAt:new Date(start).toISOString()}});
    assert.equal(bound.statusCode,200,bound.body);
  }
  await context.app.inject({ method:'POST',url:'/api/terminals',headers:authHeader(context.adminToken),payload:{serial:'509999',provider:'ivend'} });
  const get = (token = context.adminToken) => context.app.inject({method:'GET',url:'/api/dashboard/terminal-monitoring',headers:authHeader(token)});
  await t.test('disabled collector makes no provider calls, initial report is unknown rather than healthy',async()=>{
    assert.deepEqual(await runTerminalMonitoringSync(),{skipped:true});
    assert.equal(calls,0);
    const body=(await get()).json(); assert.equal(body.totalBound,4); assert.equal(body.unavailableCount,4);assert.equal(body.stale,true);
  });
  await pool.query(`INSERT INTO parser_settings(provider,is_enabled,login,password) VALUES ('ivend',TRUE,'test-only-login','test-only-password') ON CONFLICT(provider) DO UPDATE SET is_enabled=TRUE,login=EXCLUDED.login,password=EXCLUDED.password`);
  await t.test('complete fetch stores only bound data, restores remain problematic and new installations are excluded from no-sales',async()=>{
    assert.deepEqual(await runTerminalMonitoringSync(),{skipped:false});
    const response=await get();assert.equal(response.statusCode,200);assert.equal(response.headers['cache-control'],'no-store');
    const body=response.json();assert.equal(body.totalBound,4);assert.equal(body.unavailableCount,1);
    assert.deepEqual(body.problems.map((r:any)=>r.machineNumber),['MON-2','MON-1']);
    const restored=body.problems.find((r:any)=>r.machineNumber==='MON-1');
    assert.equal(restored.offlineNow,false);assert.equal(restored.offlineMinutes24h,180);assert.equal(restored.outages24h,2);
    assert.deepEqual(new Set(body.noSales.map((r:any)=>r.machineNumber)),new Set(['MON-1','MON-2']));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM terminal_monitor_events')).rows[0].n,4);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM cashless_transactions')).rows[0].n,0);
    assert.ok(!response.body.includes('test-only-password')&&!response.body.includes('test-only-monitor-token'));
    const previous=calls;assert.deepEqual(await runTerminalMonitoringSync(),{skipped:true});assert.equal(calls,previous);
  });
  await t.test('authorization and machine scope apply to rows and counts',async()=>{
    assert.equal((await context.app.inject({method:'GET',url:'/api/dashboard/terminal-monitoring'})).statusCode,401);
    const grant=await context.app.inject({method:'POST',url:'/api/staff/scope',headers:authHeader(context.adminToken),payload:{staffId:context.technicianId,locationId:locations.get('MON-1')}});
    assert.equal(grant.statusCode,200,grant.body);
    const scoped=(await get(context.technicianToken)).json();assert.equal(scoped.totalBound,1);assert.deepEqual(scoped.problems.map((r:any)=>r.machineNumber),['MON-1']);
    assert.equal((await get(context.bossToken)).json().totalBound,4);
  });
  await t.test('errors and repeated pagination preserve the last successful snapshot',async()=>{
    const previous=(await get()).json().checkedAt;
    for (const failure of ['error','repeated']) {
      mode=failure;await pool.query(`UPDATE terminal_monitor_sync SET last_attempt_at=$1::timestamptz-interval '6 minutes' WHERE id`,[new Date(now)]);
      assert.deepEqual(await runTerminalMonitoringSync(),{skipped:false,failed:true});
      const body=(await get()).json();assert.equal(body.checkedAt,previous);assert.equal(body.updateFailed,true);assert.equal(body.problems.length,2);
    }
  });
  await t.test('terminal transfer invalidates the old state and never exposes the prior machine history',async()=>{
    await installTestMachine(context,{machineNumber:'MON-NEW',pricePerGame:100});
    const response=await context.app.inject({method:'POST',url:'/api/terminals/bind',headers:authHeader(context.adminToken),payload:{terminalId:ids.get('MON-1'),machineNumber:'MON-NEW',startedAt:new Date().toISOString()}});
    assert.equal(response.statusCode,200,response.body);
    const body=(await get()).json();assert.equal(body.unavailableCount,2);
    assert.ok(!body.problems.some((r:any)=>r.machineNumber==='MON-1'||r.machineNumber==='MON-NEW'));
  });
});
