import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { authHeader, bootstrap, installTestMachine, pool, type TestContext } from './helpers.js';

describe('дата установки в ошибке переноса терминала', () => {
  let context: TestContext;
  let terminalId: number;

  before(async () => {
    context = await bootstrap();
    for (const [machineNumber, startedAt] of [
      ['PM-OLD', '2026-01-01T08:00:00Z'],
      ['PM-SECONDS', '2026-03-10T09:34:27.123Z'],
      ['PM-EXACT', '2026-03-10T21:15:00Z'],
      ['PM-GAP', '2026-01-10T09:00:00Z'],
      ['PM-CLOSED', '2026-01-10T09:00:00Z'],
      ['PM-MICRO', '2026-03-10T09:34:00Z'],
    ]) {
      await installTestMachine(context, { machineNumber, startedAt, pricePerGame: 10 });
    }
    await pool.query(`UPDATE machine_placements SET ended_at = '2026-01-20T09:00:00Z'
                      WHERE machine_number IN ('PM-GAP', 'PM-CLOSED')`);
    await pool.query(`INSERT INTO machine_placements
      (machine_number, location_id, started_at, initial_game_counter, initial_prize_counter)
      SELECT machine_number, location_id, '2026-03-20T09:15:17Z', 0, 0
      FROM machine_placements WHERE machine_number = 'PM-GAP'`);
    await pool.query(`UPDATE machine_placements SET started_at = '2026-03-10T09:34:00.000123Z'
                      WHERE machine_number = 'PM-MICRO'`);
    const created = await context.app.inject({
      method: 'POST', url: '/api/terminals', headers: authHeader(context.adminToken),
      payload: { serial: 'PM-TERMINAL', provider: 'demo' },
    });
    assert.equal(created.statusCode, 200, created.body);
    terminalId = created.json().id;
    const bound = await bind('PM-OLD', '2026-01-05T00:00:00Z');
    assert.equal(bound.statusCode, 200, bound.body);
  });

  after(async () => { await context.app.close(); });

  const bind = (machineNumber: string, startedAt: string) => context.app.inject({
    method: 'POST', url: '/api/terminals/bind', headers: authHeader(context.adminToken),
    payload: { terminalId, machineNumber, startedAt },
  });
  const message = async (machineNumber: string, startedAt: string) => {
    const response = await bind(machineNumber, startedAt);
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().error, 'NO_PLACEMENT_AT_TIME');
    return response.json().message as string;
  };

  it('показывает точную установку в МСК и предлагает следующую допустимую минуту без изменения привязки и аудита', async () => {
    const snapshot = async () => (await pool.query(`
      SELECT (SELECT to_jsonb(t) FROM terminals t WHERE id = $1) AS terminal,
             (SELECT jsonb_agg(b ORDER BY b.id) FROM terminal_bindings b WHERE terminal_id = $1) AS bindings,
             (SELECT count(*)::int FROM audit_log) AS audit_count`, [terminalId])).rows[0];
    const before = await snapshot();
    assert.equal(await message('PM-SECONDS', '2026-03-10T09:00:00Z'),
      'На выбранную дату и время аппарат № PM-SECONDS не был установлен. '
      + 'Аппарат установлен 10.03.2026 в 12:34:27 (МСК). '
      + 'Выберите дату и время переноса не раньше 10.03.2026 в 12:35 (МСК).');
    assert.deepEqual(await snapshot(), before);
  });

  it('при установке ровно в минуту предлагает ту же минуту с правильной датой МСК', async () => {
    assert.equal(await message('PM-EXACT', '2026-03-10T20:00:00Z'),
      'На выбранную дату и время аппарат № PM-EXACT не был установлен. '
      + 'Аппарат установлен 11.03.2026 в 00:15:00 (МСК). '
      + 'Выберите дату и время переноса не раньше 11.03.2026 в 00:15 (МСК).');
  });

  it('не теряет доли секунды БД при расчёте допустимой минуты', async () => {
    const text = await message('PM-MICRO', '2026-03-10T09:34:00Z');
    assert.ok(text.includes('не раньше 10.03.2026 в 12:35 (МСК)'), text);
  });

  it('в промежутке между установками показывает ближайшую следующую установку', async () => {
    const text = await message('PM-GAP', '2026-02-01T09:00:00Z');
    assert.ok(text.includes('Аппарат установлен 20.03.2026 в 12:15:17 (МСК)'), text);
    assert.ok(text.includes('не раньше 20.03.2026 в 12:16 (МСК)'), text);
    assert.ok(!text.includes('10.01.2026'), text);
  });

  it('после закрытой установки показывает её границы и исключает момент снятия', async () => {
    assert.equal(await message('PM-CLOSED', '2026-02-01T09:00:00Z'),
      'На выбранную дату и время аппарат № PM-CLOSED не был установлен. '
      + 'Период установки: с 10.01.2026 в 12:00:00 (МСК) до 20.01.2026 в 12:00:00 (МСК). '
      + 'Выберите время внутри этого периода, до момента снятия аппарата.');
  });

  it('при отсутствии установок объясняет, что аппарат сначала нужно установить', async () => {
    assert.equal(await message('PM-NONE', '2026-02-01T09:00:00Z'),
      'У аппарата № PM-NONE нет установок. Сначала установите аппарат на точке, затем выберите дату и время переноса терминала.');
  });

  it('позволяет перенести терминал на минуту, предложенную в сообщении', async () => {
    const response = await bind('PM-SECONDS', '2026-03-10T09:35:00Z');
    assert.equal(response.statusCode, 200, response.body);
    const current = await pool.query('SELECT machine_number, started_at FROM terminal_bindings WHERE terminal_id = $1 AND ended_at IS NULL', [terminalId]);
    assert.equal(current.rows[0].machine_number, 'PM-SECONDS');
    assert.equal(current.rows[0].started_at.toISOString(), '2026-03-10T09:35:00.000Z');
  });
});
