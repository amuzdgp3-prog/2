import assert from 'node:assert/strict';
import test from 'node:test';
import { createMachineInstallation, type MachineInstallationInput } from '../src/screens/admin/machines/machineInstallation';

const input: MachineInstallationInput = {
  machineNumber: '7', machineType: 'CRANE', model: '', pricePerGame: '100', counterDivisor: '1.00',
  locationId: 10, address: 'Тестовый адрес', startedAt: '2026-12-27T09:00:00.000Z',
  initialGameCounter: 0, initialPrizeCounter: 0,
};
const assignments = { classifierId: 3, toySetId: 5, terminalId: 9, monthlyRent: '2500' };
const paths = ['/api/machines/install', '/api/classifiers/3/machines', '/api/machines/7/toy-set',
  '/api/terminals/bind', '/api/locations/10/rent'];

test('installs, grants district access and assigns the service toy set before optional terminal and rent', async () => {
  const calls: Array<{ path: string; body: unknown }> = [];
  const task = createMachineInstallation(async (path, body) => { calls.push({ path, body }); }, input, assignments);
  assert.equal(task.installed, false);
  await task.run();
  assert.equal(task.installed, true);
  assert.equal(task.nextStepLabel, undefined);
  assert.deepEqual(calls, [
    { path: paths[0], body: input },
    { path: paths[1], body: { machineNumber: '7' } },
    { path: paths[2], body: { setId: 5 } },
    { path: paths[3], body: { terminalId: 9, machineNumber: '7', startedAt: input.startedAt } },
    { path: paths[4], body: { monthlyAmount: '2500' } },
  ]);
  await task.run();
  assert.equal(calls.length, 5, 'completed operations are not repeated');
});

test('empty optional fields preserve existing installation without assignments or rent changes', async () => {
  const calls: string[] = [];
  await createMachineInstallation(async (path) => { calls.push(path); }, input, {}).run();
  assert.deepEqual(calls, [paths[0]]);
});

for (let failedStep = 0; failedStep < paths.length; failedStep += 1) {
  test(`resumes after a failure at ${paths[failedStep]} without repeating confirmed operations`, async () => {
    const calls: string[] = [];
    let fail = true;
    const task = createMachineInstallation(async (path) => {
      calls.push(path);
      if (fail && path === paths[failedStep]) throw new Error('test failure');
    }, input, assignments);
    await assert.rejects(task.run(), /test failure/);
    assert.deepEqual(calls, paths.slice(0, failedStep + 1), 'no later operation runs after failure');
    assert.equal(task.installed, failedStep > 0);
    assert.ok(task.nextStepLabel);
    fail = false;
    await task.run();
    assert.deepEqual(calls, [...paths.slice(0, failedStep + 1), ...paths.slice(failedStep)]);
    assert.equal(task.nextStepLabel, undefined);
  });
}

test('escapes the machine number in the toy set URL', async () => {
  const calls: string[] = [];
  await createMachineInstallation(async (path) => { calls.push(path); },
    { ...input, machineNumber: 'A/B 1' }, { toySetId: 5 }).run();
  assert.deepEqual(calls, ['/api/machines/install', '/api/machines/A%2FB%201/toy-set']);
});
