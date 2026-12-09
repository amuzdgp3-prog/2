import { afterMonitoringHour, isMonitoringHour, monitoringDuration, moscowDayStart } from './terminalMonitoringHours.js';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export interface ConnectionEvent { at: number; kind: 'LOST' | 'RESTORED' }
interface Interval { from: number; to: number }

/** Durations follow iVend event timestamps, not an assumed physical power-off time. */
export function connectionMetrics(input: {
  now: number; bindingStart: number; historyFrom: number; lastSeen: number | null; events: ConnectionEvent[];
}) {
  const { now, bindingStart, lastSeen } = input;
  const since = Math.max(bindingStart, input.historyFrom);
  // A loss may begin on the previous placement and end on this one. Keep its
  // state transition, then clip duration to the current binding below.
  const events = input.events.filter(e => e.at >= input.historyFrom && e.at <= now)
    .sort((a, b) => a.at - b.at || (a.kind === b.kind ? 0 : a.kind === 'LOST' ? -1 : 1));
  const intervals: Interval[] = [];
  let open: number | null = null;
  let historyIncomplete = events[0]?.kind === 'RESTORED' && events[0].at >= since;
  for (const event of events) {
    if (event.kind === 'LOST') open ??= event.at;
    else if (open !== null) {
      intervals.push({ from: open, to: event.at });
      open = null;
    }
  }
  const observationStart = Math.max(lastSeen ?? now, bindingStart);
  const observedGap = lastSeen !== null && monitoringDuration(observationStart, now) > HOUR;
  const offlineNow = observedGap && isMonitoringHour(now);
  if (open !== null) {
    // A fresh device message is also evidence of restored connectivity when a journal event is late.
    const restored = lastSeen !== null && lastSeen > open;
    intervals.push({ from: open, to: restored ? Math.min(lastSeen, now) : now });
  }
  // Keep the already observed daytime gap overnight, without a new night-time alert.
  if (observedGap) intervals.push({ from: Math.max(since, afterMonitoringHour(observationStart)), to: now });
  // Merge overlapping journal intervals and the currently observed silence; never count twice.
  const merged: Interval[] = [];
  for (const interval of intervals.sort((a, b) => a.from - b.from)) {
    const from = Math.max(since, interval.from);
    if (interval.to <= from) continue;
    const previous = merged.at(-1);
    if (previous && from <= previous.to) previous.to = Math.max(previous.to, interval.to);
    else merged.push({ from, to: interval.to });
  }
  const overlap = (a: Interval, from: number, to: number) => monitoringDuration(Math.max(a.from, from), Math.min(a.to, to));
  const dayStart = moscowDayStart(now);
  let problemDays7d = 0;
  for (let i = 0; i < 7; i++) {
    const from = dayStart - i * DAY;
    if (merged.reduce((sum, interval) => sum + overlap(interval, from, Math.min(from + DAY, now)), 0) >= 2 * HOUR) problemDays7d++;
  }
  if (since > now - 7 * DAY) historyIncomplete = true;
  return {
    offlineNow,
    offlineMinutes24h: Math.floor(merged.reduce((sum, interval) => sum + overlap(interval, now - DAY, now), 0) / 60_000),
    outages24h: merged.filter(interval => overlap(interval, now - DAY, now) > 0).length,
    problemDays7d, historyIncomplete,
  };
}
