/** Most keys kept at once; past it, expired windows go first, then the oldest-inserted keys. */
const MAX_KEYS = 50_000;
/** Expired windows are swept at most this often, so a flood of new keys doesn't cost O(n) each. */
const PRUNE_EVERY_MS = 1_000;

/**
 * Fixed one-minute windows, kept in memory per hub instance. With several
 * instances behind a load balancer the effective limit is per instance, which
 * is enough to stop a runaway agent from flooding a project.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private lastPrune = 0;

  constructor(
    private readonly windowMs = 60_000,
    private readonly maxKeys = MAX_KEYS,
  ) {}

  allow(key: string, limit: number, now: Date): boolean {
    const t = now.getTime();
    const w = this.live(key, t);
    if (!w) {
      this.start(key, t);
      return true;
    }
    if (w.count >= limit) return false;
    w.count++;
    return true;
  }

  /** Whether `key` has already used up `limit` in its current window; counts nothing. */
  isLimited(key: string, limit: number, now: Date): boolean {
    const w = this.live(key, now.getTime());
    return !!w && w.count >= limit;
  }

  /** Counts one event for `key` without checking a limit. */
  record(key: string, now: Date): void {
    const t = now.getTime();
    const w = this.live(key, t);
    if (w) w.count++;
    else this.start(key, t);
  }

  /** How long until `key`'s current window ends, for a Retry-After. */
  retryAfterMs(key: string, now: Date): number {
    const w = this.windows.get(key);
    return w ? Math.max(0, w.start + this.windowMs - now.getTime()) : 0;
  }

  /** The number of keys held, for tests. */
  get size(): number {
    return this.windows.size;
  }

  private live(key: string, t: number) {
    const w = this.windows.get(key);
    return w && t - w.start < this.windowMs ? w : undefined;
  }

  private start(key: string, t: number): void {
    // Re-insert so a key that was just reset counts as the newest.
    this.windows.delete(key);
    this.windows.set(key, { start: t, count: 1 });
    if (this.windows.size > this.maxKeys) this.trim(t);
  }

  private trim(t: number): void {
    if (t - this.lastPrune >= PRUNE_EVERY_MS || t < this.lastPrune) {
      this.lastPrune = t;
      for (const [k, w] of this.windows) if (t - w.start >= this.windowMs) this.windows.delete(k);
    }
    // Map keeps insertion order, so the first keys are the oldest.
    for (const k of this.windows.keys()) {
      if (this.windows.size <= this.maxKeys) break;
      this.windows.delete(k);
    }
  }
}
