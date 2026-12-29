import test from 'node:test';
import assert from 'node:assert/strict';
import { allocate, computeCosts } from './service-cost-allocation.mjs';

test('proportional shares preserve exact cents and break equal remainders by key', () => {
  assert.deepEqual(allocate(100, [{number:'a',revenue:1},{number:'b',revenue:3}]), new Map([['a',25],['b',75]]));
  const result=allocate(1,[{number:'c',revenue:1},{number:'b',revenue:1},{number:'a',revenue:1}]);
  assert.equal(result.get('a'),1);assert.equal(result.get('b'),0);assert.equal(result.get('c'),0);
  assert.deepEqual(allocate(0,[]),new Map());
  assert.throws(()=>allocate(100,[{number:'a',revenue:0}]),/without revenue/);
});

test('modeled costs use actual cost/revenue ratio and start only in authorized month', () => {
  const data={metadata:{read_only:'on',report_from:'2026-08-01',report_to:'2026-09-30'},
    services:[{id:1,machine_number:'a',service_date:'2026-08-10',toy_cost:'20',revenue:'100'},
      {id:2,machine_number:'a',service_date:'2026-09-10',toy_cost:'40',revenue:'200'}],
    distributions:[{service_id:1,quantity:1,unit_cost_snapshot:'20',amount:'20'},
      {service_id:2,quantity:2,unit_cost_snapshot:'20',amount:'40'}],
    controls:[{machine_number:'a',month:'2026-08',services:1,revenue:'100',toy_cost:'20',distribution_cost:'20',mismatch_services:0},
      {machine_number:'a',month:'2026-09',services:1,revenue:'200',toy_cost:'40',distribution_cost:'40',mismatch_services:0}]};
  const cohort={members:[{number:'a',group:'g',plan_revenue:{}},
    {number:'b',group:'g',plan_revenue:{'2026-08':100,'2026-09':100}}]};
  const adjustments={eligible_group:'g',monthly_extra_costs:{'2026-08':'10','2026-09':'10'},modeled_machines:['b'],model_start:'2026-09'};
  const result=computeCosts(data,cohort,adjustments);
  assert.equal(result.extra,2000);assert.equal(result.base,8000);assert.equal(result.total,10000);
  const record=(n,m)=>result.records.find(r=>r.number===n&&r.month===m);
  assert.equal(record('b','2026-08').available,false);
  assert.equal(record('b','2026-08').total,0);
  assert.equal(record('a','2026-09').total,4667);
  assert.equal(record('b','2026-09').total,2333);
  data.services[0].toy_cost='21';
  assert.throws(()=>computeCosts(data,cohort,adjustments));
});
