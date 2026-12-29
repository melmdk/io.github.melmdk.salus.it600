import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Boost } from '../lib/boost';
import type { BoostState } from '../lib/boost';

const MINUTE = 60_000;

/** A thermostat that takes every write at once, unless told otherwise. */
function setup(preset = 'Permanent Hold', target = 18) {
  const room = { preset, target };
  const sent: string[] = [];
  const env = {
    time: 0, stored: null as BoostState | null, fail: '' as string, ignore: false, room, sent,
  };
  const create = () => new Boost({
    load: () => env.stored,
    save: async (state) => { env.stored = state && { ...state }; },
    setPreset: async (value) => {
      if (env.fail === 'preset' || env.fail === 'all') throw new Error('Gateway request timeout');
      sent.push(value);
      if (!env.ignore) room.preset = value;
    },
    setTarget: async (value) => {
      if (env.fail === 'target' || env.fail === 'all') throw new Error('Gateway request timeout');
      sent.push(String(value));
      if (!env.ignore) room.target = value;
    },
  }, () => env.time);
  return { env, room, sent, create };
}

test('boost from a permanent hold sets only the target, and puts it back when the time is up', async () => {
  const { env, room, sent, create } = setup();
  const boost = create();
  await boost.start(room, 21, 30);
  assert.deepEqual(sent, ['21']);
  env.time = 29 * MINUTE;
  await boost.check(room);
  assert.equal(room.target, 21);
  env.time = 30 * MINUTE;
  await boost.check(room);
  assert.deepEqual(room, { preset: 'Permanent Hold', target: 18 });
});

test('boost from the schedule sets the hold before the target, and goes back to the schedule only', async () => {
  const { env, room, sent, create } = setup('Follow Schedule', 20);
  const boost = create();
  await boost.start(room, 23, 10);
  env.time = 10 * MINUTE;
  await boost.check(room);
  assert.deepEqual(sent, ['Permanent Hold', '23', 'Follow Schedule']);
});

test('boost is refused when the thermostat is off or away', async () => {
  for (const preset of ['Off', 'Away']) {
    const { env, room, sent, create } = setup(preset);
    await assert.rejects(create().start(room, 21, 30), /Boost needs/);
    assert.deepEqual([sent, env.stored], [[], null]);
  }
});

test('boost ends after an app restart too, also when the time ran out meanwhile', async () => {
  const { env, room, create } = setup();
  await create().start(room, 21, 30);
  env.time = 90 * MINUTE;
  await create().check(room);
  assert.equal(room.target, 18);
});

test('a second boost starts a new period and still returns to the temperature before the first', async () => {
  const { env, room, create } = setup();
  const boost = create();
  await boost.start(room, 21, 30);
  env.time = 20 * MINUTE;
  await boost.start(room, 22, 30);
  env.time = 49 * MINUTE;
  await boost.check(room);
  assert.equal(room.target, 22);
  env.time = 50 * MINUTE;
  await boost.check(room);
  assert.equal(room.target, 18);
});

test('a temperature chosen on the wall during a boost is kept', async () => {
  const { env, room, sent, create } = setup();
  const boost = create();
  await boost.start(room, 21, 30);
  room.target = 19.5;
  env.time = 30 * MINUTE;
  await boost.check(room);
  assert.deepEqual([room.target, sent, env.stored], [19.5, ['21'], null]);
});

test('a cancelled boost does nothing when the time is up', async () => {
  const { env, room, sent, create } = setup();
  const boost = create();
  await boost.start(room, 21, 30);
  await boost.cancel();
  env.time = 30 * MINUTE;
  await boost.check(room);
  assert.deepEqual(sent, ['21']);
});

test('the old temperature is sent again when the gateway did not take it', async () => {
  const { env, room, sent, create } = setup();
  const boost = create();
  await boost.start(room, 21, 30);
  env.time = 30 * MINUTE;
  env.fail = 'all';
  await assert.rejects(boost.check(room));
  env.fail = '';
  env.ignore = true;
  env.time += MINUTE / 2;
  await boost.check(room);
  env.time += MINUTE / 2;
  await boost.check(room);
  assert.deepEqual(sent, ['21', '18'], 'not again while the gateway can still be catching up');
  env.ignore = false;
  env.time += MINUTE;
  await boost.check(room);
  assert.deepEqual(sent, ['21', '18', '18']);
  env.time += MINUTE;
  await boost.check(room);
  assert.equal(env.stored, null);
});

test('a boost that fails halfway goes back at once', async () => {
  const { env, room, create } = setup('Follow Schedule', 20);
  env.fail = 'target';
  await assert.rejects(create().start(room, 23, 30), /timeout/);
  assert.equal(room.preset, 'Follow Schedule');
});

test('a boost whose answer was lost goes back on a later poll', async () => {
  const { env, room, create } = setup();
  const boost = create();
  env.fail = 'all';
  await assert.rejects(boost.start(room, 23, 30), /timeout/);
  room.target = 23; // the write arrived all the same
  env.fail = '';
  await boost.check(room);
  assert.equal(room.target, 18);
});

test('a boost to the temperature that is already set ends by itself', async () => {
  const { env, room, sent, create } = setup('Permanent Hold', 21);
  const boost = create();
  await boost.start(room, 21, 5);
  env.time = 5 * MINUTE;
  await boost.check(room);
  assert.deepEqual([sent, env.stored], [['21'], null]);
});
