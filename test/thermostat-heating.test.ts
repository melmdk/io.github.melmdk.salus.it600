import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import type { ClimateDevice } from '../lib/device-types';
import { CURRENT_HVAC_HEAT, CURRENT_HVAC_IDLE, CURRENT_HVAC_OFF } from '../lib/constants';

/**
 * The thermostat driver against a stubbed `homey`: a Device that keeps real
 * capability state, so the test sees what Homey (and its Insights) would see.
 */
let gateway: unknown = null;

class FakeDevice {
  capabilities = new Map<string, unknown>();
  added: string[] = [];
  writes: [string, unknown][] = [];
  homey = { app: { getGateway: () => gateway, pollNow: async () => undefined }, on: () => undefined, off: () => undefined, flow: { getDeviceTriggerCard: () => ({ trigger: async () => undefined }) } };
  getData() { return { id: 'dev-1' }; }
  getName() { return 'Office'; }
  getStoreValue() { return undefined; }
  async unsetStoreValue() { /* unused */ }
  log() { /* quiet */ }
  error() { /* quiet */ }
  hasCapability(id: string) { return this.capabilities.has(id); }
  async addCapability(id: string) { this.added.push(id); this.capabilities.set(id, null); }
  registerCapabilityListener() { /* unused */ }
  getCapabilityValue(id: string) { return this.capabilities.get(id); }
  async setCapabilityValue(id: string, value: unknown) { this.writes.push([id, value]); this.capabilities.set(id, value); }
  async setAvailable() { /* unused */ }
  async setUnavailable() { /* unused */ }
}

type Loader = (request: string, ...rest: unknown[]) => unknown;
const internals = Module as unknown as { _load: Loader };
const realLoad = internals._load;
internals._load = (request, ...rest) => (
  request === 'homey' ? { Device: FakeDevice, App: class {} } : realLoad.call(Module, request, ...rest)
);

interface Thermostat extends FakeDevice { onInit(): Promise<void>; updateState(): Promise<void> }

const PAIRED_BEFORE = ['target_temperature', 'measure_temperature', 'measure_humidity', 'thermostat_mode',
  'salus_preset_mode', 'measure_battery', 'alarm_battery', 'alarm_generic', 'salus_problems'];

const climate = (hvacAction: ClimateDevice['hvacAction']): Partial<ClimateDevice> => ({
  available: true, currentTemperature: 21.5, targetTemperature: 22, hvacMode: 'auto', hvacAction,
  currentHumidity: 43, batteryLevel: 5, presetMode: 'Follow Schedule', rssi: null, lqi: null, problems: [],
});

const load = async (action: ClimateDevice['hvacAction']): Promise<Thermostat> => {
  gateway = { getClimateDevice: () => climate(action) };
  // eslint-disable-next-line global-require, node/no-missing-require -- compiled .js sits next to the test build
  const DeviceClass = require('../drivers/thermostat/device') as new () => Thermostat;
  const device = new DeviceClass();
  for (const id of PAIRED_BEFORE) device.capabilities.set(id, null);
  await device.onInit();
  return device;
};

test('thermostat: a device paired before the heating indicator gets salus_heating', async () => {
  const device = await load(CURRENT_HVAC_IDLE);
  assert.ok(device.added.includes('salus_heating'));
});

test('thermostat: salus_heating is true while the thermostat calls for heat', async () => {
  const device = await load(CURRENT_HVAC_HEAT);
  assert.equal(device.getCapabilityValue('salus_heating'), true);
});

test('thermostat: salus_heating is false when idle or off', async () => {
  const device = await load(CURRENT_HVAC_IDLE);
  assert.equal(device.getCapabilityValue('salus_heating'), false);
  gateway = { getClimateDevice: () => climate(CURRENT_HVAC_OFF) };
  await device.updateState();
  assert.equal(device.getCapabilityValue('salus_heating'), false);
});

test('thermostat: salus_heating is written only when it changes', async () => {
  const device = await load(CURRENT_HVAC_IDLE);
  for (const action of [CURRENT_HVAC_IDLE, CURRENT_HVAC_HEAT, CURRENT_HVAC_HEAT, CURRENT_HVAC_IDLE] as const) {
    gateway = { getClimateDevice: () => climate(action) };
    await device.updateState();
  }
  const heating = device.writes.filter(([id]) => id === 'salus_heating').map(([, v]) => v);
  assert.deepEqual(heating, [false, true, false]);
});

test('wiring centre and thermostat: a signal value that is no longer a reading is cleared', async () => {
  const thermostat = await load(CURRENT_HVAC_IDLE);
  thermostat.capabilities.set('salus_rssi', -256);
  thermostat.capabilities.set('salus_lqi', 0);
  await thermostat.updateState();
  assert.deepEqual([thermostat.getCapabilityValue('salus_rssi'), thermostat.getCapabilityValue('salus_lqi')], [null, null]);

  gateway = { getWiringCentreDevice: () => ({ connected: true, problems: [], rssi: null, lqi: null }) };
  // eslint-disable-next-line global-require, node/no-missing-require -- compiled .js sits next to the test build
  const WiringCentre = require('../drivers/wiring-centre/device') as new () => Thermostat;
  const centre = new WiringCentre();
  centre.capabilities.set('salus_rssi', -256);
  centre.capabilities.set('salus_lqi', 0);
  await centre.onInit();
  assert.deepEqual([centre.getCapabilityValue('salus_rssi'), centre.getCapabilityValue('salus_lqi')], [null, null]);
});

test('thermostat: signal capabilities are not added before there is a reading', async () => {
  const device = await load(CURRENT_HVAC_IDLE);
  assert.equal(device.hasCapability('salus_rssi'), false);
});
