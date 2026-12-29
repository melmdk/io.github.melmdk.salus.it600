'use strict';

import Homey from 'homey';
import type { IT600Gateway } from '../../lib/salus-api';
import type { ClimateDevice } from '../../lib/device-types';
import { computeDiagnostics, fireProblemTriggers } from '../../lib/diagnostics';
import { AvailabilityTracker, missingReason } from '../../lib/availability';
import { PendingWrites } from '../../lib/pending-writes';
import { BatteryAlarm } from '../../lib/battery-alarm';
import { Boost } from '../../lib/boost';
import type { BoostState, Setting } from '../../lib/boost';
import { CURRENT_HVAC_HEAT } from '../../lib/constants';
import type { HvacMode, PresetMode } from '../../lib/constants';

interface SalusIT600App extends Homey.App {
  getGateway(): IT600Gateway | null;
  pollNow(): Promise<void>;
}

class ThermostatDevice extends Homey.Device {
  private deviceId!: string;
  private updateHandler: (() => void) | null = null;
  private previousProblems: string[] | null = null;
  private readonly availability = new AvailabilityTracker();
  private readonly pendingWrites = new PendingWrites();
  private readonly batteryAlarm = new BatteryAlarm();
  private boost!: Boost;

  async onInit(): Promise<void> {
    this.deviceId = this.getData().id as string;
    this.log(`Thermostat device initialized: ${this.getName()} (${this.deviceId})`);

    // Add battery capabilities if missing (for devices paired before this feature)
    if (!this.hasCapability('measure_battery')) {
      await this.addCapability('measure_battery').catch(this.error);
      this.log('Added measure_battery capability');
    }
    if (!this.hasCapability('alarm_battery')) {
      await this.addCapability('alarm_battery').catch(this.error);
      this.log('Added alarm_battery capability');
    }

    // Diagnostics (before v0.10) and the heating indicator (before v0.11)
    for (const capability of ['alarm_generic', 'salus_problems', 'salus_heating']) {
      if (!this.hasCapability(capability)) {
        await this.addCapability(capability).catch(this.error);
        this.log(`Added ${capability} capability`);
      }
    }

    this.boost = new Boost({
      load: () => (this.getStoreValue('boost') as BoostState | null | undefined) ?? null,
      save: (state) => (state ? this.setStoreValue('boost', state) : this.unsetStoreValue('boost')),
      setPreset: (preset) => this.command('salus_preset_mode', preset),
      setTarget: (target) => this.command('target_temperature', target),
    });

    // A setting chosen in Homey ends a running boost
    this.registerCapabilityListener('target_temperature', (value: number) => this.choose(() => this.onTargetTemperature(value)));
    this.registerCapabilityListener('thermostat_mode', (value: string) => this.choose(() => this.onThermostatMode(value)));

    if (this.hasCapability('salus_preset_mode')) {
      this.registerCapabilityListener('salus_preset_mode', (value: string) => this.choose(() => this.onPresetMode(value)));
    }
    if (this.hasCapability('salus_keypad_lock')) {
      this.registerCapabilityListener('salus_keypad_lock', this.onKeypadLock.bind(this));
    }

    // Subscribe to device updates
    this.updateHandler = () => this.updateState();
    this.homey.on('devices_updated', this.updateHandler);

    // Initial state update
    await this.updateState();
  }

  async onDeleted(): Promise<void> {
    if (this.updateHandler) {
      this.homey.off('devices_updated', this.updateHandler);
    }
    this.log(`Thermostat device deleted: ${this.getName()}`);
  }

  private getGateway(): IT600Gateway | null {
    const app = this.homey.app as SalusIT600App;
    return app.getGateway();
  }

  private getDevice(): ClimateDevice | undefined {
    const gateway = this.getGateway();
    if (!gateway) return undefined;
    return gateway.getClimateDevice(this.deviceId);
  }

  /** Set the device available (null) or unavailable with `reason`, only when that changes. */
  private applyAvailability(reason: string | null): Promise<void> {
    return this.availability.update(this, reason).catch(this.error);
  }

  async updateState(): Promise<void> {
    const device = this.getDevice();

    if (!device) {
      await this.applyAvailability(missingReason(this.getGateway()));
      return;
    }

    if (!device.available) {
      await this.applyAvailability('Device offline');
      return;
    }

    // Only update capabilities whose values have changed
    const updates: Promise<void>[] = [this.applyAvailability(null)];
    const setIfChanged = (key: string, value: unknown): void => {
      if (this.pendingWrites.accepts(key, value) && this.getCapabilityValue(key) !== value) {
        updates.push(this.setCapabilityValue(key, value));
      }
    };

    setIfChanged('measure_temperature', device.currentTemperature);
    setIfChanged('target_temperature', device.targetTemperature);
    setIfChanged('thermostat_mode', device.hvacMode);

    if (this.hasCapability('measure_humidity') && device.currentHumidity !== null) {
      setIfChanged('measure_humidity', device.currentHumidity);
    }

    if (this.hasCapability('measure_battery') && device.batteryLevel !== null) {
      const batteryPercent = Math.round((device.batteryLevel / 5) * 100);
      setIfChanged('measure_battery', batteryPercent);
    }

    if (this.hasCapability('alarm_battery') && device.batteryLevel !== null) {
      setIfChanged('alarm_battery', this.batteryAlarm.resolve(device.batteryLevel <= 1, this.getCapabilityValue('alarm_battery')));
    }

    if (this.hasCapability('salus_preset_mode')) {
      setIfChanged('salus_preset_mode', device.presetMode);
    }

    // True while the thermostat calls for heat (its zone valve is open)
    if (this.hasCapability('salus_heating')) {
      setIfChanged('salus_heating', device.hvacAction === CURRENT_HVAC_HEAT);
    }

    // The FC600 reports its lock too, but writing it is not supported
    if (device.locked !== null && device.model !== 'FC600') {
      if (!this.hasCapability('salus_keypad_lock')) {
        await this.addCapability('salus_keypad_lock');
        this.registerCapabilityListener('salus_keypad_lock', this.onKeypadLock.bind(this));
        this.log('Added salus_keypad_lock capability');
      }
      setIfChanged('salus_keypad_lock', device.locked);
    }

    // Signal capabilities are added only once the device reports a value
    for (const [capability, value] of [['salus_rssi', device.rssi], ['salus_lqi', device.lqi]] as const) {
      if (!this.hasCapability(capability)) {
        if (value === null) continue;
        await this.addCapability(capability).catch(this.error);
        this.log(`Added ${capability} capability`);
      }
      setIfChanged(capability, value);
    }

    const diagnostics = computeDiagnostics(this.previousProblems, device.problems);
    this.previousProblems = device.problems;
    if (this.hasCapability('alarm_generic')) setIfChanged('alarm_generic', diagnostics.alarm);
    if (this.hasCapability('salus_problems')) setIfChanged('salus_problems', diagnostics.text);

    await Promise.all(updates).catch(this.error);

    fireProblemTriggers(this.homey, this.getName(), diagnostics.newProblems, this.error);

    await this.boost.check(this.setting()).catch(this.error);
  }

  /** The preset and target Homey shows: a value just written counts before the gateway reports it. */
  private setting(): Setting {
    return { preset: this.getCapabilityValue('salus_preset_mode') as string, target: this.getCapabilityValue('target_temperature') as number };
  }

  /** Carry out a setting chosen in Homey, which ends a running boost. */
  private async choose(send: () => Promise<void>): Promise<void> {
    await send();
    await this.boost.cancel();
  }

  /** Set a capability from the app itself. Homey stores the value only for changes made through Homey. */
  private async command(capability: 'salus_preset_mode' | 'target_temperature' | 'salus_keypad_lock', value: string | number | boolean): Promise<void> {
    if (capability === 'target_temperature') await this.onTargetTemperature(value as number);
    else if (capability === 'salus_preset_mode') await this.onPresetMode(value as string);
    else await this.onKeypadLock(value as boolean);
    await this.setCapabilityValue(capability, value);
  }

  /** Flow card: set the preset mode. */
  async setPresetFromFlow(preset: string): Promise<void> {
    await this.choose(() => this.command('salus_preset_mode', preset));
  }

  /** Flow card: lock or unlock the buttons. */
  async setKeypadLockFromFlow(locked: boolean): Promise<void> {
    if (!this.hasCapability('salus_keypad_lock')) throw new Error('This thermostat has no keypad lock');
    await this.command('salus_keypad_lock', locked);
  }

  /** Flow card: another temperature for some minutes, then back. */
  async startBoost(temperature: number, minutes: number): Promise<void> {
    const device = this.getDevice();
    if (!device?.available) throw new Error('The thermostat cannot be reached');
    if (!(temperature >= device.minTemp && temperature <= device.maxTemp)) {
      throw new Error(`Choose a temperature between ${device.minTemp} and ${device.maxTemp} °C`);
    }
    if (!(minutes >= 1 && minutes <= 1440)) throw new Error('Choose between 1 and 1440 minutes');
    await this.boost.start(this.setting(), Math.round(temperature * 2) / 2, minutes);
  }

  async onTargetTemperature(value: number): Promise<void> {
    this.log(`Setting target temperature to ${value}`);

    const gateway = this.getGateway();
    if (!gateway) {
      throw new Error('Gateway not connected');
    }

    // The gateway takes steps of half a degree
    const step = Math.round(value * 2) / 2;
    await this.pendingWrites.write({ target_temperature: step }, () => gateway.setClimateTemperature(this.deviceId, value));

    const app = this.homey.app as SalusIT600App;
    // The command was carried out; a failed poll only delays the new state
    await app.pollNow().catch(this.error);
  }

  async onThermostatMode(value: string): Promise<void> {
    this.log(`Setting thermostat mode to ${value}`);

    const gateway = this.getGateway();
    if (!gateway) {
      throw new Error('Gateway not connected');
    }

    const mode = value as HvacMode;
    // Mode and preset are the same setting on the thermostat
    await this.pendingWrites.write(
      { thermostat_mode: mode, salus_preset_mode: undefined },
      () => gateway.setClimateMode(this.deviceId, mode),
    );

    const app = this.homey.app as SalusIT600App;
    // The command was carried out; a failed poll only delays the new state
    await app.pollNow().catch(this.error);
  }

  async onKeypadLock(locked: boolean): Promise<void> {
    this.log(`Setting keypad lock to ${locked}`);

    const gateway = this.getGateway();
    if (!gateway) {
      throw new Error('Gateway not connected');
    }

    await this.pendingWrites.write({ salus_keypad_lock: locked }, () => gateway.setClimateLock(this.deviceId, locked));

    const app = this.homey.app as SalusIT600App;
    // The command was carried out; a failed poll only delays the new state
    await app.pollNow().catch(this.error);
  }

  async onPresetMode(value: string): Promise<void> {
    this.log(`Setting preset mode to ${value}`);

    const gateway = this.getGateway();
    if (!gateway) {
      throw new Error('Gateway not connected');
    }

    const preset = value as PresetMode;
    await this.pendingWrites.write(
      { salus_preset_mode: preset, thermostat_mode: undefined },
      () => gateway.setClimatePreset(this.deviceId, preset),
    );

    const app = this.homey.app as SalusIT600App;
    // The command was carried out; a failed poll only delays the new state
    await app.pollNow().catch(this.error);
  }
}

module.exports = ThermostatDevice;
