// Minimal live dashboard evidence and machines without a closed interval at the audit cutoff.
import assert from 'node:assert/strict';
const { pool }=await import(`file://${process.cwd()}/dist/db/pool.js`);
const { ivendLogin,fetchIvendMachines }=await import(`file://${process.cwd()}/dist/integrations/ivend.js`);
const cutoff=new Date(process.env.SITE2_AUDIT_CUTOFF);
const from=new Date(process.env.SITE2_AUDIT_FROM);
assert.ok(Number.isFinite(+cutoff)&&Number.isFinite(+from));
const monthStart=cutoff.toISOString().slice(0,7)+'-01';
const day=cutoff.toLocaleDateString('en-CA',{timeZone:'Europe/Moscow'});
try {
  assert.ok(process.env.ADMIN_LOGIN&&process.env.ADMIN_PASSWORD,'Admin environment unavailable');
  const auth=await fetch('http://127.0.0.1:3000/api/auth/login',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({login:process.env.ADMIN_LOGIN,password:process.env.ADMIN_PASSWORD}),
    signal:AbortSignal.timeout(15000)});
  assert.ok(auth.ok,'Dashboard authentication failed');
  const session=await auth.json();
  assert.ok(session.token,'No access token');
  const response=await fetch('http://127.0.0.1:3000/api/dashboard',{
    headers:{authorization:`Bearer ${session.token}`},signal:AbortSignal.timeout(15000)});
  assert.ok(response.ok,'Dashboard read failed');
  const dashboard=await response.json();
  const live={observed_at:new Date().toISOString(),revenue:dashboard.revenue.monthToDate,
    ...dashboard.revenueBreakdown.monthToDate};
  const totals=(await pool.query(`SELECT
    coalesce(sum(revenue) FILTER(WHERE occurred_at<=$1),0)::text AS cutoff_revenue,
    coalesce(sum(cashless_amount) FILTER(WHERE occurred_at<=$1),0)::text AS cutoff_cashless,
    coalesce(sum(cash_amount) FILTER(WHERE occurred_at<=$1),0)::text AS cutoff_cash,
    coalesce(sum(revenue) FILTER(WHERE occurred_at>$1),0)::text AS after_cutoff_revenue,
    count(*) FILTER(WHERE occurred_at>$1) AS after_cutoff_services,
    count(*) FILTER(WHERE occurred_at<=$1 AND updated_at>$1) AS pre_cutoff_services_updated_later
    FROM services WHERE service_date BETWEEN $2::date AND $3::date`,[cutoff,monthStart,day])).rows[0];
  const noClosed=(await pool.query(`SELECT m.machine_number,p.address,p.started_at,
      previous.id AS latest_service_id,previous.occurred_at AS latest_at,previous.game_counter::text AS latest_counter,
      (SELECT coalesce(sum(t.amount),0)::text FROM cashless_transactions t
       WHERE t.matched_machine_number=m.machine_number AND t.match_status='MATCHED'
       AND t.occurred_at>=($2::date AT TIME ZONE 'Europe/Moscow') AND t.occurred_at<=$1) AS open_november_cashless
    FROM machines m JOIN machine_placements p ON p.machine_number=m.machine_number
      AND p.started_at<=$1 AND(p.ended_at IS NULL OR p.ended_at>$1)
    LEFT JOIN LATERAL(SELECT id,occurred_at,game_counter FROM services s WHERE s.placement_id=p.id
      AND s.occurred_at<=$1 ORDER BY occurred_at DESC,id DESC LIMIT 1) previous ON true
    WHERE m.status='ACTIVE' AND NOT EXISTS(SELECT 1 FROM services s WHERE s.placement_id=p.id
      AND s.service_date>=$2::date AND s.occurred_at<=$1)
    ORDER BY m.machine_number`,[cutoff,monthStart])).rows;
  const settings=(await pool.query("SELECT login,password FROM parser_settings WHERE provider='ivend'")).rows[0];
  const login=await ivendLogin(settings.login,settings.password);
  assert.ok(login.ok&&login.token,'Provider authentication failed');
  const listing=await fetchIvendMachines(login.token);
  const bound=(await pool.query(`SELECT t.serial,b.machine_number,b.started_at,b.ended_at
    FROM terminals t JOIN terminal_bindings b ON b.terminal_id=t.id
    WHERE b.started_at<$1 AND(b.ended_at IS NULL OR b.ended_at>$2)
    AND EXISTS(SELECT 1 FROM services s WHERE s.machine_number=b.machine_number
      AND s.service_date>=$3::date AND s.occurred_at<=$1)`,[cutoff,from,monthStart])).rows;
  const serials=new Set(listing.machines.map(m=>m.terminalUid));
  const absent=bound.filter(b=>!serials.has(b.serial)).map(({serial,...b})=>b);
  console.log(JSON.stringify({cutoff:cutoff.toISOString(),live,totals,machines_without_closed_november:noClosed,
    relevant_bindings_absent_from_provider:absent}));
} finally {await pool.end();}
