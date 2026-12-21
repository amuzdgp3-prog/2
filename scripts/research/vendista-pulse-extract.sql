-- Vendista Pulse audit input. No credentials, payment payloads, or database writes.
-- report_from/report_until: service business dates; until is exclusive.
-- price: current machine-card price defining the cohort, not a historical tariff.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '90s';
WITH cohort AS (
 SELECT machine_number,price_per_game,counter_divisor,status,machine_type
 FROM machines WHERE price_per_game=:'price'::numeric
), chain AS (
 SELECT s.id,s.machine_number,s.placement_id,s.service_date,s.occurred_at,s.kind,
   s.game_counter,s.test_games,s.new_games,s.price_per_game_snapshot,
   s.counter_divisor_applied,s.revenue,s.cashless_amount,s.cash_amount,
   s.is_financial_anomaly,s.updated_at,
   coalesce(lag(s.occurred_at) OVER w,p.started_at) AS period_start,
   coalesce(lag(s.game_counter) OVER w,p.initial_game_counter) AS previous_counter
 FROM services s JOIN cohort c USING(machine_number)
 JOIN machine_placements p ON p.id=s.placement_id
 WINDOW w AS(PARTITION BY s.placement_id ORDER BY s.occurred_at,s.id)
), selected AS (
 SELECT * FROM chain WHERE service_date>=:'report_from'::date
   AND service_date<:'report_until'::date
), bounds AS (
 SELECT min(period_start) AS earliest,max(occurred_at) AS latest FROM selected
)
SELECT jsonb_build_object(
 'metadata',jsonb_build_object('observed_at',now(),'database',current_database(),
   'read_only',current_setting('transaction_read_only'),'snapshot',txid_current_snapshot()::text,
   'selection','current machine card price; complete intervals of services dated in the report months',
   'price',:'price','report_from',:'report_from','report_until',:'report_until',
   'earliest',bounds.earliest,'latest',bounds.latest),
 'machines',(SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY machine_number),'[]') FROM cohort c),
 'services',(SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY machine_number,occurred_at,id),'[]') FROM selected s),
 'payments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY occurred_at,id),'[]') FROM (
   SELECT id,provider,provider_transaction_id,terminal_id,terminal_external_id,occurred_at,
     amount,payment_type,match_status,matched_machine_number,matched_placement_id,imported_at
   FROM cashless_transactions
   WHERE occurred_at>=bounds.earliest AND occurred_at<bounds.latest
     AND (matched_machine_number IN(SELECT machine_number FROM cohort)
       OR terminal_id IN(SELECT terminal_id FROM terminal_bindings
         WHERE machine_number IN(SELECT machine_number FROM cohort)))
 )t),
 'bindings',(SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY machine_number,started_at,id),'[]') FROM (
   SELECT id,terminal_id,machine_number,location_id,started_at,ended_at FROM terminal_bindings
   WHERE machine_number IN(SELECT machine_number FROM cohort)
 )b),
 'terminals',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),'[]') FROM (
   SELECT id,serial,status FROM terminals WHERE id IN(
     SELECT terminal_id FROM terminal_bindings WHERE machine_number IN(SELECT machine_number FROM cohort))
 )t),
 'placements',(SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY id),'[]') FROM (
   SELECT p.id,p.machine_number,p.started_at,p.ended_at,p.initial_game_counter,
     coalesce(nullif(p.address,''),nullif(l.address,''),l.name) AS address
   FROM machine_placements p JOIN locations l ON l.id=p.location_id
   WHERE p.machine_number IN(SELECT machine_number FROM cohort)
 )p),
 'parser_runs',(SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY id),'[]') FROM (
   SELECT id,started_at,finished_at,status,window_from,rows_received,rows_inserted
   FROM parser_runs ORDER BY id DESC LIMIT 10
 )r)
) FROM bounds;
COMMIT;
