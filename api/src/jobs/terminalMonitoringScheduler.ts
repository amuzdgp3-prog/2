import { runTerminalMonitoringSync } from '../commands/terminalMonitoring.js';

/** Only started by the process entrypoint. A DB lease also protects multiple API processes. */
export function startTerminalMonitoringScheduler(): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const result = await runTerminalMonitoringSync();
      if (result.failed) console.error('iVend monitoring update failed; retry in 5 minutes');
    } catch { console.error('iVend monitoring unavailable; retry in 5 minutes'); }
    finally { running = false; }
  };
  void tick();
  // The DB lease enforces 5-minute provider polling. A minute tick preserves
  // that cadence when the process restarts just before the next fetch is due.
  const timer = setInterval(() => { void tick(); }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
