import assert from 'node:assert/strict';
import { it } from 'node:test';
import { loadServiceHistory, type ServiceHistoryEntry } from '../../web/src/serviceHistory.ts';

const entry = (id: number, overrides: Partial<ServiceHistoryEntry> = {}): ServiceHistoryEntry => ({
  id, placement_id: 7, machine_number: 'HISTORY-TEST', service_date: `2026-04-0${id}`,
  occurred_at: `2026-04-0${id}T12:00:00Z`, game_counter: id * 100, prize_counter: id,
  test_games: 3, new_games: '97.0000', price_per_game_snapshot: '10.00',
  revenue: '970.00', cash_amount: '370.00', cashless_amount: '600.00',
  toy_cost: '100.00', toys: null, ...overrides,
});

it('loads exactly two earlier services in chronological order independently of journal filters', async () => {
  const current = entry(3);
  let calls = 0;
  const history = await loadServiceHistory(current, async (query) => {
    calls++;
    assert.deepEqual(Object.fromEntries(query), {
      machineNumber: 'HISTORY-TEST', to: '2026-04-03', limit: '3', offset: '0',
    });
    return { rows: [entry(3), entry(2), entry(1)], total: 10 };
  });
  assert.equal(calls, 1);
  assert.deepEqual(history.map((row) => row.id), [1, 2, 3]);
  assert.equal(history[2], current, 'selected row remains the same snapshot');
});

it('skips later services on the same business day and continues across page boundaries', async () => {
  const queries: number[] = [];
  const history = await loadServiceHistory(entry(3), async (query) => {
    const offset = Number(query.get('offset'));
    queries.push(offset);
    const rows = [entry(5, { placement_id: 9 }), entry(4, { placement_id: 8 }), entry(3), entry(2), entry(1)];
    return { rows: rows.slice(offset, offset + 3), total: rows.length };
  });
  assert.deepEqual(queries, [0, 3]);
  assert.deepEqual(history.map((row) => row.id), [1, 2, 3]);
});

it('does not compare services from another placement of the same machine', async () => {
  const history = await loadServiceHistory(entry(3), async () => ({
    rows: [entry(3), entry(2), entry(1, { placement_id: 6 })], total: 3,
  }));
  assert.deepEqual(history.map((row) => row.id), [2, 3]);
});

it('supports the first and second service without inventing missing history', async () => {
  for (const id of [1, 2]) {
    const history = await loadServiceHistory(entry(id), async () => ({
      rows: Array.from({ length: id }, (_, index) => entry(id - index)), total: id,
    }));
    assert.deepEqual(history.map((row) => row.id), Array.from({ length: id }, (_, index) => index + 1));
  }
});

it('uses the business date rather than converting occurred_at to browser time', async () => {
  const current = entry(1, { service_date: '2026-04-02', occurred_at: '2026-04-01T22:30:00Z' });
  await loadServiceHistory(current, async (query) => {
    assert.equal(query.get('to'), '2026-04-02');
    return { rows: [current], total: 1 };
  });
});

it('reports a deleted or inaccessible selected service instead of substituting unrelated history', async () => {
  await assert.rejects(loadServiceHistory(entry(3), async () => ({ rows: [entry(2), entry(1)], total: 2 })), /не найдено/);
});

it('propagates a network failure so the detail can offer a retry', async () => {
  await assert.rejects(loadServiceHistory(entry(3), async () => { throw new Error('offline'); }), /offline/);
});

it('stops pagination when the expanded row is closed during a request', async () => {
  let active = true;
  const current = entry(3);
  const history = await loadServiceHistory(current, async () => {
    active = false;
    return { rows: [entry(3)], total: 20 };
  }, () => active);
  assert.deepEqual(history, [current]);
});
