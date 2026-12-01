// Run in /app of the API container with SITE2_TEST_ALLOCATION_RUN=1.
// Preview is read-only. Apply needs a reviewed digest and verified server-side backup.
// Month, amount, operation marker and all personal data are runtime inputs, never source.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const cents = value => {
  assert.match(String(value), /^-?\d+(\.\d{1,2})?$/, 'Invalid money');
  const [whole, fraction = ''] = String(value).replace(/^-/, '').split('.');
  return (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))) * (String(value).startsWith('-') ? -1n : 1n);
};
export const money = n => `${n < 0n ? '-' : ''}${(n < 0n ? -n : n) / 100n}.${String((n < 0n ? -n : n) % 100n).padStart(2, '0')}`;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const games4 = value => {
  assert.match(String(value), /^\d+(\.\d{1,4})?$/, 'Invalid game count');
  const [whole, fraction = ''] = String(value).split('.');
  return BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, '0'));
};

// Hamilton apportionment by all monthly visits, then even rounds over visits at the
// common minimum price. This preserves integer tests and the exact monetary total.
// Only cash-positive capacity is used; existing tests are added to, never replaced.
export function allocate(rows, amount, tag, month) {
  assert.match(month, /^\d{4}-(0[1-9]|1[0-2])$/);
  assert.match(tag, /^[a-z0-9][a-z0-9_-]{5,79}$/);
  assert.ok(amount > 0n && rows.length > 0, 'Positive amount and monthly services required');
  assert.equal(new Set(rows.map(r => r.id)).size, rows.length, 'Duplicate services');
  assert.ok(rows.every(r => r.technician_id && r.service_date.startsWith(`${month}-`)), 'Invalid scope');
  assert.ok(rows.every(r => !String(r.notes ?? '').includes(`[${tag}]`)), 'Operation already applied');
  const prices = rows.map(r => cents(r.price_per_game_snapshot)).filter(n => n > 0n);
  assert.ok(prices.length, 'No positive price');
  const unit = prices.reduce((a, b) => a < b ? a : b);
  assert.equal(amount % unit, 0n, 'Amount is not divisible by the common game price');
  const groups = new Map();
  for (const r of rows) {
    assert.ok(Number.isSafeInteger(r.id) && Number.isSafeInteger(r.technician_id));
    assert.ok(Number.isSafeInteger(r.test_games) && r.test_games >= 0);
    let g = groups.get(r.technician_id);
    if (!g) groups.set(r.technician_id, g = { technicianId: r.technician_id, visits: 0, candidates: [] });
    g.visits++;
    if (cents(r.price_per_game_snapshot) !== unit || cents(r.cash_amount) < unit) continue;
    const cashCapacity = cents(r.cash_amount) / unit;
    const gameCapacity = games4(r.new_games) / 10000n;
    const capacity = cashCapacity < gameCapacity ? cashCapacity : gameCapacity;
    if (capacity > 0n) g.candidates.push({ row: r, capacity, added: 0n });
  }
  const units = amount / unit, visits = BigInt(rows.length);
  const ordered = [...groups.values()].sort((a, b) => a.technicianId - b.technicianId);
  for (const g of ordered) {
    g.quota = units * BigInt(g.visits) / visits;
    g.remainder = units * BigInt(g.visits) % visits;
  }
  let remainder = units - ordered.reduce((n, g) => n + g.quota, 0n);
  for (const g of [...ordered].sort((a, b) => a.remainder === b.remainder ? a.technicianId - b.technicianId : a.remainder > b.remainder ? -1 : 1)) {
    if (remainder === 0n) break;
    g.quota++; remainder--;
  }
  const changes = [], technicians = [];
  for (const g of ordered) {
    assert.ok(g.quota > 0n, 'Amount too small to allocate to every technician');
    assert.ok(g.candidates.reduce((n, c) => n + c.capacity, 0n) >= g.quota, 'Insufficient common-price cash capacity for a technician');
    g.candidates.sort((a, b) => a.row.service_date.localeCompare(b.row.service_date) || a.row.id - b.row.id);
    let left = g.quota;
    while (left > 0n) for (const c of g.candidates) {
      if (left === 0n) break;
      if (c.added < c.capacity) { c.added++; left--; }
    }
    for (const c of g.candidates.filter(c => c.added > 0n)) {
      const addedTests = Number(c.added), newTests = c.row.test_games + addedTests;
      assert.ok(Number.isSafeInteger(newTests) && newTests <= 2147483647, 'Test count overflow');
      const amount = money(c.added * unit);
      const note = `[${tag}] По решению владельца: условное распределение пропущенных тестовых игр при проверке привязок терминалов за ${month}; +${addedTests} игр по ${money(unit)} ₽ = ${amount} ₽. Точная привязка к обслуживанию неизвестна. Доля техника пропорциональна числу обслуживаний; внутри доли распределено равномерно по записям с ценой ${money(unit)} ₽.`;
      changes.push({ serviceId: c.row.id, technicianId: g.technicianId, machine: c.row.machine_number,
        date: c.row.service_date, addedTests, oldTests: c.row.test_games, newTests, amount,
        oldNotes: c.row.notes ?? '', newNotes: [c.row.notes, note].filter(Boolean).join('\n') });
    }
    technicians.push({ technicianId: g.technicianId, visits: g.visits, addedTests: Number(g.quota), amount: money(g.quota * unit) });
  }
  assert.equal(changes.reduce((n, c) => n + cents(c.amount), 0n), amount);
  return { month, tag, amount: money(amount), gamePrice: money(unit), technicians, changes };
}

async function main() {
  const { pool } = await import(`file://${process.cwd()}/dist/db/pool.js`);
  const { recalcMachineChain } = await import(`file://${process.cwd()}/dist/domain/counterChain.js`);
  const { lockMachines } = await import(`file://${process.cwd()}/dist/lib/locks.js`);
  const { SYSTEM_ACTOR, auditUpdate } = await import(`file://${process.cwd()}/dist/lib/audit.js`);
  const mode = process.env.SITE2_TEST_ALLOCATION_MODE ?? 'preview';
  assert.ok(['preview', 'apply', 'rehearse'].includes(mode));
  const month = process.env.SITE2_TEST_ALLOCATION_MONTH ?? '';
  const tag = process.env.SITE2_TEST_ALLOCATION_TAG ?? '';
  assert.match(month, /^\d{4}-(0[1-9]|1[0-2])$/);
  const amount = cents(process.env.SITE2_TEST_ALLOCATION_AMOUNT ?? '0');
  const apply = mode === 'apply';
  // Rehearsal is permitted only on an isolated restored clone, never on a live API DB.
  if (mode === 'rehearse') assert.equal(process.env.SITE2_ISOLATED_RESTORE_CONFIRMED, '1');
  if (apply) {
    assert.equal(process.env.SITE2_BACKUP_CONFIRMED, '1');
    assert.match(process.env.SITE2_EXPECTED_ALLOCATION_SHA256 ?? '', /^[a-f0-9]{64}$/);
  }
  const client = await pool.connect();
  try {
    await client.query(`BEGIN ISOLATION LEVEL SERIALIZABLE ${mode === 'preview' ? 'READ ONLY' : ''}`);
    await client.query("SET LOCAL lock_timeout='10s'");
    await client.query("SET LOCAL statement_timeout='60s'");
    const rows = (await client.query(`SELECT * FROM services WHERE service_date >= $1::date
      AND service_date < $1::date + interval '1 month' ORDER BY id`, [`${month}-01`])).rows;
    const machines = [...new Set(rows.map(r => r.machine_number))].sort();
    if (mode !== 'preview') await lockMachines(client, machines);
    const before = (await client.query('SELECT * FROM services WHERE machine_number=ANY($1::text[]) ORDER BY id', [machines])).rows;
    const collections = (await client.query('SELECT * FROM cash_collections ORDER BY id')).rows;
    const expenses = (await client.query('SELECT * FROM business_expenses ORDER BY id')).rows;
    const staff = (await client.query('SELECT id,full_name,role,is_field_technician FROM staff ORDER BY id')).rows;
    // Historical records without an attributed technician stay untouched.
    const attributed = rows.filter(r => r.technician_id !== null);
    for (const r of attributed) assert.ok(staff.some(s => s.id === r.technician_id && s.role === 'TECHNICIAN' && s.is_field_technician), 'Unexpected monthly service author');
    const plan = allocate(attributed, amount, tag, month);
    const digest = hash({ plan, before, collections, expenses, staff });
    if (apply) assert.equal(digest, process.env.SITE2_EXPECTED_ALLOCATION_SHA256, 'Source changed since reviewed preview');
    const report = { mode, sourceDigest: digest, ...plan, unattributedServicesExcluded: rows.length - attributed.length,
      technicians: plan.technicians.map(t => ({ ...t, name: staff.find(s => s.id === t.technicianId).full_name })) };
    if (mode === 'preview') {
      await client.query('ROLLBACK');
      console.log(JSON.stringify(report));
      return;
    }
    const changes = new Map(plan.changes.map(c => [c.serviceId, c]));
    const beforeById = new Map(before.map(r => [r.id, r]));
    for (const c of plan.changes) {
      const changed = await client.query('UPDATE services SET test_games=$2,notes=$3 WHERE id=$1 AND test_games=$4 AND notes IS NOT DISTINCT FROM $5 RETURNING id',
        [c.serviceId, c.newTests, c.newNotes, c.oldTests, beforeById.get(c.serviceId).notes]);
      assert.equal(changed.rowCount, 1, 'Service changed during allocation');
    }
    const affectedMachines = [...new Set(plan.changes.map(c => c.machine))].sort();
    for (const machine of affectedMachines) await recalcMachineChain(client, machine, SYSTEM_ACTOR, tag);
    const after = (await client.query('SELECT * FROM services WHERE machine_number=ANY($1::text[]) ORDER BY id', [machines])).rows;
    assert.equal(after.length, before.length, 'Service scope changed');
    let revenueDelta = 0n, cashDelta = 0n;
    for (const r of after) {
      const old = beforeById.get(r.id), c = changes.get(r.id);
      assert.ok(old, 'Unexpected service');
      const allowed = new Set(['updated_at', ...(c ? ['test_games', 'notes', 'new_games', 'revenue', 'cash_amount', 'revenue_to_cost_ratio'] : [])]);
      for (const k of Object.keys(old)) if (!allowed.has(k)) assert.equal(JSON.stringify(r[k]), JSON.stringify(old[k]), `Unexpected change ${r.id}.${k}`);
      if (c) {
        assert.equal(r.test_games, c.newTests); assert.equal(r.notes, c.newNotes);
        assert.equal(games4(old.new_games) - games4(r.new_games), BigInt(c.addedTests) * 10000n);
        assert.equal(cents(old.revenue) - cents(r.revenue), cents(c.amount));
        assert.equal(cents(old.cash_amount) - cents(r.cash_amount), cents(c.amount));
        assert.ok(cents(r.cash_amount) >= 0n, 'Allocation created negative cash');
        await auditUpdate(client, SYSTEM_ACTOR, 'service', r.id, old, r, {
          reason: tag, kind: 'owner_approved_estimated_test_allocation', month,
          additionalTestGames: c.addedTests, amount: c.amount, allocationMethod: 'monthly_service_count_then_even_common_price_visits',
          exactServiceAttributionKnown: false,
        });
      }
      revenueDelta += cents(old.revenue) - cents(r.revenue);
      cashDelta += cents(old.cash_amount) - cents(r.cash_amount);
    }
    assert.equal(revenueDelta, amount); assert.equal(cashDelta, amount);
    assert.equal(hash((await client.query('SELECT * FROM cash_collections ORDER BY id')).rows), hash(collections), 'Saved handovers changed');
    assert.equal(hash((await client.query('SELECT * FROM business_expenses ORDER BY id')).rows), hash(expenses), 'Expenses changed');
    report.verification = { changedServices: plan.changes.length, affectedMachines: affectedMachines.length,
      revenueReduction: money(revenueDelta), cashReduction: money(cashDelta), savedCollectionsUnchanged: true, expensesUnchanged: true,
      beforeStateDigest: hash(before), afterStateDigest: hash(after) };
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    report.mode = apply ? 'committed' : 'rehearsed_rolled_back';
    console.log(JSON.stringify(report));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); await pool.end(); }
}

if (process.env.SITE2_TEST_ALLOCATION_RUN === '1') await main();
