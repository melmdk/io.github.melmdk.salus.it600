import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

/**
 * The thermostat's own flow cards, the keypad lock and boost, through the
 * driver against a stubbed `homey`. `raw` is what the gateway reports.
 */
type Listener = (value: unknown) => Promise<void>;
type Run = (args: Record<string, unknown>) => Promise<unknown>;
const cards = new Map<string, Run>();
const card = (id: string) => ({ registerRunListener: (run: Run) => { cards.set(id, run); } });
const flow = { getActionCard: card, getConditionCard: card };
let gateway: Record<string, unknown> | null = null;

class FakeDevice {
  capabilities = new Map<string, unknown>(['target_temperature', 'measure_temperature', 'thermostat_mode', 'salus_preset_mode',
    'salus_heating', 'measure_battery', 'alarm_battery', 'alarm_generic', 'salus_problems'].map((id) => [id, null]));
  listeners = new Map<string, Listener>();
  store = new Map<string, unknown>();
  homey = {
    app: { getGateway: () => gateway, pollNow: async () => undefined },
    on: () => undefined, off: () => undefined, flow: { getDeviceTriggerCard: () => ({ trigger: async () => undefined }) },
  };
  getData() { return { id: 'dev-1' }; }
  getName() { return 'Office'; }
  log() { /* quiet */ }
  error() { /* quiet */ }
  hasCapability(id: string) { return this.capabilities.has(id); }
  async addCapability(id: string) { this.capabilities.set(id, null); }
  registerCapabilityListener(id: string, listener: Listener) {
    assert.ok(this.capabilities.has(id), `${id} exists before its listener`);
    this.listeners.set(id, listener);
  }
  getCapabilityValue(id: string) { return this.capabilities.get(id); }
  async setCapabilityValue(id: string, value: unknown) { this.capabilities.set(id, value); }
  getStoreValue(id: string) { return this.store.get(id); }
  async setStoreValue(id: string, value: unknown) { this.store.set(id, value); }
  async unsetStoreValue(id: string) { this.store.delete(id); }
  async setAvailable() { /* unused */ }
  async setUnavailable() { /* unused */ }
}
class FakeDriver { homey = { flow }; log() { /* quiet */ } }

type Loader = (request: string, ...rest: unknown[]) => unknown;
const internals = Module as unknown as { _load: Loader };
const realLoad = internals._load;
internals._load = (request, ...rest) => (
  request === 'homey' ? { Device: FakeDevice, Driver: FakeDriver, App: class {} } : realLoad.call(Module, request, ...rest)
);

interface Device extends FakeDevice { onInit(): Promise<void>; updateState(): Promise<void> }

async function load(state: object = {}) {
  const raw = {
    available: true, currentTemperature: 22, targetTemperature: 18, hvacMode: 'heat', hvacAction: 'idle', currentHumidity: 43,
    batteryLevel: 5, presetMode: 'Permanent Hold', locked: false, model: 'SQ610RFNH', minTemp: 5, maxTemp: 35, rssi: null, lqi: null, problems: [], ...state,
  };
  const sent: unknown[] = [];
  gateway = {
    getClimateDevice: () => raw,
    setClimateTemperature: async (_id: string, value: number) => { sent.push(value); },
    setClimatePreset: async (_id: string, value: string) => { sent.push(value); },
    setClimateMode: async (_id: string, value: string) => { sent.push(value); },
    setClimateLock: async (_id: string, value: boolean) => { sent.push(value); },
  };
  /* eslint-disable global-require, node/no-missing-require -- compiled .js sits next to the test build */
  const DeviceClass = require('../drivers/thermostat/device') as new () => Device;
  const DriverClass = require('../drivers/thermostat/driver') as new () => { onInit(): Promise<void> };
  /* eslint-enable global-require, node/no-missing-require */
  await new DriverClass().onInit();
  const device = new DeviceClass();
  await device.onInit();
  const run = (id: string, args: object = {}) => {
    const listener = cards.get(id);
    assert.ok(listener, `flow card ${id} is registered`);
    return listener({ device, ...args });
  };
  return { device, raw, sent, run };
}

test('flow: the preset card sends the preset and Homey shows it at once', async () => {
  const { device, sent, run } = await load();
  await run('set_preset_mode', { preset: 'Follow Schedule' });
  await device.updateState(); // the gateway still reports the old one
  assert.deepEqual([sent, device.getCapabilityValue('salus_preset_mode')], [['Follow Schedule'], 'Follow Schedule']);
});

test('flow: conditions for heating and preset', async () => {
  const { run } = await load({ hvacAction: 'heating' });
  assert.equal(await run('is_heating'), true);
  assert.equal(await run('preset_mode_is', { preset: 'Permanent Hold' }), true);
  assert.equal(await run('preset_mode_is', { preset: 'Away' }), false);
});

test('keypad lock: added with its listener once the thermostat reports one', async () => {
  const { device, sent } = await load();
  assert.equal(device.getCapabilityValue('salus_keypad_lock'), false);
  await device.listeners.get('salus_keypad_lock')?.(true);
  assert.deepEqual(sent, [true]);
  assert.equal((await load({ locked: null })).device.hasCapability('salus_keypad_lock'), false);
});

test('keypad lock: not offered on the FC600, whose lock is written elsewhere', async () => {
  assert.equal((await load({ model: 'FC600' })).device.hasCapability('salus_keypad_lock'), false);
});

test('flow: the lock card locks and unlocks', async () => {
  const { device, sent, run } = await load();
  await run('set_keypad_lock', { state: 'on' });
  assert.equal(device.getCapabilityValue('salus_keypad_lock'), true);
  await run('set_keypad_lock', { state: 'off' });
  assert.deepEqual(sent, [true, false]);
});

test('flow: boost shows the temperature at once and is stored for a restart', async () => {
  const { device, sent, run } = await load();
  await run('boost', { temperature: 21, minutes: 30 });
  assert.deepEqual(sent, [21]);
  assert.equal(device.getCapabilityValue('target_temperature'), 21);
  assert.ok(device.store.get('boost'));
});

test('flow: boost outside what the thermostat takes is refused', async () => {
  const { sent, run } = await load({ maxTemp: 25 });
  await assert.rejects(run('boost', { temperature: 26, minutes: 30 }), /between 5 and 25/);
  await assert.rejects(run('boost', { temperature: 20, minutes: 0 }), /minutes/);
  assert.deepEqual(sent, []);
});

test('boost: a new target, preset or mode chosen in Homey ends it', async () => {
  for (const [id, value] of [['target_temperature', 20], ['salus_preset_mode', 'Off'], ['thermostat_mode', 'auto']] as const) {
    const { device, run } = await load();
    await run('boost', { temperature: 21, minutes: 30 });
    await device.listeners.get(id)?.(value);
    assert.equal(device.store.has('boost'), false, id);
  }
});

test('boost: a poll after the time is up sends the old temperature', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { device, raw, sent, run } = await load();
  await run('boost', { temperature: 21, minutes: 30 });
  raw.targetTemperature = 21;
  t.mock.timers.setTime(1_000_000 + 30 * 60_000);
  await device.updateState();
  assert.deepEqual(sent, [21, 18]);
  assert.equal(device.getCapabilityValue('target_temperature'), 18);
});
