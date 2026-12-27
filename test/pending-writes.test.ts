import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PendingWrites } from '../lib/pending-writes';

function setup() {
  const clock = { now: 1000 };
  return { clock, pending: new PendingWrites(() => clock.now) };
}

test('a polled value from before the write is ignored until the gateway reports the new one', async () => {
  const { clock, pending } = setup();
  await pending.write({ target_temperature: 21 }, async () => undefined);
  assert.equal(pending.accepts('target_temperature', 20), false);
  assert.equal(pending.accepts('measure_temperature', 20), true, 'only what was written is held');
  clock.now += 18000;
  assert.equal(pending.accepts('target_temperature', 21), true);
  assert.equal(pending.accepts('target_temperature', 19), true, 'confirmed: later changes count');
});

test('a value the gateway never takes is given up after 30 seconds', async () => {
  const { clock, pending } = setup();
  await pending.write({ target_temperature: 21 }, async () => undefined);
  clock.now += 29000;
  assert.equal(pending.accepts('target_temperature', 20), false);
  clock.now += 1000;
  assert.equal(pending.accepts('target_temperature', 20), true);
});

test('a failed write holds nothing back', async () => {
  const { pending } = setup();
  await assert.rejects(pending.write({ onoff: true }, async () => {
    throw new Error('Gateway rejected it');
  }), /rejected/);
  assert.equal(pending.accepts('onoff', false), true);
});

test('a failed write does not release a newer write of the same value', async () => {
  const { pending } = setup();
  let fail!: (err: Error) => void;
  const first = pending.write({ onoff: true }, () => new Promise((_resolve, reject) => {
    fail = reject;
  }));
  await pending.write({ onoff: false }, async () => undefined);
  fail(new Error('timeout'));
  await assert.rejects(first);
  assert.equal(pending.accepts('onoff', true), false, 'the newer write (off) still counts');
});

test('a write can replace what is awaited for a related value', async () => {
  const { pending } = setup();
  await pending.write({ salus_preset_mode: 'Permanent Hold' }, async () => undefined);
  await pending.write({ thermostat_mode: 'auto', salus_preset_mode: undefined }, async () => undefined);
  assert.equal(pending.accepts('salus_preset_mode', 'Follow Schedule'), true);
});
