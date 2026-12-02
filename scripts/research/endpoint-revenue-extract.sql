BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '60s';
SELECT json_build_object(
  'metadata', json_build_object('checked_at', transaction_timestamp(),
    'read_only', current_setting('transaction_read_only'), 'timezone', 'Europe/Moscow'),
  'services', (SELECT json_agg(r) FROM (
    SELECT id, machine_number, placement_id, service_date, occurred_at,
      technician_id, game_counter, test_games, new_games, revenue,
      price_per_game_snapshot, counter_divisor_applied
    FROM services ORDER BY placement_id, occurred_at, id
  ) r),
  'placements', (SELECT json_agg(r) FROM (
    SELECT id, machine_number, started_at, initial_game_counter FROM machine_placements
  ) r),
  'collections', (SELECT json_agg(r) FROM (
    SELECT id, technician_id, period_from, period_to FROM cash_collections
    ORDER BY id
  ) r)
);
COMMIT;
