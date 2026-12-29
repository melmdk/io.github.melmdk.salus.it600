/**
 * A battery alarm that does not flicker: it starts at once, and stops only
 * after 30 minutes of good readings.
 *
 * Adapted from BatteryAlarmStabilizer in Salus Controls 1.2.20 by Justin Zarb
 * (GPL-3.0), December 2026: time only, no count of readings. See NOTICE.
 */
const CLEAR_AFTER_MS = 30 * 60_000;

// eslint-disable-next-line import/prefer-default-export -- imported by name like the rest of lib
export class BatteryAlarm {
  private goodSince: number | null = null;

  /** The alarm to show, from the reading and what is shown now. */
  resolve(low: boolean, shown: unknown, now: number = Date.now()): boolean {
    if (low || shown !== true) {
      this.goodSince = null;
      return low;
    }
    this.goodSince ??= now;
    if (now - this.goodSince < CLEAR_AFTER_MS) return true;
    this.goodSince = null;
    return false;
  }
}
