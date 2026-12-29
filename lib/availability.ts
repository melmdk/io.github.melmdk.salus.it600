/**
 * A device's availability as last applied to Homey, so devices call
 * setAvailable / setUnavailable only when it changes instead of on every
 * poll. No Homey runtime, so it can be unit tested.
 */

/** The part of a Homey device the tracker drives; a Homey.Device satisfies it. */
export interface AvailabilityTarget {
  setAvailable(): Promise<unknown>;
  setUnavailable(message?: string | null): Promise<unknown>;
  error(err: unknown): void;
  homey: {
    flow: { getDeviceTriggerCard(id: string): { trigger(device: never, tokens?: Record<string, unknown>): Promise<unknown> } };
  };
}

export class AvailabilityTracker {
  /** null: available; a string: unavailable with that message; undefined: nothing applied yet. */
  private applied: string | null | undefined = undefined;
  /** Whether the device was seen available, and whether flows were told that it went away since. */
  private seen = false;
  private lost = false;

  /**
   * Record `reason` (null for available, else the unavailable message) and
   * say whether it differs from what was last applied, i.e. whether to call
   * setAvailable / setUnavailable now.
   */
  changed(reason: string | null): boolean {
    if (this.applied === reason) return false;
    this.applied = reason;
    return true;
  }

  /** Applying the last change failed: the next update applies it again. */
  forget(): void {
    this.applied = undefined;
  }

  /**
   * Make `device` available (null) or unavailable with `reason`, only when
   * that differs from what was last applied. A failed call is rethrown and
   * retried on the next update. Flows hear about a device that was available
   * and goes away, and when it is back: once each, also when a call is retried.
   */
  async update(device: AvailabilityTarget, reason: string | null): Promise<void> {
    if (!this.changed(reason)) return;
    if (reason !== null && this.seen && !this.lost) {
      this.lost = true;
      this.fire(device, 'device_offline', { reason }); // while it is still available
    }
    try {
      await (reason === null ? device.setAvailable() : device.setUnavailable(reason));
    } catch (err) {
      this.forget();
      throw err;
    }
    if (reason !== null) return;
    if (this.lost) this.fire(device, 'device_online');
    this.seen = true;
    this.lost = false;
  }

  private fire(device: AvailabilityTarget, card: string, tokens?: Record<string, unknown>): void {
    device.homey.flow.getDeviceTriggerCard(card).trigger(device as never, tokens).catch((err) => device.error(err));
  }
}

/** Why a device has no data: the gateway does not list it, or there is no gateway to ask. */
export function missingReason(gateway: unknown): string {
  return gateway ? 'Device not found' : 'Gateway not reachable';
}
