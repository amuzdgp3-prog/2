import { pool, withTransaction } from '../db/pool.js';
import { DAY } from '../domain/terminalConnectivity.js';
import { ivendLogin } from '../integrations/ivend.js';
import { fetchIvendConnectionEvents, fetchIvendMonitorStates } from '../integrations/ivendMonitoring.js';

const timestamp = (value: number | null): string | null => {
  if (value === null || value === 0) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > Date.now() + 60_000) throw Error('Invalid monitoring timestamp');
  return new Date(value).toISOString();
};

/** Short DB lease; network calls never hold a transaction or pooled connection. */
export async function runTerminalMonitoringSync(): Promise<{ skipped: boolean; failed?: boolean }> {
  const at = new Date();
  const prep = await withTransaction(async client => {
    const settings = (await client.query<{ is_enabled: boolean; login: string | null; password: string | null }>(
      `SELECT is_enabled, login, password FROM parser_settings WHERE provider = 'ivend'`,
    )).rows[0];
    if (!settings?.is_enabled || !settings.login || !settings.password) return null;
    const lease = (await client.query<{ last_success_at: Date | null; history_from: Date | null }>(
      `UPDATE terminal_monitor_sync SET last_attempt_at = $1, running_since = $1
       WHERE id AND (running_since IS NULL OR running_since < $1::timestamptz - interval '10 minutes')
         AND (last_attempt_at IS NULL OR last_attempt_at <= $1::timestamptz - interval '5 minutes')
       RETURNING last_success_at, history_from`, [at],
    )).rows[0];
    if (!lease) return null;
    const bindings = (await client.query<{ id: number; terminal_id: number; serial: string }>(
      `SELECT b.id, t.id AS terminal_id, t.serial FROM terminal_bindings b
       JOIN terminals t ON t.id = b.terminal_id JOIN machines m ON m.machine_number = b.machine_number
       JOIN machine_placements p ON p.machine_number = m.machine_number AND p.ended_at IS NULL AND p.started_at <= $1
       WHERE b.ended_at IS NULL AND b.started_at <= $1 AND m.status = 'ACTIVE' AND t.status = 'INSTALLED'`, [at],
    )).rows;
    return { settings, lease, bindings };
  });
  if (!prep) return { skipped: true };
  try {
    const until = at.getTime();
    const from = Math.max(until - 8 * DAY, (prep.lease.last_success_at?.getTime() ?? until - 8 * DAY) - 3_600_000);
    const continuous = prep.lease.last_success_at && prep.lease.last_success_at.getTime() >= until - 8 * DAY;
    const historyFrom = continuous && prep.lease.history_from ? prep.lease.history_from : new Date(from);
    let states: Awaited<ReturnType<typeof fetchIvendMonitorStates>> = [];
    let events: Awaited<ReturnType<typeof fetchIvendConnectionEvents>> = [];
    if (prep.bindings.length) {
      const auth = await ivendLogin(prep.settings.login!, prep.settings.password!);
      if (!auth.ok || !auth.token) throw Error('Monitoring login failed');
      states = await fetchIvendMonitorStates(auth.token);
      events = await fetchIvendConnectionEvents(auth.token, from, until);
    }
    const bySerial = new Map<string, (typeof states)[number]>();
    for (const state of states) {
      const serial = state.controller?.uid;
      if (!serial) continue;
      if (bySerial.has(serial)) throw Error('Duplicate monitoring terminal');
      bySerial.set(serial, state);
    }
    await withTransaction(async client => {
      const locked = await client.query('SELECT id FROM terminal_monitor_sync WHERE id AND running_since = $1 FOR UPDATE', [at]);
      if (!locked.rowCount) throw Error('Monitoring lease expired');
      // Recheck bindings after the fetch: a transfer during network work invalidates that snapshot.
      const current = new Map((await client.query<{ id: number; terminal_id: number }>(
        `SELECT id, terminal_id FROM terminal_bindings WHERE ended_at IS NULL AND id = ANY($1::bigint[])`,
        [prep.bindings.map(b => b.id)],
      )).rows.map(b => [b.id, b.terminal_id]));
      const relevant = new Map(prep.bindings.filter(b => current.has(b.id)).map(b => [b.serial, b]));
      for (const binding of relevant.values()) {
        const state = bySerial.get(binding.serial);
        await client.query(
          `INSERT INTO terminal_monitor_states (terminal_id, binding_id, last_seen_at, last_cashless_sale_at, observed_at, provider_missing)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (terminal_id) DO UPDATE SET
           binding_id = EXCLUDED.binding_id, last_seen_at = EXCLUDED.last_seen_at,
           last_cashless_sale_at = EXCLUDED.last_cashless_sale_at, observed_at = EXCLUDED.observed_at, provider_missing = EXCLUDED.provider_missing`,
          [binding.terminal_id, binding.id, state ? timestamp(state.connectionStatus) : null,
            state ? timestamp(state.lastSaleCashlessTime) : null, at, !state],
        );
      }
      for (const event of events) {
        const binding = relevant.get(event.machine?.controller?.uid ?? '');
        const kind = event.message === 'Пропала связь' ? 'LOST' : event.message === 'Связь восстановлена' ? 'RESTORED' : null;
        if (!binding || !kind) continue;
        await client.query(`INSERT INTO terminal_monitor_events (terminal_id, occurred_at, kind) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
          [binding.terminal_id, new Date(event.createdAt), kind]);
      }
      await client.query(`DELETE FROM terminal_monitor_events WHERE occurred_at < $1::timestamptz - interval '35 days'`, [at]);
      await client.query(`UPDATE terminal_monitor_sync SET last_success_at = $1, history_from = $2, running_since = NULL, update_failed = FALSE WHERE id`, [at, historyFrom]);
    });
    return { skipped: false };
  } catch {
    // Neither provider response bodies nor credentials are persisted or logged.
    await pool.query(`UPDATE terminal_monitor_sync SET running_since = NULL, update_failed = TRUE WHERE id AND running_since = $1`, [at]);
    return { skipped: false, failed: true };
  }
}
