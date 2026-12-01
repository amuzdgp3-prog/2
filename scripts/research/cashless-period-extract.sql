-- Independent cashless audit input. All queries share one read-only snapshot.
-- Required psql variables: report_from, report_to (business dates), calendar_end
-- (exclusive timestamp), source_reference. Save stdout privately, outside Git.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '90s';
WITH chain AS (
 SELECT s.id,s.machine_number,s.placement_id,s.service_date,s.occurred_at,s.cashless_amount,
   coalesce(lag(s.occurred_at) OVER(PARTITION BY s.placement_id ORDER BY s.occurred_at,s.id),p.started_at) AS period_start
 FROM services s JOIN machine_placements p ON p.id=s.placement_id
), report AS (
 SELECT * FROM chain WHERE service_date BETWEEN :'report_from'::date AND :'report_to'::date
), bounds AS (
 SELECT least(min(period_start),(:'report_from'||'T00:00:00+03:00')::timestamptz) AS from_at,
   :'calendar_end'::timestamptz AS until_at FROM report
)
SELECT jsonb_build_object(
 'metadata',jsonb_build_object('extracted_at',now(),'database',current_database(),
   'snapshot',txid_current_snapshot()::text,'source_reference',:'source_reference',
   'read_only',current_setting('transaction_read_only'),
   'report_from',:'report_from','report_to',:'report_to',
   'calendar_start',(:'report_from'||'T00:00:00+03:00')::timestamptz,
   'from_at',bounds.from_at,'until_at',bounds.until_at),
 'report_intervals',(SELECT jsonb_agg(to_jsonb(r) ORDER BY placement_id,occurred_at,id) FROM report r),
 'service_intervals',(SELECT jsonb_agg(to_jsonb(c) ORDER BY placement_id,occurred_at,id)
   FROM chain c WHERE occurred_at >= bounds.from_at),
 'payments',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY occurred_at,id),'[]') FROM (
   SELECT id,provider,provider_transaction_id,terminal_external_id,occurred_at,amount,payment_type,
     match_status,matched_machine_number,matched_placement_id,matched_location_id,
     raw_payload->>'machineId' AS source_machine_id,imported_at
   FROM cashless_transactions WHERE occurred_at>=bounds.from_at AND occurred_at<bounds.until_at
 ) t),
 'terminals',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM (SELECT id,serial,status FROM terminals) t),
 'bindings',(SELECT jsonb_agg(to_jsonb(b) ORDER BY started_at,id) FROM (
   SELECT id,terminal_id,machine_number,location_id,started_at,ended_at FROM terminal_bindings
 ) b),
 'placements',(SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM (
   SELECT p.id,p.machine_number,p.location_id,p.started_at,p.ended_at,
     coalesce(nullif(p.address,''),nullif(l.address,''),l.name) AS address
   FROM machine_placements p JOIN locations l ON l.id=p.location_id
 ) p)
) FROM bounds;
COMMIT;
