// Scoped repair of an owner-confirmed terminal swap, from frozen provider evidence.
// Run in /app of an API container, private JSON on stdin. No schema/API changes.
// Default preview is READ ONLY; apply requires a verified backup and source digest.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const { pool } = await import(`file://${process.cwd()}/dist/db/pool.js`);
const { importCashless, rematchCashless } = await import(`file://${process.cwd()}/dist/commands/cashless.js`);
const { recalcMachineChain } = await import(`file://${process.cwd()}/dist/domain/counterChain.js`);
const { auditUpdate, SYSTEM_ACTOR } = await import(`file://${process.cwd()}/dist/lib/audit.js`);
const { lockMachines, lockLocationLifecycle } = await import(`file://${process.cwd()}/dist/lib/locks.js`);
const { ownerMonthReport } = await import(`file://${process.cwd()}/dist/domain/ownerMonthReport.js`);
const config = JSON.parse(readFileSync(0, 'utf8'));
const mode = process.env.SITE2_TERMINAL_SWAP_MODE ?? 'preview';
assert(['preview', 'rehearse', 'apply'].includes(mode));
const normalized = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceHash = hash(config.source);
assert.equal(sourceHash, config.sourceHash, 'Frozen source changed');
assert.equal(config.preserveCashType, true);
assert.equal(typeof config.reason, 'string');
assert.equal(config.machines.length, 2);
assert.equal(config.terminals.length, 2);
assert.equal(config.bindingPatches.length, 3);
assert.equal(config.placementPatches.length, 1);
const machines = [...new Set(config.machines)].sort();
assert.equal(machines.length, 2);
const cents = v => {
  assert.match(String(v), /^-?\d+(\.\d{1,2})?$/);
  const [whole, fraction = ''] = String(v).replace(/^-/, '').split('.');
  return (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))) * (String(v).startsWith('-') ? -1n : 1n);
};
const payments = config.source.payments;
assert(payments.length > 0);
assert.equal(new Set(payments.map(p => p.providerTransactionId)).size, payments.length);
for (const payment of payments) {
  assert.equal(payment.paymentType, 'CASHLESS', 'Cash must never be imported as cashless');
  assert(config.terminals.some(t => t.serial === payment.terminalExternalId));
  assert(cents(payment.amount) >= 0n);
  assert(Number.isFinite(+new Date(payment.occurredAt)));
}
assert(config.source.proofs.every(p => p.pagination_exhausted && p.controllerVerified));
const client = await pool.connect();
try {
  await client.query(mode === 'preview' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL SERIALIZABLE');
  await client.query("SET LOCAL lock_timeout='10s'");
  await client.query("SET LOCAL statement_timeout='120s'");
  const db = (await client.query('SELECT current_database() AS name')).rows[0].name;
  if (mode === 'rehearse') assert(db.startsWith('terminal_history_rehearsal'), 'Disposable database required');
  if (mode === 'apply') {
    assert.equal(db, config.expectedDatabase);
    assert.equal(process.env.SITE2_BACKUP_CONFIRMED, '1');
    assert.equal(process.env.SITE2_SOURCE_CONFIRMED, sourceHash);
    assert.equal(process.env.SITE2_PLAN_CONFIRMED, hash(config), 'Reviewed repair plan changed');
    assert.match(process.env.SITE2_BACKUP_SHA256 ?? '', /^[a-f0-9]{64}$/);
  }
  if (mode !== 'preview') {
    for (const id of [...new Set(config.before.placements.map(p => p.location_id))].sort((a,b) => a-b)) await lockLocationLifecycle(client, id);
    for (const t of [...config.terminals].sort((a,b) => a.id-b.id)) await client.query('SELECT id FROM terminals WHERE id=$1 FOR UPDATE', [t.id]);
    await lockMachines(client, machines);
  }
  for (const terminal of config.terminals) {
    const stored = (await client.query('SELECT id,serial,status FROM terminals WHERE id=$1', [terminal.id])).rows[0];
    assert.deepEqual(normalized(stored), terminal, 'Terminal changed');
  }
  const beforeBindings = (await client.query('SELECT * FROM terminal_bindings WHERE machine_number=ANY($1::text[]) ORDER BY id', [machines])).rows;
  const beforePlacements = (await client.query('SELECT * FROM machine_placements WHERE machine_number=ANY($1::text[]) ORDER BY id', [machines])).rows;
  const beforeServices = (await client.query('SELECT * FROM services WHERE machine_number=ANY($1::text[]) ORDER BY id', [machines])).rows;
  assert.deepEqual(normalized(beforeBindings), config.before.bindings, 'Binding history changed');
  assert.deepEqual(normalized((await client.query('SELECT * FROM terminal_bindings WHERE terminal_id=ANY($1::bigint[]) ORDER BY id', [config.terminals.map(t=>t.id)])).rows),config.before.bindings.filter(b=>config.terminals.some(t=>t.id===b.terminal_id)),'Terminal has an unexpected foreign history');
  assert.deepEqual(normalized(beforePlacements), config.before.placements, 'Placement history changed');
  assert.deepEqual(normalized(beforeServices), config.before.services, 'Services changed since preview');
  const collections = (await client.query('SELECT * FROM cash_collections ORDER BY id')).rows;
  const parser = (await client.query("SELECT to_jsonb(p)-'login'-'password' AS settings FROM parser_settings p ORDER BY provider")).rows;
  const stored = (await client.query(`SELECT provider_transaction_id,terminal_external_id,occurred_at,amount,payment_type
    FROM cashless_transactions WHERE provider='ivend' AND provider_transaction_id=ANY($1::text[])`, [payments.map(p => p.providerTransactionId)])).rows;
  const sourceById = new Map(payments.map(p => [p.providerTransactionId, p]));
  for (const row of stored) {
    const source = sourceById.get(row.provider_transaction_id);
    assert.equal(row.terminal_external_id, source.terminalExternalId);
    assert.equal(new Date(row.occurred_at).toISOString(), source.occurredAt);
    assert.equal(cents(row.amount), cents(source.amount));
    assert.equal(row.payment_type, 'CASHLESS');
  }
  const reportBefore = await ownerMonthReport(client, SYSTEM_ACTOR, config.reportMonth);
  if (mode === 'preview') {
    await client.query('COMMIT');
    console.log(JSON.stringify({mode, sourceHash, sourcePayments:payments.length, existing:stored.length,
      missing:payments.length-stored.length, projection:config.expectedAfter, reportBefore}));
  } else {
    const context = {reason:config.reason, sourceHash, planHash:hash(config), preservedClosedOverlaps:config.preservedClosedOverlaps ?? [], backupSha256:process.env.SITE2_BACKUP_SHA256 ?? null};
    for (const patch of config.bindingPatches) {
      const before = beforeBindings.find(r => r.id === patch.id);
      assert(before && machines.includes(before.machine_number));
      assert(Object.keys(patch).every(k => ['id','started_at','ended_at'].includes(k)));
      const after = (await client.query(`UPDATE terminal_bindings SET started_at=$2,ended_at=$3 WHERE id=$1 RETURNING *`,
        [patch.id, patch.started_at ?? before.started_at, patch.ended_at ?? before.ended_at])).rows[0];
      await auditUpdate(client, SYSTEM_ACTOR, 'terminal_binding', before.id, before, after, context);
    }
    for (const patch of config.placementPatches) {
      const before = beforePlacements.find(r => r.id === patch.id);
      assert(before && machines.includes(before.machine_number));
      assert(Object.keys(patch).every(k => ['id','started_at'].includes(k)));
      const after = (await client.query('UPDATE machine_placements SET started_at=$2 WHERE id=$1 RETURNING *', [patch.id,patch.started_at])).rows[0];
      for (const key of Object.keys(before).filter(k => k !== 'started_at')) assert.deepEqual(normalized(after[key]),normalized(before[key]));
      await auditUpdate(client, SYSTEM_ACTOR, 'placement', before.id, before, after, context);
    }
    const overlaps = await client.query(`SELECT a.id AS left_id,b.id AS right_id FROM terminal_bindings a JOIN terminal_bindings b ON a.id<b.id
      AND a.machine_number=b.machine_number AND tstzrange(a.started_at,a.ended_at)&&tstzrange(b.started_at,b.ended_at)
      WHERE a.machine_number=ANY($1::text[])`, [machines]);
    const allowedOverlaps=config.preservedClosedOverlaps ?? [];
    for (const pair of allowedOverlaps) {
      assert.equal(pair.length,2);
      const unchanged=beforeBindings.find(b=>pair.includes(b.id)&&!config.bindingPatches.some(p=>p.id===b.id));
      assert(unchanged?.ended_at,'Only explicitly preserved closed history may overlap');
    }
    assert.deepEqual(overlaps.rows.map(r=>[r.left_id,r.right_id]).sort(),allowedOverlaps.slice().sort(),'Unreviewed machine terminal history overlap');
    const imported = await importCashless(client, SYSTEM_ACTOR, 'ivend', payments);
    const rematchFrom=new Date(Math.min(...payments.map(p=>+new Date(p.occurredAt)))).toISOString();
    for (const terminal of config.terminals) await rematchCashless(client, SYSTEM_ACTOR, {terminalId:terminal.id,from:rematchFrom});
    // Explicitly recalculate both old and new destinations; matcher discovery alone is insufficient.
    for (const machine of machines) await recalcMachineChain(client, machine, SYSTEM_ACTOR, config.reason);
    const afterServices = (await client.query('SELECT * FROM services WHERE machine_number=ANY($1::text[]) ORDER BY id', [machines])).rows;
    assert.equal(afterServices.length,beforeServices.length);
    const allowed = new Set(['updated_at','cash_amount','cashless_amount','is_financial_anomaly']);
    for (let i=0;i<beforeServices.length;i++) {
      const before=beforeServices[i],after=afterServices[i],expected=config.expectedAfter.find(r => r.id===before.id);
      assert(expected);
      for (const key of Object.keys(before).filter(k => !allowed.has(k))) assert.deepEqual(normalized(after[key]),normalized(before[key]),`Unexpected service field ${before.id}/${key}`);
      assert.equal(cents(after.cashless_amount),cents(expected.cashless_amount),`Wrong interval ${before.id}`);
      assert.equal(cents(after.cash_amount),cents(after.revenue)-cents(after.cashless_amount));
    }
    const checks=(await client.query(`SELECT provider_transaction_id,match_status,matched_machine_number,matched_placement_id
      FROM cashless_transactions WHERE provider='ivend' AND provider_transaction_id=ANY($1::text[])`,[payments.map(p => p.providerTransactionId)])).rows;
    assert.equal(checks.length,payments.length);
    for (const row of checks) {
      const expected=config.source.assignments.find(a => a.serial===sourceById.get(row.provider_transaction_id).terminalExternalId);
      assert.equal(row.match_status,'MATCHED');assert.equal(row.matched_machine_number,expected.machine);
      assert.equal(row.matched_placement_id,expected.placementId);
    }
    const mismatch=await client.query(`WITH chain AS (
      SELECT s.*,coalesce(lag(s.occurred_at) OVER(PARTITION BY s.placement_id ORDER BY s.occurred_at,s.id),p.started_at) AS period_start
      FROM services s JOIN machine_placements p ON p.id=s.placement_id WHERE s.machine_number=ANY($1::text[])
      ) SELECT id FROM chain s WHERE cashless_amount<>coalesce((SELECT sum(t.amount) FROM cashless_transactions t
      WHERE t.match_status='MATCHED' AND t.matched_machine_number=s.machine_number AND t.occurred_at>=s.period_start AND t.occurred_at<s.occurred_at),0)`,[machines]);
    assert.equal(mismatch.rowCount,0,'Independent interval sums differ');
    assert.deepEqual((await client.query('SELECT * FROM cash_collections ORDER BY id')).rows,collections,'Collection snapshots changed');
    assert.deepEqual((await client.query("SELECT to_jsonb(p)-'login'-'password' AS settings FROM parser_settings p ORDER BY provider")).rows,parser,'Parser checkpoint/settings changed');
    const reportAfter=await ownerMonthReport(client,SYSTEM_ACTOR,config.reportMonth);
    assert.equal(reportAfter.revenue,reportBefore.revenue,'Counter revenue changed');
    await client.query('COMMIT');
    console.log(JSON.stringify({mode,sourceHash,imported,reportBefore,reportAfter,beforeServices,afterServices,independentIntervalMismatches:0}));
  }
} catch (error) {
  await client.query('ROLLBACK').catch(()=>undefined);console.error(error.message);process.exitCode=1;
} finally {client.release();await pool.end();}
