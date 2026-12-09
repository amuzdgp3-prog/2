import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectionMetrics, DAY, HOUR, type ConnectionEvent } from '../src/domain/terminalConnectivity.js';
import { afterMonitoringHour, isMonitoringHour, monitoringDuration } from '../src/domain/terminalMonitoringHours.js';

const at = (day: number, time: string) => Date.parse(`2026-12-${String(day).padStart(2, '0')}T${time}:00+03:00`);
const metrics = (now: number, events: ConnectionEvent[], lastSeen = now - 60_000, bindingStart = now - 30 * DAY) =>
  connectionMetrics({ now, events, lastSeen, bindingStart, historyFrom: now - 8 * DAY });

test('Moscow monitoring starts at 08:00 and stops at 22:30, independent of process timezone', () => {
  assert.equal(isMonitoringHour(at(9, '07:59')), false);
  assert.equal(isMonitoringHour(at(9, '08:00')), true);
  assert.equal(isMonitoringHour(at(9, '22:29')), true);
  assert.equal(isMonitoringHour(at(9, '22:30')), false);
  assert.equal(monitoringDuration(at(9, '07:59'), at(9, '08:01')), 60_000);
  assert.equal(monitoringDuration(at(9, '22:29'), at(9, '22:31')), 60_000);
  assert.equal(monitoringDuration(at(9, '22:31'), at(9, '22:29')), 0);
});

test('a whole night contributes zero to duration, outage count and problem days', () => {
  const result = metrics(at(9, '10:00'), [
    { at: at(8, '23:00'), kind: 'LOST' }, { at: at(9, '07:00'), kind: 'RESTORED' },
  ]);
  assert.equal(result.offlineMinutes24h, 0);
  assert.equal(result.outages24h, 0);
  assert.equal(result.problemDays7d, 0);
  assert.equal(result.offlineNow, false);
});

test('22:00–08:30 counts only 30 evening minutes and 30 morning minutes', () => {
  const result = metrics(at(9, '10:00'), [
    { at: at(8, '22:00'), kind: 'LOST' }, { at: at(9, '08:30'), kind: 'RESTORED' },
  ]);
  assert.equal(result.offlineMinutes24h, 60);
  assert.equal(result.outages24h, 1);
  assert.equal(result.problemDays7d, 0);
});

test('the one-hour silence grace carries over closing time without counting the night', () => {
  assert.equal(afterMonitoringHour(at(8, '22:00')), at(9, '08:30'));
  assert.equal(afterMonitoringHour(at(8, '21:45')), at(9, '08:15'));
  assert.equal(afterMonitoringHour(at(8, '22:30')), at(9, '09:00'));
  assert.equal(afterMonitoringHour(at(9, '07:00')), at(9, '09:00'));
  assert.equal(metrics(at(9, '08:30'), [], at(8, '22:00')).offlineNow, false);
  const delayed = metrics(at(9, '08:31'), [], at(8, '22:00'));
  assert.equal(delayed.offlineNow, true);
  assert.equal(delayed.offlineMinutes24h, 1);
});

test('a terminal last seen at night gets a full monitored hour after opening', () => {
  assert.equal(metrics(at(9, '07:59'), [], at(9, '01:00')).offlineNow, false);
  assert.equal(metrics(at(9, '09:00'), [], at(9, '01:00')).offlineNow, false);
  const result = metrics(at(9, '09:01'), [], at(9, '01:00'));
  assert.equal(result.offlineNow, true);
  assert.equal(result.offlineMinutes24h, 1);
});

test('ongoing journal loss and observed silence merge across the night', () => {
  const result = metrics(at(9, '08:45'), [{ at: at(8, '22:00'), kind: 'LOST' }], at(8, '21:00'));
  assert.equal(result.offlineNow, true);
  assert.equal(result.offlineMinutes24h, 75);
  assert.equal(result.outages24h, 1);
});

test('no current night alert, but a known daytime gap is retained overnight', () => {
  const result = metrics(at(9, '07:00'), [], at(8, '16:00'));
  assert.equal(result.offlineNow, false);
  assert.equal(result.offlineMinutes24h, 330);
  assert.equal(result.problemDays7d, 1);
});

test('multi-day outage counts 14.5 hours per full day and remains a single outage', () => {
  const result = metrics(at(8, '23:00'), [
    { at: at(6, '07:00'), kind: 'LOST' }, { at: at(8, '23:00'), kind: 'RESTORED' },
  ]);
  assert.equal(monitoringDuration(at(6, '07:00'), at(8, '23:00')), 43.5 * HOUR);
  assert.equal(result.offlineMinutes24h, 870);
  assert.equal(result.outages24h, 1);
  assert.equal(result.problemDays7d, 3);
  assert.equal(result.offlineNow, false);
});

test('two-hour daily instability threshold excludes the night portion', () => {
  const result = metrics(at(9, '12:00'), [
    { at: at(8, '22:00'), kind: 'LOST' }, { at: at(9, '09:00'), kind: 'RESTORED' },
  ]);
  assert.equal(result.offlineMinutes24h, 90);
  assert.equal(result.problemDays7d, 0);
});

test('new binding inside an overnight outage starts its own one-hour grace', () => {
  const start = at(8, '22:15');
  assert.equal(metrics(at(9, '08:45'), [], at(8, '22:00'), start).offlineNow, false);
  const result = metrics(at(9, '08:46'), [], at(8, '22:00'), start);
  assert.equal(result.offlineNow, true);
  assert.equal(result.offlineMinutes24h, 1);
});
