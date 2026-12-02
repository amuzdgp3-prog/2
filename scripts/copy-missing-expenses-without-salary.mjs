// Run only in a verified local API container, with source/before JSON on stdin.
// Rehearsal (default) rolls back; SITE2_EXPENSE_COPY_MODE=apply commits.
// Does not query production, overwrite existing rows, or import salary records.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
const { pool } = await import(`file://${process.cwd()}/dist/db/pool.js`);
const { source, before } = JSON.parse(await readFile('/dev/stdin', 'utf8'));
const mode = process.env.SITE2_EXPENSE_COPY_MODE ?? 'rehearse';
assert(['rehearse', 'apply'].includes(mode));
assert(source.metadata.read_only === 'on' && before.metadata.read_only === 'on');
assert.notEqual(source.metadata.database_oid, before.metadata.database_oid,
  'Source and target must be independently identified databases');
assert.deepEqual(source.columns, before.columns);
assert(source.expenses.every(row => row.category !== 'SALARY'));
assert.equal(new Set(source.expenses.map(row => row.id)).size, source.expenses.length);
const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
};
const same = (left, right) => assert.deepEqual(canonical(left), canonical(right));
const sha256 = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const sourceSha = sha256(source);
const client = await pool.connect();
let committed = false;
try {
  await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
  await client.query("SET LOCAL lock_timeout='10s'");
  await client.query("SET LOCAL statement_timeout='60s'");
  const identity = (await client.query(`SELECT oid::text FROM pg_database WHERE datname=current_database()`)).rows[0];
  assert.equal(identity.oid, before.metadata.database_oid, 'Unexpected target database');
  await client.query('LOCK TABLE business_expenses IN SHARE ROW EXCLUSIVE MODE');
  const readExpenses = async () => (await client.query(
    "SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY id),'[]') AS rows FROM business_expenses e")).rows[0].rows;
  const existing = await readExpenses();
  same(existing, before.expenses);
  const salaries = existing.filter(row => row.category === 'SALARY');
  const existingById = new Map(existing.map(row => [row.id, row]));
  const localStaff = new Map((await client.query('SELECT id,login FROM staff')).rows.map(row => [row.id, row.login]));
  for (const staff of source.staff) assert.equal(localStaff.get(staff.id), staff.login, 'Staff identity mismatch');
  for (const photo of source.photo_objects) {
    const actual = (await client.query('SELECT to_jsonb(p) AS row FROM photo_objects p WHERE object_key=$1', [photo.object_key])).rows[0];
    assert(actual, 'Missing local expense receipt metadata');
    same(actual.row, photo);
  }
  const missing = [];
  for (const row of source.expenses) {
    const local = existingById.get(row.id);
    if (local) {
      assert.notEqual(local.category, 'SALARY', 'Source ID collides with protected local salary');
      same(local, row); // Differences require an explicit separate overwrite plan.
    } else missing.push(row);
  }
  const protectedTables = ['services', 'cashless_transactions', 'cash_collections',
    'location_rent_periods', 'toy_distributions', 'staff'];
  async function fingerprints() {
    const result = {};
    for (const table of protectedTables) {
      result[table] = (await client.query(`SELECT count(*)::text AS count,
        md5(coalesce(string_agg(to_jsonb(t)::text,E'\\n' ORDER BY to_jsonb(t)::text),'')) AS md5 FROM ${table} t`)).rows[0];
    }
    return result;
  }
  const protectedBefore = await fingerprints();
  const columns = ['id','category','expense_date','amount','comment','created_by',
    'created_at','updated_at','staff_id','source','photo_object_key'];
  for (const row of missing) {
    const inserted = (await client.query(`INSERT INTO business_expenses (${columns.join(',')})
      OVERRIDING SYSTEM VALUE SELECT ${columns.map(c => `r.${c}`).join(',')}
      FROM jsonb_populate_record(NULL::business_expenses,$1::jsonb) r
      RETURNING to_jsonb(business_expenses) AS row`, [JSON.stringify(row)])).rows[0].row;
    same(inserted, row);
    await client.query(`INSERT INTO audit_log
      (actor_id,actor_login,entity,entity_id,action,old_data,new_data,context)
      VALUES(NULL,'system','business_expense',$1,'INSERT',NULL,$2::jsonb,$3::jsonb)`,
      [String(row.id), JSON.stringify(inserted), JSON.stringify({
        reason:'copy_prod_expenses_excluding_salary',source_extracted_at:source.metadata.extracted_at,
        source_sha256:sourceSha,mode})]);
  }
  const after = await readExpenses();
  same(after.filter(row => row.category === 'SALARY'), salaries);
  const byId = new Map(after.map(row => [row.id, row]));
  for (const row of source.expenses) same(byId.get(row.id), row);
  for (const row of existing) same(byId.get(row.id), row);
  same(await fingerprints(), protectedBefore);
  if (mode === 'apply') {
    if (missing.length) await client.query(`SELECT setval(pg_get_serial_sequence('business_expenses','id'),
      GREATEST((SELECT last_value FROM business_expenses_id_seq),(SELECT max(id) FROM business_expenses)),true)`);
    await client.query('COMMIT');
    committed = true;
  } else await client.query('ROLLBACK');
  console.log(JSON.stringify({mode,committed,inserted:missing.length,existing_unchanged:source.expenses.length-missing.length,
    salary_rows_preserved:salaries.length,salary_sha256:sha256(salaries),
    protected_tables:protectedBefore,source_sha256:sourceSha,
    source_extracted_at:source.metadata.extracted_at,checked_at:new Date().toISOString()}));
} catch (error) {
  if (!committed) await client.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally { client.release(); await pool.end(); }
