import assert from 'node:assert/strict';

export function cents(value) {
  assert.match(String(value), /^\d+(?:\.\d{1,2})?$/);
  const [whole, fraction = ''] = String(value).split('.');
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  assert(Number.isSafeInteger(result));
  return result;
}

// Hamilton allocation: exact total, largest fractional remainders first.
export function allocate(amount, weighted) {
  assert(Number.isSafeInteger(amount) && amount >= 0);
  const denominator = weighted.reduce((sum, item) => sum + BigInt(item.revenue), 0n);
  assert(denominator > 0n || amount === 0, 'Cannot allocate a positive amount without revenue');
  const parts = weighted.map(item => {
    const numerator = BigInt(amount) * BigInt(item.revenue);
    return { number: item.number, cents: denominator ? Number(numerator / denominator) : 0,
      remainder: denominator ? numerator % denominator : 0n };
  });
  const remainder = amount - parts.reduce((sum, p) => sum + p.cents, 0);
  parts.sort((a, b) => a.remainder === b.remainder ? a.number.localeCompare(b.number, 'en')
    : a.remainder > b.remainder ? -1 : 1);
  for (let i = 0; i < remainder; i++) parts[i].cents++;
  return new Map(parts.map(p => [p.number, p.cents]));
}

export function computeCosts(data, cohort, adjustments) {
  assert.equal(data.metadata.read_only, 'on');
  const from = data.metadata.report_from, to = data.metadata.report_to;
  const months = [];
  for (let cursor = new Date(`${from.slice(0, 7)}-01T00:00:00Z`);
    cursor.toISOString().slice(0, 7) <= to.slice(0, 7); cursor.setUTCMonth(cursor.getUTCMonth() + 1)) {
    months.push(cursor.toISOString().slice(0, 7));
  }
  const modeled = new Set(adjustments.modeled_machines);
  const members = new Map(cohort.members.map(m => [m.number, m]));
  assert.equal(members.size, cohort.members.length);
  const serviceIds = new Set();
  const grouped = new Map();
  const toyCosts = new Map();
  for (const d of data.distributions) {
    assert(Number.isSafeInteger(d.quantity) && d.quantity > 0);
    assert.equal(cents(d.amount), d.quantity * cents(d.unit_cost_snapshot));
    const id = String(d.service_id);
    toyCosts.set(id, (toyCosts.get(id) ?? 0) + cents(d.amount));
  }
  for (const s of data.services) {
    assert(!serviceIds.has(String(s.id))); serviceIds.add(String(s.id));
    assert(members.has(s.machine_number));
    assert(!modeled.has(s.machine_number), 'Do not replace recorded services with a model');
    assert(s.service_date >= from && s.service_date <= to);
    assert.equal(cents(s.toy_cost), toyCosts.get(String(s.id)) ?? 0);
    const key = `${s.machine_number}/${s.service_date.slice(0, 7)}`;
    const value = grouped.get(key) ?? { revenue: 0, base: 0, visits: 0 };
    value.revenue += cents(s.revenue); value.base += cents(s.toy_cost); value.visits++;
    grouped.set(key, value);
  }
  for (const id of toyCosts.keys()) assert(serviceIds.has(id));
  assert.equal(grouped.size, data.controls.length);
  for (const c of data.controls) {
    assert.deepEqual(grouped.get(`${c.machine_number}/${c.month}`), {
      revenue: cents(c.revenue), base: cents(c.toy_cost), visits: Number(c.services),
    });
    assert.equal(cents(c.distribution_cost), cents(c.toy_cost));
    assert.equal(c.mismatch_services, 0);
  }
  const records = [];
  for (const month of months) {
    const actual = cohort.members.filter(m => m.group === adjustments.eligible_group && !modeled.has(m.number));
    const actualRevenue = actual.reduce((sum, m) => sum + (grouped.get(`${m.number}/${month}`)?.revenue ?? 0), 0);
    const actualCost = actual.reduce((sum, m) => sum + (grouped.get(`${m.number}/${month}`)?.base ?? 0), 0);
    const rows = cohort.members.map(m => {
      const source = grouped.get(`${m.number}/${month}`) ?? { revenue: 0, base: 0, visits: 0 };
      const isModel = modeled.has(m.number);
      const modelRevenue = m.plan_revenue?.[month];
      const available = isModel ? modelRevenue !== null && modelRevenue !== undefined && month >= adjustments.model_start : source.visits > 0;
      let revenue = source.revenue, base = source.base;
      if (isModel && available) {
        assert(m.group === adjustments.eligible_group);
        assert(actualRevenue > 0, `Missing actual comparison revenue for ${month}`);
        revenue = cents(modelRevenue);
        const numerator = BigInt(revenue) * BigInt(actualCost);
        base = Number((numerator * 2n + BigInt(actualRevenue)) / (2n * BigInt(actualRevenue)));
      }
      return { number: m.number, group: m.group, month, modeled: isModel, available, revenue, base,
        actualRevenue: source.revenue, actualCost: source.base, visits: source.visits };
    });
    const amount = cents(adjustments.monthly_extra_costs[month] ?? '0');
    const eligible = rows.filter(r => r.group === adjustments.eligible_group && r.available);
    const allocation = allocate(amount, eligible);
    for (const r of rows) {
      r.extra = allocation.get(r.number) ?? 0;
      r.total = r.base + r.extra;
      records.push(r);
    }
    assert.equal(rows.reduce((sum, r) => sum + r.extra, 0), amount);
  }
  return { months, records, base: records.reduce((sum, r) => sum + r.base, 0),
    extra: records.reduce((sum, r) => sum + r.extra, 0), total: records.reduce((sum, r) => sum + r.total, 0) };
}
