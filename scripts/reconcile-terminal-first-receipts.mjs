// Run in the API container from /app. Private JSON on stdin contains source,
// targets and the expected binding/placement state; never commit that JSON.
// Default: read-only preview. Rehearsal commits only to a disposable database.
// Apply requires an independently verified backup and explicit environment flags.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const { pool } = await import(`file://${process.cwd()}/dist/db/pool.js`);
const { importCashless, rematchCashless } = await import(`file://${process.cwd()}/dist/commands/cashless.js`);
const { recalcMachineChain } = await import(`file://${process.cwd()}/dist/domain/counterChain.js`);
const { ownerMonthReport } = await import(`file://${process.cwd()}/dist/domain/ownerMonthReport.js`);
const { collectionOverview } = await import(`file://${process.cwd()}/dist/commands/cashCollections.js`);
const { SYSTEM_ACTOR, auditUpdate } = await import(`file://${process.cwd()}/dist/lib/audit.js`);
const { lockMachines, lockLocationLifecycle } = await import(`file://${process.cwd()}/dist/lib/locks.js`);

const config = JSON.parse(readFileSync(0, 'utf8'));
const mode = process.env.SITE2_TERMINAL_HISTORY_MODE ?? 'preview';
assert(['preview', 'rehearse', 'apply'].includes(mode), 'Unknown mode');
assert.equal(config.preserveCashType, true, 'Cash receipts must remain cash');
assert.equal(typeof config.reason, 'string');
assert(Array.isArray(config.targets) && config.targets.length > 0);
const sourceHash = createHash('sha256').update(JSON.stringify(config.source)).digest('hex');
assert.equal(sourceHash, config.sourceHash, 'Frozen provider evidence differs');
const money = value => {
  const text = String(value);
  assert.match(text, /^-?\d+(\.\d{1,2})?$/, 'Invalid money scale');
  const [whole, fraction = ''] = text.replace(/^-/, '').split('.');
  return (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))) * (text.startsWith('-') ? -1n : 1n);
};
const amount = value => `${value < 0n ? '-' : ''}${(value < 0n ? -value : value) / 100n}.${String((value < 0n ? -value : value) % 100n).padStart(2, '0')}`;
const normalized = value => JSON.parse(JSON.stringify(value));
const at = value => new Date(value).getTime();
const bindingFields = ['id', 'terminal_id', 'machine_number', 'location_id', 'started_at', 'ended_at'];
const placementFields = ['id', 'machine_number', 'location_id', 'started_at', 'ended_at', 'initial_game_counter', 'initial_prize_counter', 'address'];
function sameFields(actual, expected, fields) {
  assert(actual && expected, 'Missing expected row');
  for (const key of fields) assert.deepEqual(normalized(actual[key]), normalized(expected[key]), `Changed ${key}`);
}
const plans = config.targets.map(target => {
  assert(['installation', 'bindingOnly'].includes(target.action));
  const source = config.source.targets.find(row => row.serial === target.serial);
  assert(source?.source && source.pagination_exhausted, 'Incomplete provider evidence');
  assert.equal(source.source.controller.uid, target.serial);
  const prefix = config.source.prefixProof.at(-1);
  assert(prefix?.pagination_exhausted && prefix.targetIds.length === 0, 'Earlier source history not checked');
  assert(at(config.source.historyFrom) <= Math.min(...source.sales.map(row => row.createdAt)), 'Invalid history lower bound');
  if (!source.sales.length) return { ...target, source, skip: true, payments: [] };
  const firstAt = new Date(Math.min(...source.sales.map(row => row.createdAt))).toISOString();
  const payments = source.sales.filter(row => row.type === 'CASHLESS').map(row => ({
    providerTransactionId: String(row.id), terminalExternalId: target.serial,
    occurredAt: new Date(row.createdAt).toISOString(), amount: String(row.price), paymentType: 'CASHLESS',
    raw: { machineId: source.source.id, machineName: source.source.name },
  }));
  for (const row of source.sales) {
    assert(Number.isSafeInteger(row.createdAt) && row.createdAt <= at(config.source.until));
    money(row.price);
    assert(['CASH', 'CASHLESS'].includes(row.type), 'Unknown receipt type requires review');
  }
  return { ...target, source, firstAt, payments, skip: false };
});
assert.equal(new Set(plans.map(row => row.terminalId)).size, plans.length, 'Duplicate target terminal');
assert.equal(new Set(plans.map(row => row.machineNumber)).size, plans.length, 'Duplicate target machine');
const paymentIds = plans.flatMap(plan => plan.payments.map(row => row.providerTransactionId));
assert.equal(new Set(paymentIds).size, paymentIds.length, 'Provider IDs overlap');
const activePlans = plans.filter(plan => !plan.skip);
const machines = activePlans.map(plan => plan.machineNumber).sort();

async function services(client) {
  return (await client.query('SELECT * FROM services WHERE machine_number=ANY($1::text[]) ORDER BY id', [machines])).rows;
}
function checkServices(before, after) {
  assert.equal(after.length, before.length, 'Service history changed');
  const allowed = new Set(['updated_at', 'cashless_amount', 'cash_amount', 'is_financial_anomaly']);
  for (let index = 0; index < before.length; index++) {
    for (const key of Object.keys(before[index]).filter(key => !allowed.has(key))) {
      assert.deepEqual(normalized(after[index][key]), normalized(before[index][key]), `Unexpected service change ${before[index].id}/${key}`);
    }
    assert.equal(money(after[index].cash_amount), money(after[index].revenue) - money(after[index].cashless_amount));
  }
}

const client = await pool.connect();
try {
  await client.query(mode === 'preview' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL SERIALIZABLE');
  await client.query("SET LOCAL lock_timeout='10s'");
  await client.query("SET LOCAL statement_timeout='120s'");
  const database = (await client.query('SELECT current_database() AS name')).rows[0].name;
  if (mode === 'rehearse') assert(database.startsWith('terminal_history_rehearsal'), 'Rehearsal requires a disposable database');
  if (mode === 'apply') {
    assert.equal(database, config.expectedDatabase, 'Unexpected target database');
    assert.equal(process.env.SITE2_BACKUP_CONFIRMED, '1', 'Verified backup required');
    assert.equal(process.env.SITE2_SOURCE_CONFIRMED, sourceHash, 'Reviewed source hash required');
  }
  if (mode !== 'preview') {
    for (const id of [...new Set(activePlans.map(plan => plan.placement.location_id))].sort((a, b) => a - b)) await lockLocationLifecycle(client, id);
    const ids = [...new Set(activePlans.flatMap(plan => [plan.terminalId, ...(plan.previousBinding ? [plan.previousBinding.terminal_id] : [])]))].sort((a, b) => a - b);
    for (const id of ids) await client.query('SELECT id FROM terminals WHERE id=$1 FOR UPDATE', [id]);
    await lockMachines(client, machines);
  }
  const beforeServices = await services(client);
  const beforeCollections = (await client.query('SELECT * FROM cash_collections ORDER BY id')).rows;
  const reportBefore = await ownerMonthReport(client, SYSTEM_ACTOR, config.reportMonth);
  const cashBefore = await collectionOverview(client, SYSTEM_ACTOR);
  const previews = [];
  for (const plan of activePlans) {
    const terminal = (await client.query('SELECT id,serial,status FROM terminals WHERE id=$1', [plan.terminalId])).rows[0];
    assert.equal(terminal?.serial, plan.serial, 'Terminal serial changed');
    assert.equal(terminal.status, 'INSTALLED');
    const history = (await client.query('SELECT * FROM terminal_bindings WHERE terminal_id=$1 ORDER BY id', [plan.terminalId])).rows;
    assert.equal(history.length, 1, 'Target terminal has another history');
    sameFields(history[0], plan.binding, bindingFields);
    assert.equal(history[0].machine_number, plan.machineNumber);
    assert.equal(history[0].ended_at, null, 'Expected open binding');
    const placement = (await client.query('SELECT * FROM machine_placements WHERE id=$1', [plan.placement.id])).rows[0];
    sameFields(placement, plan.placement, placementFields);
    assert.equal(placement.machine_number, plan.machineNumber);
    assert.equal(placement.ended_at, null, 'Expected open placement');
    const newPlacementStart = plan.action === 'installation' ? plan.firstAt : new Date(placement.started_at).toISOString();
    assert(at(newPlacementStart) <= at(plan.firstAt), 'Receipts predate preserved placement');
    const outside = await client.query('SELECT id FROM services WHERE placement_id=$1 AND occurred_at<$2', [placement.id, newPlacementStart]);
    assert.equal(outside.rowCount, 0, 'New installation date excludes existing services');
    const otherPlacements = await client.query(`SELECT id FROM machine_placements WHERE machine_number=$1 AND id<>$2
      AND tstzrange(started_at,ended_at) && tstzrange($3::timestamptz,NULL)`, [plan.machineNumber, placement.id, newPlacementStart]);
    assert.equal(otherPlacements.rowCount, 0, 'Installation overlaps another placement');
    const otherBindings = (await client.query('SELECT * FROM terminal_bindings WHERE machine_number=$1 AND terminal_id<>$2', [plan.machineNumber, plan.terminalId])).rows;
    for (const other of otherBindings) {
      let end = other.ended_at;
      if (plan.previousBinding?.id === other.id) {
        sameFields(other, plan.previousBinding, bindingFields);
        assert(at(other.started_at) < at(plan.firstAt) && other.ended_at && at(plan.firstAt) <= at(other.ended_at));
        const proof = plan.previousNoSales;
        assert(proof?.pagination_exhausted && proof.count === 0 && at(proof.from) === at(plan.firstAt) && at(proof.until) === at(other.ended_at), 'Previous terminal source window not verified');
        const old = await client.query(`SELECT 1 FROM cashless_transactions WHERE terminal_external_id=$1
          AND occurred_at >= $2 AND occurred_at < $3 LIMIT 1`, [plan.previousSerial, plan.firstAt, other.ended_at]);
        assert.equal(old.rowCount, 0, 'Previous terminal has payments in the shortened interval');
        end = plan.firstAt;
      }
      assert(end && at(end) <= at(plan.firstAt), 'Another terminal overlaps the new binding');
    }
    const foreign = await client.query(`SELECT 1 FROM cashless_transactions WHERE terminal_external_id=$1
      AND matched_machine_number IS NOT NULL AND matched_machine_number<>$2 LIMIT 1`, [plan.serial, plan.machineNumber]);
    assert.equal(foreign.rowCount, 0, 'Terminal receipts belong to another machine');
    const existing = (await client.query(`SELECT provider_transaction_id,terminal_external_id,occurred_at,amount
      FROM cashless_transactions WHERE provider='ivend' AND provider_transaction_id=ANY($1::text[])`, [plan.payments.map(row => row.providerTransactionId)])).rows;
    const byId = new Map(existing.map(row => [row.provider_transaction_id, row]));
    const sourceIds = new Set(plan.payments.map(row => row.providerTransactionId));
    const allStored = (await client.query(`SELECT provider_transaction_id FROM cashless_transactions
      WHERE provider='ivend' AND terminal_external_id=$1`, [plan.serial])).rows;
    for (const row of allStored) assert(sourceIds.has(row.provider_transaction_id), 'Stored terminal receipt is absent from reviewed source history');
    for (const payment of plan.payments) {
      const old = byId.get(payment.providerTransactionId);
      if (!old) continue;
      assert.equal(old.terminal_external_id, plan.serial, 'Existing provider ID belongs to another terminal');
      assert.equal(new Date(old.occurred_at).toISOString(), payment.occurredAt, 'Existing receipt time differs');
      assert.equal(money(old.amount), money(payment.amount), 'Existing receipt amount differs');
    }
    previews.push({ serial: plan.serial, machineNumber: plan.machineNumber, firstAt: plan.firstAt,
      installationBefore: placement.started_at, installationAfter: newPlacementStart,
      bindingBefore: history[0].started_at, bindingAfter: plan.firstAt,
      cashlessCount: plan.payments.length, cashlessAmount: amount(plan.payments.reduce((sum, row) => sum + money(row.amount), 0n)),
      missingCount: plan.payments.length - existing.length,
      missingAmount: amount(plan.payments.filter(row => !byId.has(row.providerTransactionId)).reduce((sum, row) => sum + money(row.amount), 0n)),
      cashReceiptCount: plan.source.sales.filter(row => row.type === 'CASH').length,
      cashReceiptAmount: amount(plan.source.sales.filter(row => row.type === 'CASH').reduce((sum, row) => sum + money(row.price), 0n)) });
  }
  if (mode === 'preview') {
    await client.query('COMMIT');
    console.log(JSON.stringify({ mode, sourceHash, plans: previews, skipped: plans.filter(plan => plan.skip).map(plan => ({ serial: plan.serial, reason: 'no provider receipts' })) }));
  } else {
    for (const plan of activePlans) {
      if (plan.previousBinding) {
        const after = (await client.query('UPDATE terminal_bindings SET ended_at=$2 WHERE id=$1 RETURNING *', [plan.previousBinding.id, plan.firstAt])).rows[0];
        await auditUpdate(client, SYSTEM_ACTOR, 'terminal_binding', after.id, plan.previousBinding, after, { reason: config.reason, sourceHash });
      }
      if (plan.action === 'installation' && at(plan.placement.started_at) !== at(plan.firstAt)) {
        const after = (await client.query('UPDATE machine_placements SET started_at=$2 WHERE id=$1 RETURNING *', [plan.placement.id, plan.firstAt])).rows[0];
        await auditUpdate(client, SYSTEM_ACTOR, 'placement', after.id, plan.placement, after, { reason: config.reason, sourceHash });
      }
      if (at(plan.binding.started_at) !== at(plan.firstAt)) {
        const after = (await client.query('UPDATE terminal_bindings SET started_at=$2 WHERE id=$1 RETURNING *', [plan.binding.id, plan.firstAt])).rows[0];
        await auditUpdate(client, SYSTEM_ACTOR, 'terminal_binding', after.id, plan.binding, after, { reason: config.reason, sourceHash });
      }
    }
    const imports = [];
    for (const plan of activePlans) {
      const imported = await importCashless(client, SYSTEM_ACTOR, 'ivend', plan.payments);
      const rematched = await rematchCashless(client, SYSTEM_ACTOR, { terminalId: plan.terminalId });
      await recalcMachineChain(client, plan.machineNumber, SYSTEM_ACTOR, config.reason);
      imports.push({ serial: plan.serial, ...imported, rematched: rematched.processed });
      const stored = (await client.query(`SELECT provider_transaction_id,match_status,matched_machine_number,matched_placement_id
        FROM cashless_transactions WHERE provider='ivend' AND provider_transaction_id=ANY($1::text[])`, [plan.payments.map(row => row.providerTransactionId)])).rows;
      assert.equal(stored.length, plan.payments.length, 'Not all source cashless receipts saved');
      for (const row of stored) {
        assert.equal(row.match_status, 'MATCHED');
        assert.equal(row.matched_machine_number, plan.machineNumber);
        assert.equal(row.matched_placement_id, plan.placement.id);
      }
      const cashIds = plan.source.sales.filter(row => row.type === 'CASH').map(row => String(row.id));
      const cashImported = await client.query(`SELECT 1 FROM cashless_transactions WHERE provider='ivend'
        AND provider_transaction_id=ANY($1::text[]) LIMIT 1`, [cashIds]);
      assert.equal(cashImported.rowCount, 0, 'Cash receipts were incorrectly imported as cashless');
    }
    const afterServices = await services(client);
    checkServices(beforeServices, afterServices);
    assert.deepEqual((await client.query('SELECT * FROM cash_collections ORDER BY id')).rows, beforeCollections, 'Collection snapshots changed');
    const mismatch = await client.query(`WITH chain AS (
      SELECT s.*,coalesce(lag(s.occurred_at) OVER(PARTITION BY s.placement_id ORDER BY s.occurred_at,s.id),p.started_at) AS period_start
      FROM services s JOIN machine_placements p ON p.id=s.placement_id WHERE s.machine_number=ANY($1::text[])
    ) SELECT id FROM chain s WHERE cashless_amount<>coalesce((SELECT sum(t.amount) FROM cashless_transactions t
      WHERE t.match_status='MATCHED' AND t.matched_machine_number=s.machine_number
        AND t.occurred_at>=s.period_start AND t.occurred_at<s.occurred_at),0)`, [machines]);
    assert.equal(mismatch.rowCount, 0, 'Independent service sum differs');
    const reportAfter = await ownerMonthReport(client, SYSTEM_ACTOR, config.reportMonth);
    assert.equal(reportAfter.revenue, reportBefore.revenue, 'Counter revenue changed');
    const result = { mode, sourceHash, plans: previews, imports,
      skipped: plans.filter(plan => plan.skip).map(plan => ({ serial: plan.serial, reason: 'no provider receipts' })),
      reportBefore, reportAfter, cashBefore, cashAfter: await collectionOverview(client, SYSTEM_ACTOR),
      beforeServices, afterServices,
      anomalies: afterServices.filter(row => money(row.cash_amount) < 0n).map(row => ({ id: row.id, machine: row.machine_number, cash: row.cash_amount })) };
    await client.query('COMMIT');
    console.log(JSON.stringify(result));
  }
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  console.error(error.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
