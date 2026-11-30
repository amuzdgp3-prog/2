// Authorized normal iVend synchronization; no counter/price/binding correction.
import assert from 'node:assert/strict';
const { pool } = await import(`file://${process.cwd()}/dist/db/pool.js`);
const { runIvendSync } = await import(`file://${process.cwd()}/dist/commands/ivendSync.js`);
const { SYSTEM_ACTOR } = await import(`file://${process.cwd()}/dist/lib/audit.js`);
assert.equal(process.env.SITE2_BACKUP_CONFIRMED, '1', 'Verified server-side backup required');
try {
  const startedAt = new Date().toISOString();
  const result = await runIvendSync(SYSTEM_ACTOR);
  assert.ok(!result.skipped && !result.error, 'Normal iVend synchronization failed');
  const run = (await pool.query(`SELECT id,status,started_at,finished_at,rows_received,
    rows_inserted,rows_duplicate FROM parser_runs WHERE provider='ivend'
    ORDER BY id DESC LIMIT 1`)).rows[0];
  console.log(JSON.stringify({ startedAt, result, run }));
} finally {
  await pool.end();
}
