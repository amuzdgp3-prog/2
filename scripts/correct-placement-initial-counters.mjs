// Run as a file inside the API container; private configuration is JSON on stdin.
// Only an active placement without services may use this narrow correction.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pool } from '/app/dist/db/pool.js';
import { auditUpdate, SYSTEM_ACTOR } from '/app/dist/lib/audit.js';
import { lockLocationLifecycle, lockMachines } from '/app/dist/lib/locks.js';

const config = JSON.parse(readFileSync(0, 'utf8'));
const mode = process.env.SITE2_INITIAL_COUNTERS_MODE ?? 'preview';
assert.ok(['preview', 'apply'].includes(mode));
assert.ok(config.expectedPlacement && config.reason?.trim());
for (const value of [config.gameCounter, config.prizeCounter]) {
  assert.ok(Number.isSafeInteger(value) && value >= 0, 'Invalid initial counter');
}
const client = await pool.connect();
try {
  await client.query(mode === 'apply'
    ? 'BEGIN ISOLATION LEVEL SERIALIZABLE'
    : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query("SET LOCAL lock_timeout = '10s'");
  const database = (await client.query('SELECT current_database() AS name')).rows[0].name;
  assert.equal(database, config.expectedDatabase, 'Unexpected database');
  if (mode === 'apply') {
    assert.equal(process.env.SITE2_BACKUP_CONFIRMED, '1', 'Confirm a verified backup');
    await lockLocationLifecycle(client, config.expectedPlacement.location_id);
    await lockMachines(client, [config.expectedPlacement.machine_number]);
  }
  const before = (await client.query(
    `SELECT * FROM machine_placements WHERE id=$1${mode === 'apply' ? ' FOR UPDATE' : ''}`,
    [config.expectedPlacement.id],
  )).rows[0];
  assert.ok(before, 'Placement not found');
  assert.deepEqual(JSON.parse(JSON.stringify(before)), config.expectedPlacement,
    'Placement changed since inspection; inspect again');
  assert.equal(before.ended_at, null, 'Placement must be active');
  const serviceCount = (await client.query(
    'SELECT count(*)::int AS count FROM services WHERE placement_id=$1', [before.id],
  )).rows[0].count;
  assert.equal(serviceCount, 0, 'Placement has services; review the counter chain separately');
  let after = { ...before, initial_game_counter: config.gameCounter, initial_prize_counter: config.prizeCounter };
  if (mode === 'apply') {
    after = (await client.query(
      `UPDATE machine_placements SET initial_game_counter=$2, initial_prize_counter=$3
       WHERE id=$1 RETURNING *`, [before.id, config.gameCounter, config.prizeCounter],
    )).rows[0];
    assert.deepEqual(after, { ...before, initial_game_counter: config.gameCounter, initial_prize_counter: config.prizeCounter });
    await auditUpdate(client, SYSTEM_ACTOR, 'placement', before.id, before, after, { reason: config.reason });
  }
  await client.query('COMMIT');
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), mode, database, serviceCount, before, after }));
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}
