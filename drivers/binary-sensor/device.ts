'use strict';

import Homey from 'homey';
import type { IT600Gateway } from '../../lib/salus-api';
import { AvailabilityTracker, missingReason } from '../../lib/availability';
import type { BinarySensorDevice } from '../../lib/device-types';

interface SalusIT600App extends Homey.App {
  getGateway(): IT600Gateway | null;
}

class BinarySensorSalusDevice extends Homey.Device {
  private deviceId!: string;
  private updateHandler: (() => void) | null = null;
  private readonly availability = new AvailabilityTracker();

  async onInit(): Promise<void> {
    this.deviceId = this.getData().id as string;
    this.log(`Binary sensor initialized: ${this.getName()} (${this.deviceId})`);

    this.updateHandler = () => this.updateState();
    this.homey.on('devices_updated', this.updateHandler);

    await this.updateState();
  }

  async onDeleted(): Promise<void> {
    if (this.updateHandler) {
      this.homey.off('devices_updated', this.updateHandler);
    }
  }

  private getDevice(): BinarySensorDevice | undefined {
    const app = this.homey.app as SalusIT600App;
    const gateway = app.getGateway();
    if (!gateway) return undefined;
    return gateway.getBinarySensorDevice(this.deviceId);
  }

  /** Set the device available (null) or unavailable with `reason`, only when that changes. */
  private applyAvailability(reason: string | null): Promise<void> {
    return this.availability.update(this, reason).catch(this.error);
  }

  async updateState(): Promise<void> {
    const device = this.getDevice();

    if (!device) {
      await this.applyAvailability(missingReason((this.homey.app as SalusIT600App).getGateway()));
      return;
    }

    if (!device.available) {
      await this.applyAvailability('Device offline');
      return;
    }

    const updates: Promise<void>[] = [this.applyAvailability(null)];
    const setIfChanged = (key: string, value: unknown): void => {
      if (this.getCapabilityValue(key) !== value) {
        updates.push(this.setCapabilityValue(key, value));
      }
    };

    if (this.hasCapability('alarm_contact')) {
      setIfChanged('alarm_contact', device.isOn);
    }
    if (this.hasCapability('alarm_water')) {
      setIfChanged('alarm_water', device.isOn);
    }
    if (this.hasCapability('alarm_smoke')) {
      setIfChanged('alarm_smoke', device.isOn);
    }

    await Promise.all(updates).catch(this.error);
  }
}

module.exports = BinarySensorSalusDevice;
