// Run from /app in the API container. Default: read-only preview.
// Apply requires a verified server-side backup, the reviewed source digest/count/amount,
// and SITE2_APPLY_NOVEMBER_CASHLESS=1. Expected money stays outside Git.
// Scope: November payments before the existing binding of machine 150. No October backfill.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const { pool, withTransaction } = await import(`file://${process.cwd()}/dist/db/pool.js`);
const { importCashless } = await import(`file://${process.cwd()}/dist/commands/cashless.js`);
const { ivendLogin, fetchIvendMachines } = await import(`file://${process.cwd()}/dist/integrations/ivend.js`);
const { SYSTEM_ACTOR, auditUpdate } = await import(`file://${process.cwd()}/dist/lib/audit.js`);
const { lockLocationLifecycle, lockMachines } = await import(`file://${process.cwd()}/dist/lib/locks.js`);

const machine = '150';
const monthStart = new Date('2026-11-01T00:00:00+03:00');
const monthEnd = new Date('2026-12-01T00:00:00+03:00');
const apply = process.env.SITE2_APPLY_NOVEMBER_CASHLESS === '1';
const reason = 'owner_requested_machine150_november_cashless_20261129';
const cents = value => {
  const text = String(value);
  assert.match(text, /^-?\d+(\.\d{1,2})?$/, 'Unexpected money scale');
  const [whole, fraction = ''] = text.replace(/^-/, '').split('.');
  return (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))) * (text.startsWith('-') ? -1n : 1n);
};
const money = value => `${value < 0n ? '-' : ''}${(value < 0n ? -value : value) / 100n}.${String((value < 0n ? -value : value) % 100n).padStart(2, '0')}`;

async function binding(client) {
  const rows = (await client.query(`SELECT b.*,t.serial,p.id AS placement_id,p.started_at AS placement_start
    FROM terminal_bindings b JOIN terminals t ON t.id=b.terminal_id
    JOIN machine_placements p ON p.machine_number=b.machine_number AND p.ended_at IS NULL
    WHERE b.machine_number=$1 AND b.ended_at IS NULL`, [machine])).rows;
  assert.equal(rows.length, 1, 'Expected one active binding and placement');
  return rows[0];
}

async function services(client) {
  return (await client.query(`SELECT id,machine_number,placement_id,service_date,occurred_at,technician_id,
    game_counter,prize_counter,test_games,new_games,new_prizes,price_per_game_snapshot,counter_divisor_applied,
    revenue,toy_cost,revenue_to_cost_ratio,cashless_amount,cash_amount
    FROM services WHERE machine_number=$1 ORDER BY id`, [machine])).rows;
}

async function fetchWindow(token, machineId, until) {
  const all = [];
  const query = `query getSalesByMachine($filter: MachineSalesFilterInput!, $sort: SortInput!, $machineId: Int!, $pagination: PaginationInput!) {
    getSalesByMachine(filter:$filter,sort:$sort,machineId:$machineId,pagination:$pagination) { sales { id type price createdAt } }
  }`;
  for (let page = 0; page < 100; page++) {
    const response = await fetch(process.env.IVEND_GRAPHQL_URL ?? 'https://graphql.ivend.pro/graphql', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ operationName: 'getSalesByMachine', query, variables: {
        machineId, filter: { name: '', type: null, period: { from: monthStart.getTime(), to: until - 1 } },
        sort: { sortField: 'createdAt', sortOrder: 'ASC' }, pagination: { page, pageSize: 200 },
      } }), signal: AbortSignal.timeout(30000),
    });
    assert.ok(response.ok, `iVend HTTP ${response.status}`);
    const body = await response.json();
    assert.ok(!body.errors?.length && Array.isArray(body.data?.getSalesByMachine?.sales), 'Invalid source response');
    const rows = body.data.getSalesByMachine.sales;
    if (!rows.length) {
      assert.equal(new Set(all.map(row => String(row.id))).size, all.length, 'Repeated source IDs');
      return all.filter(row => row.type === 'CASHLESS');
    }
    for (const row of rows) {
      assert.ok(Number.isSafeInteger(row.createdAt) && row.createdAt >= monthStart.getTime() && row.createdAt < until, 'Source outside November extension');
      assert.ok(row.id !== null && row.id !== undefined, 'Missing source ID');
      assert.ok(Number.isFinite(row.price) && row.price >= 0, 'Invalid source amount');
    }
    all.push(...rows);
  }
  throw new Error('Source pagination limit reached');
}

try {
  if (apply) {
    assert.equal(process.env.SITE2_BACKUP_CONFIRMED, '1', 'Verified server-side backup required');
    assert.match(process.env.SITE2_EXPECTED_SOURCE_SHA256 ?? '', /^[a-f0-9]{64}$/, 'Reviewed source digest required');
    assert.ok(Number.isSafeInteger(Number(process.env.SITE2_EXPECTED_SOURCE_COUNT)) && Number(process.env.SITE2_EXPECTED_SOURCE_COUNT) > 0, 'Reviewed count required');
    assert.ok(cents(process.env.SITE2_EXPECTED_SOURCE_AMOUNT ?? '0') > 0n, 'Reviewed amount required');
  }
  const prep = await withTransaction(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const initial = await binding(client);
    const settings = (await client.query("SELECT login,password FROM parser_settings WHERE provider='ivend'")).rows[0];
    assert.ok(settings?.login && settings.password, 'Missing iVend configuration');
    return { initial, settings };
  });
  const initialStart = new Date(prep.initial.started_at).getTime();
  assert.ok(initialStart > monthStart.getTime() && initialStart < monthEnd.getTime(), 'Binding is outside the reviewed November extension');
  const login = await ivendLogin(prep.settings.login, prep.settings.password);
  assert.ok(login.ok && login.token, 'iVend authentication failed');
  const inventory = await fetchIvendMachines(login.token);
  const sources = [...new Map(inventory.machines.filter(row => row.terminalUid === prep.initial.serial).map(row => [row.machineId, row])).values()];
  assert.equal(sources.length, 1, 'Terminal must identify one provider machine');
  const source = sources[0];
  const sales = (await fetchWindow(login.token, source.machineId, initialStart)).sort((a,b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)));
  assert.ok(sales.length > 0, 'No earlier November payments; refusing to widen history');
  const sourceAmount = sales.reduce((sum, row) => sum + cents(row.price), 0n);
  const sourceDigest = createHash('sha256').update(JSON.stringify(sales.map(row => [String(row.id), row.createdAt, money(cents(row.price))]))).digest('hex');
  const startedAt = new Date(sales[0].createdAt).toISOString();
  assert.ok(new Date(startedAt) >= new Date(prep.initial.placement_start), 'Payment predates installation');
  if (apply) {
    assert.equal(sales.length, Number(process.env.SITE2_EXPECTED_SOURCE_COUNT), 'Source count changed since review');
    assert.equal(sourceAmount, cents(process.env.SITE2_EXPECTED_SOURCE_AMOUNT), 'Source amount changed since review');
    assert.equal(sourceDigest, process.env.SITE2_EXPECTED_SOURCE_SHA256, 'Source rows changed since review');
  }
  const ids = sales.map(row => String(row.id));
  const payments = sales.map(row => ({ providerTransactionId: String(row.id), terminalExternalId: prep.initial.serial,
    occurredAt: new Date(row.createdAt).toISOString(), amount: row.price, paymentType: 'CASHLESS',
    raw: { machineId: source.machineId, machineName: source.name } }));
  const result = await withTransaction(async client => {
    if (!apply) await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL lock_timeout='10s'");
    await client.query("SET LOCAL statement_timeout='60s'");
    if (apply) {
      await lockLocationLifecycle(client, Number(prep.initial.location_id));
      await client.query('SELECT id FROM terminals WHERE id=$1 FOR UPDATE', [prep.initial.terminal_id]);
      await lockMachines(client, [machine]);
      await client.query('SELECT id FROM machine_placements WHERE id=$1 FOR UPDATE', [prep.initial.placement_id]);
    }
    assert.deepEqual(await binding(client), prep.initial, 'Binding or placement changed during fetch');
    const history = (await client.query('SELECT * FROM terminal_bindings WHERE terminal_id=$1', [prep.initial.terminal_id])).rows;
    assert.equal(history.length, 1, 'Other terminal history requires separate review');
    const overlaps = await client.query(`SELECT 1 FROM terminal_bindings WHERE machine_number=$1 AND terminal_id<>$2
      AND tstzrange(started_at,ended_at) && tstzrange($3::timestamptz,NULL) LIMIT 1`, [machine, prep.initial.terminal_id, startedAt]);
    assert.equal(overlaps.rowCount, 0, 'Another terminal covers the proposed period');
    const existing = await client.query("SELECT id FROM cashless_transactions WHERE provider='ivend' AND provider_transaction_id=ANY($1::text[])", [ids]);
    assert.equal(existing.rowCount, 0, 'Some reviewed payments already exist; do not credit them twice');
    const conflicts = await client.query(`SELECT 1 FROM cashless_transactions WHERE terminal_external_id=$1
      AND occurred_at>=$2 AND occurred_at<$3 AND matched_machine_number IS NOT NULL AND matched_machine_number<>$4 LIMIT 1`,
    [prep.initial.serial, startedAt, prep.initial.started_at, machine]);
    assert.equal(conflicts.rowCount, 0, 'Extension contains another machine payments');
    const before = await services(client);
    const closing = before.filter(row => Number(row.placement_id) === Number(prep.initial.placement_id));
    const expectedClosed = sales.filter(payment => closing.some(row => new Date(row.occurred_at).getTime() > payment.createdAt))
      .reduce((sum, row) => sum + cents(row.price), 0n);
    const plan = { machine, mode: apply ? 'committed' : 'preview', sourceCount: sales.length, sourceAmount: money(sourceAmount), sourceSha256: sourceDigest,
      oldBindingFrom: prep.initial.started_at, newBindingFrom: startedAt, lastPaymentAt: payments.at(-1).occurredAt,
      closedServiceCashlessIncrease: money(expectedClosed), pendingNextServiceAmount: money(sourceAmount - expectedClosed),
      latestServiceAt: closing.length ? new Date(Math.max(...closing.map(row => new Date(row.occurred_at).getTime()))).toISOString() : null };
    if (!apply) return plan;
    const updated = (await client.query('UPDATE terminal_bindings SET started_at=$2 WHERE id=$1 RETURNING *', [prep.initial.id, startedAt])).rows[0];
    await auditUpdate(client, SYSTEM_ACTOR, 'terminal_binding', prep.initial.id, history[0], updated, { reason });
    const imported = await importCashless(client, SYSTEM_ACTOR, 'ivend', payments);
    assert.equal(imported.inserted, sales.length, 'Not all reviewed rows were inserted');
    const stored = (await client.query(`SELECT provider_transaction_id,terminal_external_id,occurred_at,amount,match_status,matched_machine_number,matched_placement_id
      FROM cashless_transactions WHERE provider='ivend' AND provider_transaction_id=ANY($1::text[])`, [ids])).rows;
    assert.equal(stored.length, sales.length);
    const sourceById = new Map(payments.map(row => [row.providerTransactionId, row]));
    for (const row of stored) {
      const expected = sourceById.get(row.provider_transaction_id);
      assert.equal(row.terminal_external_id, prep.initial.serial);
      assert.equal(new Date(row.occurred_at).toISOString(), expected.occurredAt);
      assert.equal(cents(row.amount), cents(expected.amount));
      assert.equal(row.match_status, 'MATCHED');
      assert.equal(row.matched_machine_number, machine);
      assert.equal(Number(row.matched_placement_id), Number(prep.initial.placement_id));
    }
    const after = await services(client);
    assert.equal(before.length, after.length);
    let increase = 0n;
    const changes = [];
    for (let i = 0; i < before.length; i++) {
      const old = before[i], next = after[i];
      for (const key of Object.keys(old).filter(key => !['cashless_amount','cash_amount'].includes(key))) assert.equal(String(next[key]), String(old[key]), `Unexpected service change: ${key}`);
      const delta = cents(next.cashless_amount) - cents(old.cashless_amount);
      assert.equal(cents(next.cash_amount) - cents(old.cash_amount), -delta, 'Cash conservation failed');
      increase += delta;
      if (delta) changes.push({ serviceId: old.id, serviceDate: old.service_date, cashlessIncrease: money(delta), cashDecrease: money(-delta) });
    }
    assert.equal(increase, expectedClosed, 'Reviewed money was not correctly assigned to closed service intervals');
    const mismatch = await client.query(`WITH chain AS (
      SELECT s.*,COALESCE(lag(s.occurred_at) OVER(PARTITION BY s.placement_id ORDER BY s.occurred_at,s.id),p.started_at) AS period_start
      FROM services s JOIN machine_placements p ON p.id=s.placement_id WHERE s.machine_number=$1
    ) SELECT c.id FROM chain c WHERE c.cashless_amount<>COALESCE((SELECT SUM(t.amount) FROM cashless_transactions t
      WHERE t.match_status='MATCHED' AND t.matched_machine_number=c.machine_number AND t.occurred_at>=c.period_start AND t.occurred_at<c.occurred_at),0)`, [machine]);
    assert.equal(mismatch.rowCount, 0, 'Independent interval verification failed');
    return { ...plan, inserted: imported.inserted, matched: stored.length, changes, parserCheckpointWritten: false };
  });
  console.log(JSON.stringify(result));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
