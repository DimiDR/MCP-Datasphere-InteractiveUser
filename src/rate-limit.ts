/**
 * Token bucket per key (principal or client IP). In-process only: with N instances the effective limit is
 * N times higher, which is one reason the deployment runs a single instance (see docs/Betrieb-Mehrbenutzer.md).
 */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; updated: number }>();

  constructor(private readonly perMinute: number, private readonly maxKeys = 10_000) {}

  get enabled(): boolean {
    return this.perMinute > 0;
  }

  /** Take one token. Returns 0 if allowed, otherwise the seconds until the next token. */
  take(key: string, now = Date.now()): number {
    if (!this.enabled) return 0;
    const ratePerMs = this.perMinute / 60_000;
    let bucket = this.buckets.get(key);
    if (bucket) {
      this.buckets.delete(key); // re-insert to keep LRU order
      bucket.tokens = Math.min(this.perMinute, bucket.tokens + (now - bucket.updated) * ratePerMs);
      bucket.updated = now;
    } else {
      bucket = { tokens: this.perMinute, updated: now };
    }
    this.buckets.set(key, bucket);
    if (this.buckets.size > this.maxKeys) this.buckets.delete(this.buckets.keys().next().value as string);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil((1 - bucket.tokens) / ratePerMs / 1000));
  }
}
