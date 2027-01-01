-- Owner-approved, scoped inclusion of late expenses in a closed collection.
-- psql -X -v ON_ERROR_STOP=1, variables: plan_json, expected_digest, backup_sha256.
-- plan_json: [{id, technician_id, period_from, period_to, expected_before,
--              expected_after, added_expense_ids:[...]}]. Keep the plan private.
-- Rehearse on an isolated restored backup first. Does not change actual counts.
BEGIN ISOLATION LEVEL SERIALIZABLE;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
SELECT pg_advisory_xact_lock(25025);
LOCK TABLE services, business_expenses IN SHARE MODE;
LOCK TABLE cash_collections IN SHARE ROW EXCLUSIVE MODE;
SELECT set_config('site2.cash_recalculate_plan', :'plan_json', true),
       set_config('site2.cash_recalculate_digest', :'expected_digest', true),
       set_config('site2.cash_recalculate_backup', :'backup_sha256', true);
CREATE TEMP TABLE cash_recalculate_before ON COMMIT DROP AS SELECT * FROM cash_collections;
CREATE TEMP TABLE cash_recalculate_sources ON COMMIT DROP AS
SELECT 'services' AS source, md5(coalesce(jsonb_agg(to_jsonb(s) ORDER BY id),'[]')::text) AS digest FROM services s
UNION ALL
SELECT 'business_expenses', md5(coalesce(jsonb_agg(to_jsonb(e) ORDER BY id),'[]')::text) FROM business_expenses e;

DO $recalculate$
DECLARE
  plan jsonb := current_setting('site2.cash_recalculate_plan')::jsonb;
  target record;
  before_row cash_collections%ROWTYPE;
  after_row cash_collections%ROWTYPE;
  current_services jsonb;
  current_expenses jsonb;
  added_ids jsonb;
  updated_snapshot jsonb;
  cash numeric;
  salary numeric;
  fuel numeric;
  other numeric;
  transferred numeric;
  revised_expected numeric;
BEGIN
  IF current_setting('site2.cash_recalculate_backup') !~ '^[a-f0-9]{64}$'
     OR jsonb_typeof(plan) IS DISTINCT FROM 'array' OR jsonb_array_length(plan) = 0 THEN
    RAISE EXCEPTION 'Verified backup and a nonempty explicit plan required';
  END IF;
  IF (SELECT count(DISTINCT value->>'id') FROM jsonb_array_elements(plan)) <> jsonb_array_length(plan)
     OR md5((SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY id),'[]')::text FROM cash_recalculate_before c))
        IS DISTINCT FROM current_setting('site2.cash_recalculate_digest') THEN
    RAISE EXCEPTION 'Duplicate targets or collections changed since backup';
  END IF;
  FOR target IN SELECT * FROM jsonb_to_recordset(plan) AS p(
    id bigint, technician_id bigint, period_from date, period_to date,
    expected_before numeric, expected_after numeric, added_expense_ids jsonb
  ) ORDER BY id LOOP
    SELECT * INTO STRICT before_row FROM cash_collections WHERE id=target.id FOR UPDATE;
    IF before_row.technician_id IS DISTINCT FROM target.technician_id
       OR before_row.period_from IS DISTINCT FROM target.period_from
       OR before_row.period_to IS DISTINCT FROM target.period_to
       OR before_row.expected IS DISTINCT FROM target.expected_before
       OR before_row.actual IS NOT NULL
       OR before_row.counted_at IS NOT NULL
       OR target.expected_after IS NULL OR target.expected_after < 0
       OR target.expected_after >= target.expected_before
       OR EXISTS (SELECT 1 FROM cash_collections WHERE technician_id=before_row.technician_id AND period_to>before_row.period_to)
       OR jsonb_typeof(target.added_expense_ids) IS DISTINCT FROM 'array'
       OR jsonb_array_length(target.added_expense_ids)=0 THEN
      RAISE EXCEPTION 'Collection % no longer matches the uncounted latest target', target.id;
    END IF;
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',s.id,'date',s.service_date::text,
      'amount',s.cash_amount::text,'label',s.machine_number,'category','CASH') ORDER BY s.service_date,s.id),'[]')
    INTO current_services FROM services s
    WHERE coalesce(s.technician_id,(SELECT st.id FROM staff st WHERE st.id=s.created_by AND st.role='ADMIN'))=before_row.technician_id
      AND s.service_date BETWEEN before_row.period_from AND before_row.period_to;
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',e.id,'date',e.expense_date::text,
      'amount',e.amount::text,'label',e.comment,'category',e.category) ORDER BY e.expense_date,e.id),'[]')
    INTO current_expenses FROM business_expenses e
    WHERE e.staff_id=before_row.technician_id AND e.source='TECHNICIAN'
      AND e.expense_date BETWEEN before_row.period_from AND before_row.period_to;
    IF current_services IS DISTINCT FROM before_row.snapshot->'services'
       OR NOT (current_expenses @> (before_row.snapshot->'expenses'))
       OR (before_row.snapshot->>'expected')::numeric IS DISTINCT FROM before_row.expected THEN
      RAISE EXCEPTION 'Collection % has service changes or edited/deleted historical expenses', target.id;
    END IF;
    SELECT coalesce(jsonb_agg((e->>'id')::bigint ORDER BY (e->>'id')::bigint),'[]') INTO added_ids
    FROM jsonb_array_elements(current_expenses) e
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(before_row.snapshot->'expenses') old WHERE old->>'id'=e->>'id');
    IF added_ids IS DISTINCT FROM target.added_expense_ids THEN
      RAISE EXCEPTION 'Collection % has unexpected added expense IDs', target.id;
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(current_expenses) e
               WHERE e->>'category' NOT IN ('SALARY','FUEL','OTHER','CARD')) THEN
      RAISE EXCEPTION 'Unsupported expense category';
    END IF;
    SELECT coalesce(sum((s->>'amount')::numeric),0) INTO cash FROM jsonb_array_elements(current_services) s;
    SELECT coalesce(sum((e->>'amount')::numeric) FILTER (WHERE e->>'category'='SALARY'),0),
           coalesce(sum((e->>'amount')::numeric) FILTER (WHERE e->>'category'='FUEL'),0),
           coalesce(sum((e->>'amount')::numeric) FILTER (WHERE e->>'category'='OTHER'),0),
           coalesce(sum((e->>'amount')::numeric) FILTER (WHERE e->>'category'='CARD'),0)
    INTO salary,fuel,other,transferred FROM jsonb_array_elements(current_expenses) e;
    revised_expected := cash-salary-fuel-other-transferred+(before_row.snapshot->>'adjustment')::numeric;
    IF revised_expected IS DISTINCT FROM target.expected_after THEN
      RAISE EXCEPTION 'Collection % revised amount differs from the reviewed plan', target.id;
    END IF;
    updated_snapshot := before_row.snapshot || jsonb_build_object(
      'cash',cash::numeric(14,2)::text,'salary',salary::numeric(14,2)::text,
      'fuel',fuel::numeric(14,2)::text,'other',other::numeric(14,2)::text,
      'transferred',transferred::numeric(14,2)::text,'expenses',current_expenses,
      'expected',revised_expected::numeric(14,2)::text);
    UPDATE cash_collections SET expected=revised_expected,snapshot=updated_snapshot
    WHERE id=target.id RETURNING * INTO after_row;
    INSERT INTO audit_log(actor_login,entity,entity_id,action,old_data,new_data,context)
    VALUES ('maintenance','cash_collection',target.id::text,'UPDATE',to_jsonb(before_row),to_jsonb(after_row),
      jsonb_build_object('reason','owner_approved_closed_collection_late_expenses',
        'added_expense_ids',added_ids,'backup_sha256',current_setting('site2.cash_recalculate_backup')));
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM cash_recalculate_before b FULL JOIN cash_collections c USING(id)
    WHERE CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(plan) p WHERE (p->>'id')::bigint=b.id)
      THEN (to_jsonb(b)-'expected'-'snapshot') IS DISTINCT FROM (to_jsonb(c)-'expected'-'snapshot')
      ELSE to_jsonb(b) IS DISTINCT FROM to_jsonb(c) END
  ) OR (SELECT digest FROM cash_recalculate_sources WHERE source='services')
         IS DISTINCT FROM (SELECT md5(coalesce(jsonb_agg(to_jsonb(s) ORDER BY id),'[]')::text) FROM services s)
    OR (SELECT digest FROM cash_recalculate_sources WHERE source='business_expenses')
         IS DISTINCT FROM (SELECT md5(coalesce(jsonb_agg(to_jsonb(e) ORDER BY id),'[]')::text) FROM business_expenses e) THEN
    RAISE EXCEPTION 'Unrelated collections or source ledger changed';
  END IF;
END;
$recalculate$;
COMMIT;
