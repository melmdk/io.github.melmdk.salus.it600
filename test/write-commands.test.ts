import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

/**
 * Commands through the drivers against a gateway that reports a written value
 * late, as the real one does. `homey` is a Device that keeps capability state.
 */
type Listener = (value: unknown) => Promise<void>;
let gateway: Record<string, unknown> | null = null;
let pollNow: () => Promise<void> = async () => undefined;

class FakeDevice {
  capabilities = new Map<string, unknown>();
  listeners = new Map<string, Listener>();
  unavailable: string | null = null;
  homey = {
    app: { getGateway: () => gateway, pollNow: () => pollNow() }, on: () => undefined, off: () => undefined,
    flow: { getDeviceTriggerCard: () => ({ trigger: async () => undefined }) },
  };
  getData() { return { id: 'dev-1' }; }
  getName() { return 'Office'; }
  getStoreValue() { return undefined; }
  async unsetStoreValue() { /* unused */ }
  log() { /* quiet */ }
  error() { /* quiet */ }
  hasCapability() { return true; }
  async addCapability() { /* has all */ }
  registerCapabilityListener(id: string, listener: Listener) { this.listeners.set(id, listener); }
  getCapabilityValue(id: string) { return this.capabilities.get(id); }
  async setCapabilityValue(id: string, value: unknown) { this.capabilities.set(id, value); }
  async setAvailable() { this.unavailable = null; }
  async setUnavailable(reason: string) { this.unavailable = reason; }

  /** Like Homey: the value is stored once the listener resolves. */
  async set(id: string, value: unknown): Promise<void> {
    await this.listeners.get(id)?.(value);
    this.capabilities.set(id, value);
  }
}

type Loader = (request: string, ...rest: unknown[]) => unknown;
const internals = Module as unknown as { _load: Loader };
const realLoad = internals._load;
internals._load = (request, ...rest) => (
  request === 'homey' ? { Device: FakeDevice, App: class {} } : realLoad.call(Module, request, ...rest)
);

interface Device extends FakeDevice { onInit(): Promise<void>; updateState(): Promise<void> }

async function load(driver: string): Promise<Device> {
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const DeviceClass = require(`../drivers/${driver}/device`) as new () => Device;
  const device = new DeviceClass();
  pollNow = () => device.updateState();
  await device.onInit();
  return device;
}

const climate = {
  available: true, currentTemperature: 21, targetTemperature: 20, hvacMode: 'auto', hvacAction: 'idle',
  currentHumidity: 43, batteryLevel: 5, presetMode: 'Follow Schedule', rssi: null, lqi: null, problems: [],
};
const thermostatGateway = (state: object) => ({
  getClimateDevice: () => state,
  setClimateTemperature: async () => undefined,
  setClimateMode: async () => undefined,
  setClimatePreset: async () => undefined,
});

/** For each writable value: its driver, the gateway, the new value and where the old one is read from. */
const lagging = [
  { driver: 'thermostat', id: 'target_temperature', value: 21.5, gateway: () => thermostatGateway(climate) },
  { driver: 'thermostat', id: 'thermostat_mode', value: 'heat', gateway: () => thermostatGateway(climate) },
  { driver: 'thermostat', id: 'salus_preset_mode', value: 'Away', gateway: () => thermostatGateway(climate) },
  {
    driver: 'switch', id: 'onoff', value: true, gateway: () => ({ getSwitchDevice: () => ({ available: true, isOn: false }), turnOnSwitch: async () => undefined }),
  },
  {
    driver: 'cover', id: 'windowcoverings_set', value: 1, gateway: () => ({ getCoverDevice: () => ({ available: true, currentPosition: 0, isOpening: false, isClosing: false }), setCoverPosition: async () => undefined }),
  },
];

for (const lag of lagging) {
  test(`${lag.driver} ${lag.id}: a new value stays while the gateway still reports the old one`, async () => {
    gateway = lag.gateway();
    const device = await load(lag.driver);
    await device.set(lag.id, lag.value);
    await device.updateState();
    assert.equal(device.getCapabilityValue(lag.id), lag.value);
  });

  test(`${lag.driver} ${lag.id}: a command that was sent succeeds although the poll after it fails`, async () => {
    gateway = lag.gateway();
    const device = await load(lag.driver);
    pollNow = async () => { throw new Error('Gateway request timeout'); };
    await device.set(lag.id, lag.value);
    assert.equal(device.getCapabilityValue(lag.id), lag.value);
  });
}

test('thermostat: a setpoint between two steps shows the step the gateway took', async () => {
  const state = { ...climate };
  gateway = thermostatGateway(state);
  const device = await load('thermostat');
  await device.set('target_temperature', 21.3);
  state.targetTemperature = 21.5;
  await device.updateState();
  assert.equal(device.getCapabilityValue('target_temperature'), 21.5);
});

for (const driver of ['thermostat', 'wiring-centre', 'switch', 'cover', 'binary-sensor', 'temperature-sensor']) {
  test(`${driver}: without a gateway the device says the gateway is not reachable`, async () => {
    gateway = null;
    const device = await load(driver);
    assert.equal(device.unavailable, 'Gateway not reachable');
  });
}

test('wiring centre: a gateway that is not reachable says nothing about the wiring centre', async () => {
  gateway = { getWiringCentreDevice: () => ({ connected: true, problems: [], rssi: -60, lqi: 200 }) };
  const device = await load('wiring-centre');
  gateway = null;
  await device.updateState();
  assert.equal(device.getCapabilityValue('salus_connected'), true);
});
