import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { authHeader, bootstrap, installTestMachine, pool, type TestContext } from './helpers.js';

describe('сообщение при добавлении существующего номера терминала', () => {
  let context: TestContext;
  const serial = '50987654';
  const address = 'Тестовая улица, дом 12';

  before(async () => {
    context = await bootstrap();
    await installTestMachine(context, { machineNumber: 'DUP-12', pricePerGame: 10 });
    await pool.query(
      'UPDATE machine_placements SET address = $1 WHERE machine_number = $2 AND ended_at IS NULL',
      [address, 'DUP-12'],
    );
    const created = await create(serial);
    assert.equal(created.statusCode, 200, created.body);
    const bound = await context.app.inject({
      method: 'POST', url: '/api/terminals/bind', headers: authHeader(context.adminToken),
      payload: { terminalId: created.json().id, machineNumber: 'DUP-12', startedAt: '2026-02-01T00:00:00Z' },
    });
    assert.equal(bound.statusCode, 200, bound.body);
  });

  after(async () => { await context.app.close(); });

  const create = (value: string, token?: string) => context.app.inject({
    method: 'POST', url: '/api/terminals', headers: authHeader(token ?? context.adminToken),
    payload: { serial: value, provider: 'demo' },
  });

  it('показывает номер аппарата и текущий адрес, не меняя терминал, привязку и аудит', async () => {
    const snapshot = async () => (await pool.query(
      `SELECT (SELECT jsonb_agg(t) FROM terminals t) AS terminals,
              (SELECT jsonb_agg(b) FROM terminal_bindings b) AS bindings,
              (SELECT count(*)::int FROM audit_log) AS audit_count`,
    )).rows[0];
    const before = await snapshot();
    const response = await create(`  ${serial}  `);
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().error, 'CONSTRAINT_VIOLATION');
    assert.equal(response.json().message, `Данный терминал уже стоит на аппарате № DUP-12, ${address}`);
    assert.deepEqual(await snapshot(), before);
  });

  it('при пустом адресе установки показывает название точки', async () => {
    await pool.query("UPDATE machine_placements SET address = '   ' WHERE machine_number = 'DUP-12'");
    try {
      const response = await create(serial);
      assert.equal(response.statusCode, 409, response.body);
      assert.equal(response.json().message, 'Данный терминал уже стоит на аппарате № DUP-12, Точка DUP-12');
    } finally {
      await pool.query('UPDATE machine_placements SET address = $1 WHERE machine_number = $2', [address, 'DUP-12']);
    }
  });

  it('отдельно сообщает о существующем терминале на складе', async () => {
    assert.equal((await create('50987655')).statusCode, 200);
    const response = await create('50987655');
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().message, 'Данный терминал уже существует и находится на складе');
  });

  it('отдельно сообщает о терминале, выведенном из оборота', async () => {
    const created = await create('50987656');
    assert.equal(created.statusCode, 200, created.body);
    const retired = await context.app.inject({
      method: 'DELETE', url: `/api/terminals/${created.json().id}`, headers: authHeader(context.adminToken),
    });
    assert.equal(retired.statusCode, 200, retired.body);
    const response = await create('50987656');
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().message, 'Данный терминал уже существует и выведен из оборота');
  });

  it('при двух одновременных добавлениях сохраняет одну запись и понятную ошибку', async () => {
    const responses = await Promise.all([create('50987657'), create('50987657')]);
    assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 409]);
    assert.equal(responses.find((response) => response.statusCode === 409)?.json().message,
      'Данный терминал уже существует и находится на складе');
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM terminals WHERE serial = '50987657'")).rows[0].count, 1);
  });

  it('технику по-прежнему запрещено добавлять терминалы', async () => {
    const response = await create(serial, context.technicianToken);
    assert.equal(response.statusCode, 403, response.body);
    assert.equal(response.json().error, 'FORBIDDEN');
  });

  it('после переноса сообщает новый аппарат и адрес вместо закрытой привязки', async () => {
    await installTestMachine(context, { machineNumber: 'DUP-13', pricePerGame: 10 });
    await pool.query("UPDATE machine_placements SET address = 'Новая улица, дом 13' WHERE machine_number = 'DUP-13'");
    const terminalId = (await pool.query('SELECT id FROM terminals WHERE serial = $1', [serial])).rows[0].id;
    const moved = await context.app.inject({
      method: 'POST', url: '/api/terminals/bind', headers: authHeader(context.adminToken),
      payload: { terminalId, machineNumber: 'DUP-13', startedAt: '2026-03-01T00:00:00Z' },
    });
    assert.equal(moved.statusCode, 200, moved.body);
    const response = await create(serial);
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().message, 'Данный терминал уже стоит на аппарате № DUP-13, Новая улица, дом 13');
  });
});
