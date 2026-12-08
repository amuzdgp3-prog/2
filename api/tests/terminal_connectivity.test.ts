import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectionMetrics, DAY, HOUR, type ConnectionEvent } from '../src/domain/terminalConnectivity.js';

const now = Date.parse('2026-12-08T14:00:00Z');
const metrics = (events: ConnectionEvent[], extra = {}) => connectionMetrics({
  now, bindingStart: now - 30 * DAY, historyFrom: now - 8 * DAY, lastSeen: now - 60_000, events, ...extra,
});

test('restored terminals retain the sum of separate outages, merging duplicate events', () => {
  const result = metrics([
    { at: now - 6 * HOUR, kind: 'LOST' }, { at: now - 5.9 * HOUR, kind: 'LOST' },
    { at: now - 4.5 * HOUR, kind: 'RESTORED' },
    { at: now - 3 * HOUR, kind: 'LOST' }, { at: now - 1.5 * HOUR, kind: 'RESTORED' },
  ]);
  assert.equal(result.offlineNow, false);
  assert.equal(result.offlineMinutes24h, 180);
  assert.equal(result.outages24h, 2);
  assert.equal(result.problemDays7d, 1);
});

test('ongoing journal loss and observed silence do not double count; exact hour is not offline', () => {
  const result = metrics([{ at: now - 3 * HOUR, kind: 'LOST' }], { lastSeen: now - 4 * HOUR });
  assert.equal(result.offlineMinutes24h, 180);
  assert.equal(result.outages24h, 1);
  assert.equal(result.offlineNow, true);
  assert.equal(metrics([], { lastSeen: now - HOUR }).offlineNow, false);
});

test('outages are clipped to rolling 24h and to a new binding', () => {
  const events: ConnectionEvent[] = [{ at: now - 26 * HOUR, kind: 'LOST' }, { at: now - 23 * HOUR, kind: 'RESTORED' }];
  assert.equal(metrics(events).offlineMinutes24h, 60);
  assert.equal(metrics(events, { bindingStart: now - 2 * HOUR }).offlineMinutes24h, 0);
  assert.equal(metrics([], { bindingStart: now - 30 * 60_000, lastSeen: now - DAY }).offlineNow, false);
});

test('a fresh device message closes an unpaired journal loss', () => {
  const result = metrics([{ at: now - 4 * HOUR, kind: 'LOST' }], { lastSeen: now - HOUR / 2 });
  assert.equal(result.offlineMinutes24h, 210);
  assert.equal(result.offlineNow, false);
});

test('an outage spanning a transfer counts only the time on the new placement', () => {
  const result = metrics([
    { at: now - 5 * HOUR, kind: 'LOST' }, { at: now - HOUR, kind: 'RESTORED' },
  ], { bindingStart: now - 3 * HOUR });
  assert.equal(result.offlineMinutes24h, 120);
  assert.equal(result.outages24h, 1);
  assert.equal(result.offlineNow, false);
});

test('Moscow calendar days are counted independently; incomplete leading history is explicit', () => {
  const result = metrics([{ at: now - 3 * DAY, kind: 'LOST' }, { at: now - 2 * HOUR, kind: 'RESTORED' }]);
  assert.equal(result.problemDays7d, 4);
  assert.equal(metrics([{ at: now - 2 * HOUR, kind: 'RESTORED' }]).historyIncomplete, true);
  assert.equal(metrics([]).historyIncomplete, false);
});
