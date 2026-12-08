/** Read-only GET /api/dashboard/terminal-monitoring; mirrored by web. */
export interface TerminalMonitoringRow {
  machineNumber: string;
  address: string;
  terminalSerial: string;
  lastSeenAt: string | null;
  lastCashlessSaleAt: string | null;
  offlineNow: boolean;
  offlineMinutes24h: number;
  outages24h: number;
  problemDays7d: number;
  historyIncomplete: boolean;
  noSales24h: boolean;
}

export interface TerminalMonitoringReport {
  checkedAt: string | null;
  lastAttemptAt: string | null;
  sourceEnabled: boolean;
  stale: boolean;
  updateFailed: boolean;
  totalBound: number;
  unavailableCount: number;
  problems: TerminalMonitoringRow[];
  noSales: TerminalMonitoringRow[];
}
