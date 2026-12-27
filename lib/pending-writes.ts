/**
 * Values a command has just written. The gateway needs up to about 18 seconds
 * to report a written value, so the polls in between still carry the old one;
 * showing that would make the value jump back and fire flows. No Homey
 * runtime, so it can be unit tested.
 */

/** How long a differing polled value is ignored. After that the gateway did not take the write. */
const HOLD_MS = 30000;

// eslint-disable-next-line import/prefer-default-export -- imported by name like the rest of lib
export class PendingWrites {
  private readonly pending = new Map<string, { value: unknown; until: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /**
   * Run `send`, and await `values` (by capability) in the polls that follow.
   * An undefined value stops awaiting that capability: the command decides it too.
   */
  async write(values: Record<string, unknown>, send: () => Promise<void>): Promise<void> {
    const until = this.now() + HOLD_MS;
    const added = Object.entries(values).map(([capability, value]) => ({ capability, entry: { value, until } }));
    for (const { capability, entry } of added) {
      if (entry.value === undefined) this.pending.delete(capability);
      else this.pending.set(capability, entry);
    }
    try {
      await send();
    } catch (err) {
      for (const { capability, entry } of added) {
        if (this.pending.get(capability) === entry) this.pending.delete(capability);
      }
      throw err;
    }
  }

  /** Whether to show a polled value: false while it can be from before the last write. */
  accepts(capability: string, polled: unknown): boolean {
    const entry = this.pending.get(capability);
    if (!entry) return true;
    if (polled !== entry.value && this.now() < entry.until) return false;
    this.pending.delete(capability);
    return true;
  }
}
