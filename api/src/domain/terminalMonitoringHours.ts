const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MOSCOW_OFFSET = 3 * HOUR;
const START = 8 * HOUR;
const END = 22.5 * HOUR;

export const moscowDayStart = (at: number): number => Math.floor((at + MOSCOW_OFFSET) / DAY) * DAY - MOSCOW_OFFSET;

/** Daily monitoring window [08:00, 22:30) Moscow; nights contribute no elapsed time. */
export function isMonitoringHour(at: number): boolean {
  const time = at - moscowDayStart(at);
  return time >= START && time < END;
}

export function monitoringDuration(from: number, to: number): number {
  let total = 0;
  for (let day = moscowDayStart(from); day < to; day += DAY) {
    total += Math.max(0, Math.min(to, day + END) - Math.max(from, day + START));
  }
  return total;
}

/** First instant after one monitored hour, carrying the remainder over the night. */
export function afterMonitoringHour(from: number): number {
  const day = moscowDayStart(from);
  const start = Math.max(from, day + START);
  if (start >= day + END) return day + DAY + START + HOUR;
  const available = day + END - start;
  return available >= HOUR ? start + HOUR : day + DAY + START + HOUR - available;
}
