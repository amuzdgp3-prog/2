-- One-off owner-approved reset. Run as the table owner via psql -v ON_ERROR_STOP=1.
-- Inputs: cutoff, expected_digest (md5 of ordered jsonb rows), backup_sha256.
-- Verify a scoped pg_dump by restoring it in an isolated DB before running this file.
BEGIN ISOLATION LEVEL SERIALIZABLE;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
SELECT pg_advisory_xact_lock(25025);
LOCK TABLE services, business_expenses IN SHARE MODE;
LOCK TABLE cash_collections IN ACCESS EXCLUSIVE MODE;
SELECT set_config('site2.cash_reset_cutoff', :'cutoff', true),
       set_config('site2.cash_reset_digest', :'expected_digest', true),
       set_config('site2.cash_reset_backup', :'backup_sha256', true);
CREATE TEMP TABLE cash_reset_before ON COMMIT DROP AS SELECT * FROM cash_collections;
CREATE TEMP TABLE cash_reset_sources ON COMMIT DROP AS
SELECT 'services' AS source, md5(coalesce(jsonb_agg(to_jsonb(s) ORDER BY id), '[]')::text) AS digest FROM services s
UNION ALL
SELECT 'business_expenses', md5(coalesce(jsonb_agg(to_jsonb(e) ORDER BY id), '[]')::text) FROM business_expenses e;
DO $$
BEGIN
  IF current_setting('site2.cash_reset_backup') !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Verified backup SHA-256 required';
  END IF;
  IF md5((SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY id), '[]')::text FROM cash_reset_before c))
     <> current_setting('site2.cash_reset_digest') THEN
    RAISE EXCEPTION 'Collections changed since verified backup';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cash_collections WHERE period_to < current_setting('site2.cash_reset_cutoff')::date) THEN
    RAISE EXCEPTION 'No historical collections to reset';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='cash_collections'::regclass
                 AND tgname='cash_collections_no_delete' AND tgenabled='O') THEN
    RAISE EXCEPTION 'Unexpected delete guard state';
  END IF;
END $$;
INSERT INTO audit_log(actor_id,actor_login,entity,entity_id,action,old_data,new_data,context)
SELECT NULL,'system','cash_collection',id::text,'DELETE',to_jsonb(c),NULL,
       jsonb_build_object('reason','owner_approved_cash_reset',
                          'cutoff',current_setting('site2.cash_reset_cutoff'),
                          'backup_sha256',current_setting('site2.cash_reset_backup'))
FROM cash_reset_before c WHERE period_to < current_setting('site2.cash_reset_cutoff')::date;
ALTER TABLE cash_collections DISABLE TRIGGER cash_collections_no_delete;
DELETE FROM cash_collections WHERE period_to < current_setting('site2.cash_reset_cutoff')::date;
ALTER TABLE cash_collections ENABLE TRIGGER cash_collections_no_delete;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cash_collections WHERE period_to < current_setting('site2.cash_reset_cutoff')::date)
     OR (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY id), '[]') FROM cash_collections c)
       IS DISTINCT FROM (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY id), '[]') FROM cash_reset_before c
                          WHERE period_to >= current_setting('site2.cash_reset_cutoff')::date) THEN
    RAISE EXCEPTION 'Unexpected remaining collections';
  END IF;
  IF (SELECT digest FROM cash_reset_sources WHERE source='services')
       <> (SELECT md5(coalesce(jsonb_agg(to_jsonb(s) ORDER BY id), '[]')::text) FROM services s)
     OR (SELECT digest FROM cash_reset_sources WHERE source='business_expenses')
       <> (SELECT md5(coalesce(jsonb_agg(to_jsonb(e) ORDER BY id), '[]')::text) FROM business_expenses e) THEN
    RAISE EXCEPTION 'Source ledger changed';
  END IF;
END $$;
SELECT count(*) AS deleted_collections FROM cash_reset_before
WHERE period_to < current_setting('site2.cash_reset_cutoff')::date;
COMMIT;
