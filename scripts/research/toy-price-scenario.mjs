// Run inside the built API container; emits private JSON and never changes the database.
// Set SITE2_SCENARIO_MONTH=YYYY-MM, SITE2_SCENARIO_TOY_ID, SITE2_SCENARIO_UNIT_COST.
import assert from 'node:assert/strict';
const { pool } = await import(`file://${process.cwd()}/dist/db/pool.js`);
const { ownerMonthReport } = await import(`file://${process.cwd()}/dist/domain/ownerMonthReport.js`);
const { queryMachineRows, rentSummary } = await import(`file://${process.cwd()}/dist/domain/reports.js`);
const { SYSTEM_ACTOR } = await import(`file://${process.cwd()}/dist/lib/audit.js`);

const month = process.env.SITE2_SCENARIO_MONTH;
assert.match(month ?? '', /^\d{4}-(0[1-9]|1[0-2])$/);
const [year, monthNumber] = month.split('-').map(Number);
const toyId = Number(process.env.SITE2_SCENARIO_TOY_ID);
assert(Number.isSafeInteger(toyId) && toyId > 0);
assert.match(process.env.SITE2_SCENARIO_UNIT_COST ?? '', /^\d+(\.\d{1,2})?$/);
// Match the existing reports' two-decimal handling, including truncated rent fractions.
const cents = value => {
  const text = String(value);
  assert.match(text, /^-?\d+(\.\d+)?$/);
  const negative = text.startsWith('-');
  const [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  return (BigInt(whole) * 100n + BigInt((fraction + '00').slice(0, 2))) * (negative ? -1n : 1n);
};
const money = value => `${value < 0n ? '-' : ''}${(value < 0n ? -value : value) / 100n}.${String((value < 0n ? -value : value) % 100n).padStart(2, '0')}`;
const sum = (rows, key) => rows.reduce((total, row) => total + cents(row[key]), 0n);
const cost = cents(process.env.SITE2_SCENARIO_UNIT_COST);
const from = `${month}-01`;
const to = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
const start = `${from}T00:00:00Z`;
const end = new Date(Date.UTC(year, monthNumber, 1)).toISOString();
const client = await pool.connect();
try {
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query("SET LOCAL statement_timeout = '90s'");
  assert.equal((await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'on');
  const metadata = (await client.query('SELECT now() AS extracted_at,current_database() AS database,txid_current_snapshot()::text AS transaction_snapshot')).rows[0];
  const toy = (await client.query('SELECT id,name,unit_cost FROM toys WHERE id=$1', [toyId])).rows[0];
  assert(toy, 'Unknown toy');
  const report = await ownerMonthReport(client, SYSTEM_ACTOR, { year, month: monthNumber });
  const rows = await queryMachineRows(client, SYSTEM_ACTOR, { from, to, limit: 2000 });
  assert(rows.length < 2000, 'Machine rows may be truncated');
  const distributions = (await client.query(`SELECT s.placement_id,td.toy_id,t.name AS toy_name,td.unit_cost_snapshot::text AS unit_cost,
      sum(td.quantity)::int AS quantity,sum(td.quantity*td.unit_cost_snapshot)::text AS amount
    FROM services s JOIN toy_distributions td ON td.service_id=s.id JOIN toys t ON t.id=td.toy_id
    WHERE s.service_date BETWEEN $1::date AND $2::date
    GROUP BY s.placement_id,td.toy_id,t.name,td.unit_cost_snapshot ORDER BY s.placement_id,td.toy_id,td.unit_cost_snapshot`, [from, to])).rows;
  const addresses = (await client.query(`SELECT p.id,coalesce(nullif(p.address,''),nullif(l.address,''),l.name) AS address
    FROM machine_placements p JOIN locations l ON l.id=p.location_id`)).rows;
  const addressByPlacement = new Map(addresses.map(r => [r.id, r.address]));
  const machineRows = rows.map(row => {
    const toys = distributions.filter(d => d.placement_id === row.placementId);
    const affected = toys.filter(d => d.toy_id === toyId);
    const quantity = affected.reduce((v, d) => v + d.quantity, 0);
    const affectedCost = sum(affected, 'amount');
    const delta = BigInt(quantity) * cost - affectedCost;
    assert.equal(sum(toys, 'amount'), cents(row.toyCost), `Toy distribution mismatch in placement ${row.placementId}`);
    return { ...row, address: addressByPlacement.get(row.placementId), affectedQuantity: quantity,
      affectedCostBefore: money(affectedCost), extraToyCost: money(delta), toyCostAfter: money(cents(row.toyCost) + delta),
      contributionBefore: money(cents(row.revenue) - cents(row.toyCost)),
      contributionAfter: money(cents(row.revenue) - cents(row.toyCost) - delta) };
  });
  assert.equal(sum(machineRows, 'revenue'), cents(report.revenue));
  assert.equal(sum(machineRows, 'toyCost'), cents(report.toys.totalAmount));
  assert.equal(sum(machineRows, 'cashless'), cents(report.cashless));
  assert.equal(sum(machineRows, 'cash'), cents(report.cash));
  const rent = await rentSummary(client, { from: start, to: end });
  assert.equal(cents(rent.total), cents(report.rent.total));
  const locationIds = new Set([...machineRows.map(r => r.locationId), ...rent.locations.map(r => r.locationId)]);
  const locations = [...locationIds].map(id => {
    const machines = machineRows.filter(r => r.locationId === id);
    const rental = rent.locations.find(r => r.locationId === id);
    const revenue = sum(machines, 'revenue'), toysBefore = sum(machines, 'toyCost'), delta = sum(machines, 'extraToyCost');
    const rentCost = cents(rental?.proratedCost ?? '0');
    return { locationId: id, name: machines[0]?.locationName ?? rental.locationName,
      machines: machines.map(r => ({ number: r.machineNumber, address: r.address, placementId: r.placementId })),
      revenue: money(revenue), toyCostBefore: money(toysBefore), toyCostAfter: money(toysBefore + delta),
      affectedQuantity: machines.reduce((v, r) => v + r.affectedQuantity, 0), extraToyCost: money(delta), rent: money(rentCost),
      contributionBefore: money(revenue - toysBefore - rentCost), contributionAfter: money(revenue - toysBefore - delta - rentCost) };
  });
  const quantities = machineRows.reduce((v, r) => v + r.affectedQuantity, 0);
  const delta = sum(machineRows, 'extraToyCost');
  const after = {
    revenue: report.revenue, cash: report.cash, cashless: report.cashless,
    toyCost: money(cents(report.toys.totalAmount) + delta), expenses: money(cents(report.expenses.total) + delta),
    profit: money(cents(report.profit) - delta), grossContribution: money(cents(report.revenue) - cents(report.toys.totalAmount) - delta),
  };
  const before = { revenue: report.revenue, cash: report.cash, cashless: report.cashless,
    toyCost: report.toys.totalAmount, expenses: report.expenses.total, profit: report.profit,
    grossContribution: money(cents(report.revenue) - cents(report.toys.totalAmount)) };
  assert.equal(sum(locations, 'extraToyCost'), delta);
  assert.equal(sum(locations, 'rent'), cents(report.rent.total));
  assert.equal(cents(after.profit), cents(after.revenue) - cents(after.expenses));
  const sensitivity = [...new Set([Number(toy.unit_cost), 22, 25, 28, 30, 32, 35, 40])].sort((a,b) => a-b).map(price => {
    const extra = BigInt(quantities) * cents(price) - sum(machineRows, 'affectedCostBefore');
    return { unitCost: String(price), extraToyCost: money(extra), toyCost: money(cents(before.toyCost) + extra), profit: money(cents(before.profit) - extra) };
  });
  const serviceTotals = (await client.query(`SELECT count(*)::int AS services,sum(new_games)::text AS games,sum(new_prizes)::text AS prizes,
    sum(revenue)::text AS revenue,sum(toy_cost)::text AS toy_cost FROM services WHERE service_date BETWEEN $1::date AND $2::date`, [from,to])).rows[0];
  assert.equal(cents(serviceTotals.revenue), cents(before.revenue));
  assert.equal(cents(serviceTotals.toy_cost), cents(before.toyCost));
  const snapshot = {
    readOnly: true, sourceReference: process.env.SITE2_SCENARIO_SOURCE_REFERENCE ?? null, ...metadata,
    period: { from, to, accounting: 'service_date; toy quantity loaded at the same service; no daily proration' },
    toy: { ...toy, scenarioUnitCost: money(cost) }, before, after, extraToyCost: money(delta), affectedQuantity: quantities,
    totalToyQuantity: report.toys.totalQuantity, affectedMachines: new Set(machineRows.filter(r => r.affectedQuantity).map(r => r.machineNumber)).size,
    machineCounts: report.machines, serviceTotals, expenseLines: report.expenses.lines.map(({ key, label, amount }) => ({ key, label, amount })),
    toys: report.toys.rows, machineRows, locations, sensitivity,
    validations: { nativeOwnerReport: true, serviceTotals: true, distributionCosts: true, locationTotals: true, transactionReadOnly: true },
  };
  await client.query('COMMIT');
  console.log(JSON.stringify(snapshot));
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally {
  client.release();
  await pool.end();
}
