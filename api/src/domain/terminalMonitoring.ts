import type { Client } from '../db/pool.js';
import type { Actor } from '../lib/audit.js';
import { machineScopePredicate } from '../lib/scope.js';
import { connectionMetrics, DAY } from './terminalConnectivity.js';
import type { TerminalMonitoringReport, TerminalMonitoringRow } from './terminalMonitoringTypes.js';

interface BoundState {
  terminal_id: number; serial: string; machine_number: string; address: string;
  binding_start: Date; observed_at: Date | null; last_seen_at: Date | null;
  last_cashless_sale_at: Date | null; provider_missing: boolean | null;
}

export async function loadTerminalMonitoring(client: Client, actor: Actor, now = new Date()): Promise<TerminalMonitoringReport> {
  const sync = (await client.query<{
    last_success_at: Date | null; last_attempt_at: Date | null; history_from: Date | null; update_failed: boolean; enabled: boolean;
  }>(`SELECT s.*, COALESCE(p.is_enabled AND p.login IS NOT NULL AND p.password IS NOT NULL, FALSE) AS enabled
      FROM terminal_monitor_sync s LEFT JOIN parser_settings p ON p.provider = 'ivend' WHERE s.id`)).rows[0];
  const scope = machineScopePredicate(actor, 'm.machine_number', 1);
  const bindings = (await client.query<BoundState>(
    `SELECT b.terminal_id, t.serial, b.machine_number, COALESCE(NULLIF(l.address, ''), l.name) AS address,
            GREATEST(b.started_at, p.started_at) AS binding_start,
            s.observed_at, s.last_seen_at, s.last_cashless_sale_at, s.provider_missing
     FROM terminal_bindings b JOIN terminals t ON t.id = b.terminal_id
     JOIN machines m ON m.machine_number = b.machine_number
     JOIN machine_placements p ON p.machine_number = m.machine_number AND p.ended_at IS NULL AND p.started_at <= now()
     JOIN locations l ON l.id = p.location_id
     LEFT JOIN terminal_monitor_states s ON s.terminal_id = t.id AND s.binding_id = b.id
     WHERE b.ended_at IS NULL AND b.started_at <= now() AND m.status = 'ACTIVE' AND t.status = 'INSTALLED' AND ${scope.sql}`,
    scope.params,
  )).rows;
  const asOf = Math.min(now.getTime(), sync?.last_success_at?.getTime() ?? now.getTime());
  const historyFrom = Math.max(asOf - 8 * DAY, sync?.history_from?.getTime() ?? asOf);
  const events = (await client.query<{ terminal_id: number; occurred_at: Date; kind: 'LOST' | 'RESTORED' }>(
    `SELECT terminal_id, occurred_at, kind FROM terminal_monitor_events
     WHERE terminal_id = ANY($1::bigint[]) AND occurred_at >= $2 AND occurred_at <= $3 ORDER BY occurred_at, kind`,
    [bindings.map(b => b.terminal_id), new Date(historyFrom), new Date(asOf)],
  )).rows;
  const byTerminal = new Map<number, Array<{ at: number; kind: 'LOST' | 'RESTORED' }>>();
  for (const event of events) {
    const rows = byTerminal.get(event.terminal_id) ?? [];
    rows.push({ at: event.occurred_at.getTime(), kind: event.kind });
    byTerminal.set(event.terminal_id, rows);
  }
  let unavailableCount = 0;
  const rows: TerminalMonitoringRow[] = [];
  for (const binding of bindings) {
    if (!binding.observed_at || binding.provider_missing || !binding.last_seen_at || binding.binding_start.getTime() > asOf) {
      unavailableCount++;
      continue;
    }
    const bindingStart = binding.binding_start.getTime();
    const lastSale = binding.last_cashless_sale_at?.getTime() ?? bindingStart;
    rows.push({
      machineNumber: binding.machine_number, address: binding.address, terminalSerial: binding.serial,
      lastSeenAt: binding.last_seen_at.toISOString(),
      lastCashlessSaleAt: lastSale >= bindingStart && binding.last_cashless_sale_at ? binding.last_cashless_sale_at.toISOString() : null,
      ...connectionMetrics({ now: asOf, bindingStart, historyFrom, lastSeen: binding.last_seen_at.getTime(), events: byTerminal.get(binding.terminal_id) ?? [] }),
      noSales24h: asOf - Math.max(bindingStart, lastSale) >= DAY,
    });
  }
  const compare = (a: TerminalMonitoringRow, b: TerminalMonitoringRow) =>
    Number(b.offlineNow) - Number(a.offlineNow) || b.offlineMinutes24h - a.offlineMinutes24h || a.machineNumber.localeCompare(b.machineNumber, 'ru', { numeric: true });
  return {
    checkedAt: sync?.last_success_at?.toISOString() ?? null, lastAttemptAt: sync?.last_attempt_at?.toISOString() ?? null,
    sourceEnabled: sync?.enabled ?? false, stale: !sync?.last_success_at || now.getTime() - asOf > 15 * 60_000,
    updateFailed: sync?.update_failed ?? false, totalBound: bindings.length, unavailableCount,
    problems: rows.filter(r => r.offlineNow || r.offlineMinutes24h >= 120).sort(compare),
    noSales: rows.filter(r => r.noSales24h).sort((a, b) => (a.lastCashlessSaleAt ?? '').localeCompare(b.lastCashlessSaleAt ?? '') || compare(a, b)),
  };
}
