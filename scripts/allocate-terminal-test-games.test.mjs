import test from 'node:test';
import assert from 'node:assert/strict';
import { allocate, cents } from './allocate-terminal-test-games.mjs';

const row = (id, technician_id, extra = {}) => ({ id, technician_id, machine_number: String(id), service_date: '2026-11-10',
  price_per_game_snapshot: '10.00', cash_amount: '100.00', new_games: '10.0000', test_games: 3, notes: 'Original', ...extra });
const run = (rows, amount) => allocate(rows, cents(amount), 'test-allocation-unique', '2026-11');

test('shares follow visit count, exact largest remainders and deterministic ties', () => {
  const p = run([row(1, 1), row(2, 1), row(3, 2)], '80.00');
  assert.deepEqual(p.technicians.map(t => t.amount), ['50.00', '30.00']);
  assert.deepEqual(p.changes.map(c => c.addedTests), [3, 2, 3]);
  assert.equal(p.changes.reduce((s, c) => s + cents(c.amount), 0n), 8000n);
});
test('existing tests and notes are retained, attribution is explicitly estimated', () => {
  const p = run([row(1, 1)], '20.00');
  assert.equal(p.changes[0].newTests, 5);
  assert.match(p.changes[0].newNotes, /^Original\n\[test-allocation-unique\]/);
  assert.match(p.changes[0].newNotes, /Точная привязка к обслуживанию неизвестна/);
});
test('skips insufficient cash and fractional game capacity without negative cash', () => {
  const p = run([row(1, 1, { cash_amount: '0.00' }), row(2, 1, { cash_amount: '15.00', new_games: '1.5000' }), row(3, 1)], '40.00');
  assert.deepEqual(p.changes.map(c => [c.serviceId, c.addedTests]), [[2, 1], [3, 3]]);
});
test('higher-price visits contribute to shares without inventing fractional tests', () => {
  const p = run([row(1, 1), row(2, 1, { price_per_game_snapshot: '25.00' }), row(3, 2)], '60.00');
  assert.deepEqual(p.technicians.map(t => t.amount), ['40.00', '20.00']);
  assert.deepEqual(p.changes.map(c => c.serviceId), [1, 3]);
});
test('repeat application, wrong month and duplicate source IDs are rejected', () => {
  assert.throws(() => run([row(1, 1, { notes: '[test-allocation-unique] old' })], '20.00'), /already applied/);
  assert.throws(() => run([row(1, 1, { service_date: '2026-12-01' })], '20.00'), /scope/);
  assert.throws(() => run([row(1, 1), row(1, 1)], '20.00'), /Duplicate/);
});
test('unrepresentable money, unavailable capacity and missing technician shares fail', () => {
  assert.throws(() => run([row(1, 1)], '15.00'), /divisible/);
  assert.throws(() => run([row(1, 1, { cash_amount: '10.00' })], '20.00'), /capacity/);
  assert.throws(() => run([row(1, 1), row(2, 2)], '10.00'), /every technician/);
  assert.throws(() => run([row(1, 1), row(2, 2, { price_per_game_snapshot: '25.00' })], '40.00'), /capacity/);
});
test('allocation is independent of source ordering', () => {
  const rows = [row(3, 2), row(2, 1), row(1, 1)];
  assert.deepEqual(run(rows, '90.00'), run([...rows].reverse(), '90.00'));
});
