-- Costs recorded at services, selected by business date. No credentials or media.
-- psql variables: machine_numbers_json (JSON array), report_from, report_to.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '60s';
WITH requested AS (
 SELECT value AS machine_number FROM jsonb_array_elements_text(:'machine_numbers_json'::jsonb)
), selected AS (
 SELECT s.id,s.machine_number,s.placement_id,s.service_date::text,s.occurred_at,s.kind,
   s.toy_cost::text,s.revenue::text,s.updated_at,
   coalesce(nullif(p.address,''),nullif(l.address,''),l.name) AS address,
   m.machine_type
 FROM services s JOIN requested r USING(machine_number)
 JOIN machines m USING(machine_number)
 JOIN machine_placements p ON p.id=s.placement_id
 JOIN locations l ON l.id=p.location_id
 WHERE s.service_date >= :'report_from'::date AND s.service_date <= :'report_to'::date
), distributions AS (
 SELECT d.service_id,d.toy_id,t.name AS toy_name,d.quantity,d.unit_cost_snapshot::text,
   (d.quantity*d.unit_cost_snapshot)::text AS amount
 FROM toy_distributions d JOIN selected s ON s.id=d.service_id JOIN toys t ON t.id=d.toy_id
), controls AS (
 SELECT s.machine_number,left(s.service_date,7) AS month,count(*) AS services,
   sum(s.toy_cost::numeric)::text AS toy_cost,sum(s.revenue::numeric)::text AS revenue,
   sum(coalesce(d.quantity,0)) AS quantity,
   sum(coalesce(d.amount,0))::text AS distribution_cost,
   count(*) FILTER(WHERE s.toy_cost::numeric<>coalesce(d.amount,0)) AS mismatch_services
 FROM selected s LEFT JOIN LATERAL (
   SELECT sum(td.quantity) AS quantity,sum(td.quantity*td.unit_cost_snapshot) AS amount
   FROM toy_distributions td WHERE td.service_id=s.id
 ) d ON true GROUP BY s.machine_number,left(s.service_date,7)
)
SELECT jsonb_build_object(
 'metadata',jsonb_build_object('extracted_at',now(),'database',current_database(),
   'snapshot',txid_current_snapshot()::text,'read_only',current_setting('transaction_read_only'),
   'report_from',:'report_from','report_to',:'report_to','basis','service_date'),
 'machines',(SELECT jsonb_agg(jsonb_build_object('machine_number',r.machine_number,
   'exists',m.machine_number IS NOT NULL,'machine_type',m.machine_type,'status',m.status,
   'address',p.address) ORDER BY r.machine_number)
   FROM requested r LEFT JOIN machines m USING(machine_number)
   LEFT JOIN LATERAL (
     SELECT coalesce(nullif(mp.address,''),nullif(l.address,''),l.name) AS address
     FROM machine_placements mp JOIN locations l ON l.id=mp.location_id
     WHERE mp.machine_number=r.machine_number ORDER BY mp.started_at DESC,mp.id DESC LIMIT 1
   ) p ON true),
 'services',(SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY machine_number,service_date,id),'[]') FROM selected s),
 'distributions',(SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY service_id,toy_id),'[]') FROM distributions d),
 'controls',(SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY machine_number,month),'[]') FROM controls c)
);
COMMIT;
