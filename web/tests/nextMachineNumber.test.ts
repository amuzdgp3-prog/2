import assert from 'node:assert/strict';
import test from 'node:test';
import { nextMachineNumber } from '../src/screens/admin/machines/nextMachineNumber';

test('starts at 1 for an empty fleet', () => {
  assert.equal(nextMachineNumber([]), '1');
});

test('finds the first gap rather than the number after the maximum', () => {
  assert.equal(nextMachineNumber(['5', '1', '3', '2']), '4');
  assert.equal(nextMachineNumber(['2', '3']), '1');
});

test('advances after a contiguous sequence and a newly issued number', () => {
  assert.equal(nextMachineNumber(['1', '2', '3']), '4');
  assert.equal(nextMachineNumber(['1', '2', '3', '4']), '5');
});

test('treats leading zeros as occupied numeric numbers', () => {
  assert.equal(nextMachineNumber(['001', '02', '2', '4']), '3');
});

test('ignores non-numeric identifiers and non-positive numbers', () => {
  assert.equal(nextMachineNumber(['0', '-1', '1.0', '1e0', '1A', '9007199254740993', '2']), '1');
});
