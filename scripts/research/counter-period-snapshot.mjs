// Run in /app of the production API container. Read-only; JSON contains private audit data.
import assert from 'node:assert/strict';
const { pool } = await import(`file://${process.cwd()}/dist/db/pool.js`);
const { queryMachineRows } = await import(`file://${process.cwd()}/dist/domain/reports.js`);
const { SYSTEM_ACTOR } = await import(`file://${process.cwd()}/dist/lib/audit.js`);
const client = await pool.connect();
try {
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query("SET LOCAL statement_timeout='90s'");
  const metadata = (await client.query(`SELECT transaction_timestamp() AS cutoff,
    date_trunc('month',transaction_timestamp() AT TIME ZONE 'Europe/Moscow')::date::text AS month_start,
    (transaction_timestamp() AT TIME ZONE 'Europe/Moscow')::date::text AS through_date,
    txid_current_snapshot()::text AS database_snapshot`)).rows[0];
  const data = { metadata };
  data.services = (await client.query(`WITH current_rows AS (
    SELECT id,placement_id,occurred_at FROM services
    WHERE service_date BETWEEN $2::date AND $3::date AND occurred_at<=$1
  ), first_rows AS (
    SELECT DISTINCT ON(placement_id) placement_id,id,occurred_at
    FROM current_rows ORDER BY placement_id,occurred_at,id
  ), previous_rows AS (
    SELECT previous.id FROM first_rows f CROSS JOIN LATERAL (
      SELECT s.id FROM services s WHERE s.placement_id=f.placement_id
      AND (s.occurred_at,s.id)<(f.occurred_at,f.id)
      ORDER BY s.occurred_at DESC,s.id DESC LIMIT 1
    ) previous
  ) SELECT id,placement_id,machine_number,kind,service_date::text,
    occurred_at,technician_id,game_counter::text,test_games::text,new_games::text,
    price_per_game_snapshot::text,counter_divisor_applied::text,revenue::text,cashless_amount::text,
    cash_amount::text,photo_object_key,created_at,updated_at
    FROM services WHERE id IN(SELECT id FROM current_rows UNION SELECT id FROM previous_rows)
    ORDER BY placement_id,occurred_at,id`, [metadata.cutoff,metadata.month_start,metadata.through_date])).rows;
  const placementIds = [...new Set(data.services.map(s => s.placement_id))];
  const machineNumbers = [...new Set(data.services.map(s => s.machine_number))];
  data.placements = (await client.query(`SELECT p.id,p.machine_number,p.started_at,p.ended_at,
    p.initial_game_counter::text,p.address,p.location_id,l.name AS location_name,l.timezone
    FROM machine_placements p JOIN locations l ON l.id=p.location_id
    WHERE p.id=ANY($1::bigint[]) ORDER BY p.id`, [placementIds])).rows;
  data.machines = (await client.query(`SELECT machine_number,machine_type,status,
    counter_divisor::text,price_per_game::text FROM machines
    WHERE machine_number=ANY($1::text[]) ORDER BY machine_number`, [machineNumbers])).rows;
  data.counter_checks = (await client.query(`SELECT service_id,status,detected_games::text,
    checked_at FROM counter_photo_checks WHERE service_id=ANY($1::bigint[])
    ORDER BY service_id`, [data.services.map(s => s.id)])).rows;
  data.site_rows = await queryMachineRows(client, SYSTEM_ACTOR,
    { from: metadata.month_start, to: metadata.through_date, limit: 2000 });
  data.parser_runs = (await client.query(`SELECT id,status,started_at,finished_at,rows_inserted,
    rows_received,error_message FROM parser_runs ORDER BY id DESC LIMIT 3`)).rows;
  assert.ok(data.services.length && data.machines.length, 'Empty production dataset');
  await client.query('COMMIT');
  console.log(JSON.stringify(data));
} finally {
  client.release();
  await pool.end();
}
