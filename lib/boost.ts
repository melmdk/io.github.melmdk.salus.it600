/**
 * Boost: another temperature for a while, then back to what was set before.
 * No Homey runtime, so it can be unit tested.
 *
 * The idea, and keeping the old setting across an app restart, come from
 * Salus Controls by Justin Zarb (GPL-3.0); see NOTICE. Written anew for this
 * app in December 2026: it runs on the polls, and leaves a setting that
 * somebody changed during the boost alone.
 */
import { PRESET_FOLLOW_SCHEDULE, PRESET_PERMANENT_HOLD } from './constants';

/** What the thermostat is set to. */
export interface Setting { preset: string; target: number }

export interface BoostState {
  previous: Setting;
  target: number;
  /** Epoch ms. */
  endsAt: number;
  /** Starting failed halfway: go back whatever the thermostat shows. */
  failed?: boolean;
}

export interface BoostHost {
  load(): BoostState | null;
  save(state: BoostState | null): Promise<void>;
  setPreset(preset: string): Promise<void>;
  setTarget(target: number): Promise<void>;
}

/** The gateway reports a written value after up to about 18 seconds; only then is it worth sending again. */
const SETTLE_MS = 60_000;

export class Boost {
  private readonly host: BoostHost;
  private readonly now: () => number;
  private state: BoostState | null;
  private busy = false;
  /** When the old setting was last sent. */
  private sentAt: number | null = null;

  constructor(host: BoostHost, now: () => number = Date.now) {
    this.host = host;
    this.now = now;
    this.state = host.load();
  }

  /** Hold `target` for `minutes`. During a boost this starts a new period and keeps the first old setting. */
  async start(current: Setting, target: number, minutes: number): Promise<void> {
    if (this.busy) throw new Error('The thermostat is busy with another boost, try again');
    const previous = this.state && this.holds(current, this.state) ? this.state.previous : { ...current };
    if (previous.preset !== PRESET_PERMANENT_HOLD && previous.preset !== PRESET_FOLLOW_SCHEDULE) {
      throw new Error('Boost needs a thermostat on its schedule or a permanent hold');
    }
    this.busy = true;
    try {
      // Saved first, so an app that stops halfway still goes back
      this.sentAt = null;
      await this.save({ previous, target, endsAt: this.now() + minutes * 60_000 });
      try {
        // The hold first: changing it can bring back a stored target
        if (current.preset !== PRESET_PERMANENT_HOLD) await this.host.setPreset(PRESET_PERMANENT_HOLD);
        await this.host.setTarget(target);
      } catch (err) {
        await this.save({ previous, target, endsAt: this.now(), failed: true });
        await this.restore().catch(() => undefined); // the next poll tries again
        throw err;
      }
    } finally {
      this.busy = false;
    }
  }

  /** Somebody chose another setting: keep that one. */
  async cancel(): Promise<void> {
    if (this.state) await this.save(null);
  }

  /** Call on every poll, with what the thermostat is set to now. */
  async check(current: Setting): Promise<void> {
    const { state } = this;
    if (!state || this.busy || this.now() < state.endsAt) return;
    if (this.sentAt !== null && this.now() - this.sentAt < SETTLE_MS) return;
    this.busy = true;
    try {
      const nothingToRestore = this.holds(state.previous, state);
      if (state.failed || (this.holds(current, state) && !nothingToRestore)) await this.restore();
      else await this.save(null); // it is back, or somebody changed it meanwhile
    } finally {
      this.busy = false;
    }
  }

  private holds(setting: Setting, state: BoostState): boolean {
    return setting.preset === PRESET_PERMANENT_HOLD && setting.target === state.target;
  }

  /** Send the old setting. The state stays until a later check sees that the thermostat took it. */
  private async restore(): Promise<void> {
    const { state } = this;
    if (!state) return;
    // The schedule brings its own temperature
    if (state.previous.preset === PRESET_PERMANENT_HOLD) await this.host.setTarget(state.previous.target);
    else await this.host.setPreset(state.previous.preset);
    this.sentAt = this.now();
    // Cancelled while sending: stay cancelled
    if (this.state?.failed) await this.save({ ...state, failed: false });
  }

  private async save(state: BoostState | null): Promise<void> {
    this.state = state;
    await this.host.save(state);
  }
}
