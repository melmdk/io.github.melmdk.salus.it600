import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BatteryAlarm } from '../lib/battery-alarm';

const MINUTE = 60_000;

test('battery alarm: starts at once, and stops only after 30 minutes of good readings', () => {
  const alarm = new BatteryAlarm();
  assert.equal(alarm.resolve(true, false, 0), true);
  assert.equal(alarm.resolve(false, true, MINUTE), true);
  assert.equal(alarm.resolve(false, true, 30 * MINUTE), true);
  assert.equal(alarm.resolve(false, true, 31 * MINUTE), false);
});

test('battery alarm: a low reading in between starts the wait over', () => {
  const alarm = new BatteryAlarm();
  alarm.resolve(false, true, 0);
  alarm.resolve(true, true, 20 * MINUTE);
  alarm.resolve(false, true, 21 * MINUTE);
  assert.equal(alarm.resolve(false, true, 40 * MINUTE), true);
  assert.equal(alarm.resolve(false, true, 51 * MINUTE), false);
});

test('battery alarm: no alarm stays no alarm', () => {
  assert.equal(new BatteryAlarm().resolve(false, false, 0), false);
  assert.equal(new BatteryAlarm().resolve(false, null, 0), false);
});
