'use strict';

import Homey from 'homey';
import type { IT600Gateway } from '../../lib/salus-api';
import { AvailabilityTracker, missingReason } from '../../lib/availability';
import { PendingWrites } from '../../lib/pending-writes';
import type { SwitchDevice } from '../../lib/device-types';

interface SalusIT600App extends Homey.App {
  getGateway(): IT600Gateway | null;
  pollNow(): Promise<void>;
}

class SwitchSalusDevice extends Homey.Device {
  private deviceId!: string;
  private updateHandler: (() => void) | null = null;
  private readonly availability = new AvailabilityTracker();
  private readonly pendingWrites = new PendingWrites();

  async onInit(): Promise<void> {
    this.deviceId = this.getData().id as string;
    this.log(`Switch initialized: ${this.getName()} (${this.deviceId})`);

    this.registerCapabilityListener('onoff', this.onOnOff.bind(this));

    this.updateHandler = () => this.updateState();
    this.homey.on('devices_updated', this.updateHandler);

    await this.updateState();
  }

  async onDeleted(): Promise<void> {
    if (this.updateHandler) {
      this.homey.off('devices_updated', this.updateHandler);
    }
  }

  private getGateway(): IT600Gateway | null {
    const app = this.homey.app as SalusIT600App;
    return app.getGateway();
  }

  private getDevice(): SwitchDevice | undefined {
    const gateway = this.getGateway();
    if (!gateway) return undefined;
    return gateway.getSwitchDevice(this.deviceId);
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

    const updates: Promise<void>[] = [this.applyAvailability(null)];
    if (this.pendingWrites.accepts('onoff', device.isOn) && this.getCapabilityValue('onoff') !== device.isOn) {
      updates.push(this.setCapabilityValue('onoff', device.isOn));
    }
    await Promise.all(updates).catch(this.error);
  }

  async onOnOff(value: boolean): Promise<void> {
    this.log(`Setting switch to ${value ? 'on' : 'off'}`);

    const gateway = this.getGateway();
    if (!gateway) {
      throw new Error('Gateway not connected');
    }

    await this.pendingWrites.write(
      { onoff: value },
      () => (value ? gateway.turnOnSwitch(this.deviceId) : gateway.turnOffSwitch(this.deviceId)),
    );

    const app = this.homey.app as SalusIT600App;
    // The command was carried out; a failed poll only delays the new state
    await app.pollNow().catch(this.error);
  }
}

module.exports = SwitchSalusDevice;
