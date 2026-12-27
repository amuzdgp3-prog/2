// Independent read-only SQL and published report verification.
// Run in the API container with the private reconciliation JSON on stdin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pool } from '/app/dist/db/pool.js';
import { buildServer } from '/app/dist/server.js';
import { ownerMonthReport } from '/app/dist/domain/ownerMonthReport.js';
import { SYSTEM_ACTOR } from '/app/dist/lib/audit.js';
const config=JSON.parse(readFileSync(0,'utf8'));
const client=await pool.connect();
const app=await buildServer();
const cents=v=>{const [w,f='']=String(v).split('.');return BigInt(w)*100n+(String(v).startsWith('-')?-1n:1n)*BigInt(f.padEnd(2,'0'));};
const money=v=>`${v<0n?'-':''}${(v<0n?-v:v)/100n}.${String((v<0n?-v:v)%100n).padStart(2,'0')}`;
try{
 await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 const targets=[];
 for(const plan of config.targets){
  const source=config.source.targets.find(s=>s.serial===plan.serial),first=source.sales.length?new Date(Math.min(...source.sales.map(s=>s.createdAt))).toISOString():null;
  const b=(await client.query('SELECT * FROM terminal_bindings WHERE id=$1',[plan.binding.id])).rows[0];
  const p=(await client.query('SELECT * FROM machine_placements WHERE id=$1',[plan.placement.id])).rows[0];
  assert.equal(new Date(b.started_at).toISOString(),first??plan.binding.started_at);
  assert.equal(new Date(p.started_at).toISOString(),first&&plan.action==='installation'?first:plan.placement.started_at);
  const bank=source.sales.filter(s=>s.type==='CASHLESS');
  const stored=(await client.query(`SELECT provider_transaction_id,amount,occurred_at,match_status,matched_machine_number FROM cashless_transactions
   WHERE provider='ivend' AND provider_transaction_id=ANY($1::text[])`,[bank.map(s=>String(s.id))])).rows;
  assert.equal(stored.length,bank.length);
  for(const s of stored){const raw=bank.find(x=>String(x.id)===s.provider_transaction_id);assert.equal(cents(s.amount),cents(raw.price));assert.equal(new Date(s.occurred_at).getTime(),raw.createdAt);assert.equal(s.match_status,'MATCHED');assert.equal(s.matched_machine_number,plan.machineNumber);}
  const cashIds=source.sales.filter(s=>s.type==='CASH').map(s=>String(s.id));
  assert.equal((await client.query("SELECT count(*)::int AS count FROM cashless_transactions WHERE provider='ivend' AND provider_transaction_id=ANY($1::text[])",[cashIds])).rows[0].count,0,'Cash receipt imported as cashless');
  const stats=(await client.query(`WITH chain AS (
    SELECT s.machine_number,s.placement_id,s.occurred_at,coalesce(lag(s.occurred_at) OVER(PARTITION BY s.placement_id ORDER BY s.occurred_at,s.id),p.started_at) AS period_start
    FROM services s JOIN machine_placements p ON p.id=s.placement_id WHERE s.machine_number=$1
   ) SELECT count(*)::int AS count,coalesce(sum(t.amount),0) AS total,
    coalesce(sum(t.amount) FILTER(WHERE EXISTS(SELECT 1 FROM chain s WHERE t.occurred_at>=s.period_start AND t.occurred_at<s.occurred_at)),0) AS closed,
    coalesce(sum(t.amount) FILTER(WHERE NOT EXISTS(SELECT 1 FROM chain s WHERE t.occurred_at>=s.period_start AND t.occurred_at<s.occurred_at)),0) AS open
    FROM cashless_transactions t WHERE t.provider='ivend' AND t.provider_transaction_id=ANY($2::text[])`,[plan.machineNumber,bank.map(s=>String(s.id))])).rows[0];
  targets.push({serial:plan.serial,machine:plan.machineNumber,installation:p.started_at,binding:b.started_at,firstReceipt:first,cashReceiptCount:source.sales.filter(s=>s.type==='CASH').length,...stats});
 }
 const mismatch=(await client.query(`WITH chain AS (
 SELECT s.*,coalesce(lag(s.occurred_at) OVER(PARTITION BY s.placement_id ORDER BY s.occurred_at,s.id),p.started_at) AS period_start
 FROM services s JOIN machine_placements p ON p.id=s.placement_id WHERE s.machine_number=ANY($1::text[])
 )SELECT id FROM chain s WHERE s.cashless_amount<>coalesce((SELECT sum(t.amount) FROM cashless_transactions t WHERE t.match_status='MATCHED' AND t.matched_machine_number=s.machine_number AND t.occurred_at>=s.period_start AND t.occurred_at<s.occurred_at),0)`,[config.targets.map(t=>t.machineNumber)])).rows;
 assert.equal(mismatch.length,0);
 const report=await ownerMonthReport(client,SYSTEM_ACTOR,config.reportMonth);
 const oldAfter=(await client.query(`SELECT t.serial,b.machine_number,b.ended_at,count(c.id)::int AS count,coalesce(sum(c.amount),0) AS amount
 FROM terminals t JOIN terminal_bindings b ON b.terminal_id=t.id LEFT JOIN cashless_transactions c ON c.terminal_external_id=t.serial AND c.occurred_at>=b.ended_at
 WHERE t.serial=ANY($1::text[]) AND b.ended_at IS NOT NULL GROUP BY t.serial,b.id ORDER BY t.serial`,[config.source.targets.filter(source=>!config.targets.some(target=>target.serial===source.serial)).map(source=>source.serial)])).rows;
 const parser=(await client.query("SELECT id,status,finished_at FROM parser_runs WHERE provider='ivend' ORDER BY id DESC LIMIT 1")).rows[0];
 const admin=(await client.query("SELECT id,login,role FROM staff WHERE role='ADMIN' AND is_active ORDER BY id LIMIT 1")).rows[0];
 await client.query('COMMIT');
 await app.ready();
 const token=app.jwt.sign({sub:admin.id,login:admin.login,role:admin.role,purpose:'automation'},{expiresIn:'60s'});
 const reportQuery=new URLSearchParams({year:String(config.reportMonth.year),month:String(config.reportMonth.month)});
 const response=await fetch('https://2.apixspb.ru/api/reports/owner-month?'+reportQuery,{headers:{authorization:`Bearer ${token}`,'cache-control':'no-cache'}});
 assert.equal(response.status,200);const published=await response.json();
 assert.equal(published.cashless,report.cashless);assert.equal(published.revenue,report.revenue);
 const rows=published.machineRows.filter(r=>config.targets.some(t=>t.machineNumber===r.machineNumber));
 const sourceCashless=config.targets.flatMap(target=>config.source.targets.find(source=>source.serial===target.serial).sales.filter(sale=>sale.type==='CASHLESS'));
 assert.equal(targets.reduce((sum,t)=>sum+t.count,0),sourceCashless.length);
 assert.equal(targets.reduce((sum,t)=>sum+cents(t.total),0n),sourceCashless.reduce((sum,sale)=>sum+cents(sale.price),0n));
 console.log(JSON.stringify({checkedAt:new Date().toISOString(),targets,independentServiceMismatches:0,oldAfter,parser,apiReport:{status:response.status,cashless:published.cashless,revenue:published.revenue,machineRows:rows},cashlessTotal:money(targets.reduce((sum,t)=>sum+cents(t.total),0n)),closedTotal:money(targets.reduce((sum,t)=>sum+cents(t.closed),0n)),openTotal:money(targets.reduce((sum,t)=>sum+cents(t.open),0n))}));
}finally{client.release();await app.close();await pool.end();}
