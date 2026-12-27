import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { authHeader, bootstrap, installTestMachine, pool, postService, type TestContext } from './helpers.js';

describe('correcting placement initial counters', () => {
  let context: TestContext;
  before(async () => { context = await bootstrap(); });
  after(async () => { await context.app.close(); await pool.end(); });
  const patch = (machine: string, placementId: number, values = {}, token?: string) => context.app.inject({
    method: 'PATCH', url: `/api/machines/${machine}/initial-counters`,
    headers: authHeader(token ?? context.adminToken),
    payload: { placementId, initialGameCounter: 20, initialPrizeCounter: 10,
      expectedInitialGameCounter: 100, expectedInitialPrizeCounter: 15, ...values },
  });
  const install = (machineNumber: string) => installTestMachine(context, {
    machineNumber, pricePerGame: 10, initialGameCounter: 100, initialPrizeCounter: 15,
  });
  const snapshot = async (placementId: number) => ({
    placement: (await pool.query('SELECT * FROM machine_placements WHERE id=$1', [placementId])).rows[0],
    services: (await pool.query('SELECT * FROM services WHERE placement_id=$1 ORDER BY occurred_at,id', [placementId])).rows,
    audit: (await pool.query("SELECT * FROM audit_log WHERE entity='placement' AND entity_id=$1 ORDER BY id", [String(placementId)])).rows,
  });

  it('updates an unserviced placement, its context and audit', async () => {
    const { placementId } = await install('IC-1');
    const response = await patch('IC-1', placementId);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().recalculated, 0);
    const state = await snapshot(placementId);
    assert.equal(state.placement.initial_game_counter, 20);
    assert.equal(state.placement.initial_prize_counter, 10);
    assert.equal(state.audit.at(-1).context.reason, 'initial-counters-correction');
    assert.equal(state.audit.at(-1).old_data.initial_game_counter, 100);
    const result = await context.app.inject({ method: 'GET',
      url: '/api/machines/IC-1/context-at?occurredAt=2026-02-01T10:00:00Z', headers: authHeader(context.adminToken) });
    assert.equal(result.json().previous.game_counter, 20);
    assert.equal(result.json().previous.prize_counter, 10);
  });

  it('recalculates the first service money, preserving later intervals, raw readings and cashless receipts', async () => {
    const { placementId, locationId } = await install('IC-2');
    await pool.query(`INSERT INTO cashless_transactions
      (provider,provider_transaction_id,terminal_external_id,occurred_at,amount,payment_type,match_status,
       matched_machine_number,matched_placement_id,matched_location_id)
      VALUES ('test','IC-2-payment','IC-2-terminal','2026-05-01T09:00:00Z',200,'CASHLESS','MATCHED','IC-2',$1,$2)`, [placementId, locationId]);
    for (const [gameCounter, prizeCounter, testGames, date] of [[150,20,2,'01'], [200,25,1,'02']] as const) {
      const service = await postService(context, context.adminToken, 'IC-2', {
        gameCounter, prizeCounter, testGames, occurredAt: `2026-05-${date}T10:00:00Z`,
      });
      assert.equal(service.status, 200, JSON.stringify(service.body));
    }
    const before = await snapshot(placementId);
    const paymentsBefore = (await pool.query("SELECT * FROM cashless_transactions WHERE matched_machine_number='IC-2'")).rows;
    const result = await patch('IC-2', placementId);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().changed, 1);
    const after = await snapshot(placementId);
    assert.equal(after.services[0].new_games, '128.0000');
    assert.equal(after.services[0].new_prizes, 10);
    assert.equal(after.services[0].revenue, '1280.00');
    assert.equal(after.services[0].cashless_amount, '200.00');
    assert.equal(after.services[0].cash_amount, '1080.00');
    const { updated_at: _beforeUpdated, ...previousInterval } = before.services[1];
    const { updated_at: _afterUpdated, ...nextInterval } = after.services[1];
    assert.deepEqual(nextInterval, previousInterval);
    for (let i=0;i<2;i++) for(const key of ['game_counter','prize_counter','test_games','occurred_at','price_per_game_snapshot','counter_divisor_applied','photo_object_key']) {
      assert.deepEqual(after.services[i][key], before.services[i][key]);
    }
    assert.deepEqual((await pool.query("SELECT * FROM cashless_transactions WHERE matched_machine_number='IC-2'")).rows, paymentsBefore);
    const log = await context.app.inject({ method:'GET',url:'/api/services?machineNumber=IC-2',headers:authHeader(context.adminToken) });
    assert.equal(log.json().rows.find((s:{id:number})=>s.id===after.services[0].id).cash_amount,'1080.00');
    const report = await context.app.inject({ method:'GET',url:'/api/reports/owner-month?year=2026&month=5',headers:authHeader(context.adminToken) });
    assert.equal(report.statusCode,200,report.body);
    const row=report.json().machineRows.find((r:{machineNumber:string})=>r.machineNumber==='IC-2');
    assert.equal(Number(row.revenue),1770);
    assert.equal(Number(row.cashless),200);
  });

  it('rolls back placement, services and audit if the first service would have negative games', async () => {
    const {placementId}=await install('IC-3');
    assert.equal((await postService(context,context.adminToken,'IC-3',{gameCounter:150,prizeCounter:20,occurredAt:'2026-05-01T10:00:00Z'})).status,200);
    const before=await snapshot(placementId);
    const result=await patch('IC-3',placementId,{initialGameCounter:151});
    assert.equal(result.statusCode,400);assert.equal(result.json().error,'NEGATIVE_NEW_GAMES');
    assert.deepEqual(await snapshot(placementId),before);
  });

  it('also rejects a baseline that leaves fewer games than recorded test games', async () => {
    const {placementId}=await install('IC-4');
    assert.equal((await postService(context,context.adminToken,'IC-4',{gameCounter:150,prizeCounter:20,testGames:3,occurredAt:'2026-05-01T10:00:00Z'})).status,200);
    const before=await snapshot(placementId);
    assert.equal((await patch('IC-4',placementId,{initialGameCounter:149})).statusCode,400);
    assert.deepEqual(await snapshot(placementId),before);
  });

  it('rejects stale previous values and placement IDs belonging to another machine', async () => {
    const {placementId}=await install('IC-5');
    const before=await snapshot(placementId);
    const stale=await patch('IC-5',placementId,{expectedInitialPrizeCounter:14});
    assert.equal(stale.statusCode,409);assert.equal(stale.json().error,'INITIAL_COUNTERS_CHANGED');
    assert.equal((await patch('IC-unknown',placementId)).statusCode,404);
    assert.deepEqual(await snapshot(placementId),before);
  });

  it('rejects a placement closed by a move and preserves its history', async () => {
    const {placementId}=await install('IC-6');
    const other=await context.app.inject({method:'POST',url:'/api/locations',headers:authHeader(context.adminToken),payload:{name:'IC elsewhere',timezone:'Europe/Moscow'}});
    assert.equal((await context.app.inject({method:'POST',url:'/api/machines/IC-6/move',headers:authHeader(context.adminToken),payload:{locationId:other.json().id,movedAt:'2026-06-01T10:00:00Z'}})).statusCode,200);
    const before=await snapshot(placementId);
    assert.equal((await patch('IC-6',placementId)).statusCode,409);
    assert.deepEqual(await snapshot(placementId),before);
  });

  it('requires an administrator and nonnegative integer counters', async () => {
    const {placementId}=await install('IC-7');
    for(const token of [context.technicianToken,context.bossToken])assert.equal((await patch('IC-7',placementId,{},token)).statusCode,403);
    const unauth=await context.app.inject({method:'PATCH',url:'/api/machines/IC-7/initial-counters',payload:{placementId,initialGameCounter:20,initialPrizeCounter:10,expectedInitialGameCounter:100,expectedInitialPrizeCounter:15}});
    assert.equal(unauth.statusCode,401);
    for(const initialGameCounter of [-1,1.5,2147483648])assert.equal((await patch('IC-7',placementId,{initialGameCounter})).statusCode,400);
    assert.equal((await snapshot(placementId)).placement.initial_game_counter,100);
  });

  it('serializes competing corrections so only one matching expectation wins', async () => {
    const {placementId}=await install('IC-8');
    const results=await Promise.all([patch('IC-8',placementId),patch('IC-8',placementId,{initialGameCounter:30})]);
    assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,409]);
    assert.equal((await snapshot(placementId)).audit.filter(a=>a.context?.reason==='initial-counters-correction').length,1);
  });

  it('does not add an audit or rewrite services when nothing changes', async () => {
    const {placementId}=await install('IC-9');
    const before=await snapshot(placementId);
    const result=await patch('IC-9',placementId,{initialGameCounter:100,initialPrizeCounter:15});
    assert.equal(result.statusCode,200);assert.equal(result.json().changed,0);
    assert.deepEqual(await snapshot(placementId),before);
  });
});
