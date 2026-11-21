import { Fault } from './fault.js';

export function setting(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw Error(`Invalid ${name}`);
  return value;
}

// Never evict a live bucket to admit a new key: rotating identities must not reset limits.
export class RateLimit {
  private buckets = new Map<string, { count: number; until: number }>();
  constructor(
    readonly maximum: number,
    readonly interval = 60000,
    readonly keys = 4096,
    private clock = Date.now,
  ) {}
  private check(key: string) {
    const now = this.clock();
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.until <= now) {
      if (!bucket && this.buckets.size >= this.keys) {
        for (const [id, value] of this.buckets) if (value.until <= now) this.buckets.delete(id);
        if (this.buckets.size >= this.keys) throw new Fault('rate_limited', 429);
      }
      bucket = { count: 0, until: now + this.interval };
    }
    if (bucket.count >= this.maximum) throw new Fault('rate_limited', 429);
    return bucket;
  }
  take(key: string) {
    const bucket = this.check(key);
    bucket.count++;
    this.buckets.set(key, bucket);
  }
  // Each budget is distinct. No await or callback may separate checking from commit.
  static takeAll(requests: [RateLimit, string][]) {
    const reservations = requests.map(([limit, key]) => ({ limit, key, bucket: limit.check(key) }));
    for (const { limit, key, bucket } of reservations) {
      bucket.count++;
      limit.buckets.set(key, bucket);
    }
  }
}

export class Capacity {
  private count = 0;
  private bytes = 0;
  constructor(
    readonly maximum: number,
    readonly maximumBytes = Number.MAX_SAFE_INTEGER,
  ) {}
  available(bytes = 0) {
    return this.count < this.maximum && this.bytes + bytes <= this.maximumBytes;
  }
  take(bytes = 0) {
    if (!this.available(bytes)) throw new Fault('rate_limited', 429);
    this.count++;
    this.bytes += bytes;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.count--;
      this.bytes -= bytes;
    };
  }
}

export class AuthenticationAdmission {
  private active = new Map<string, number>();
  private capacity: Capacity;
  private sources: RateLimit;
  private global: RateLimit;
  constructor(
    maximum = setting('AUTH_CONCURRENCY', 16),
    private perSource = setting('AUTH_SOURCE_CONCURRENCY', 8),
    perMinute = setting('AUTH_REQUESTS_PER_MINUTE', 1200),
    sourcePerMinute = setting('AUTH_SOURCE_REQUESTS_PER_MINUTE', 600),
  ) {
    this.capacity = new Capacity(maximum);
    this.sources = new RateLimit(sourcePerMinute);
    this.global = new RateLimit(perMinute);
  }
  take(source: string) {
    if ((this.active.get(source) || 0) >= this.perSource) throw new Fault('rate_limited', 429);
    if (!this.capacity.available()) throw new Fault('rate_limited', 429);
    RateLimit.takeAll([
      [this.sources, source],
      [this.global, 'all'],
    ]);
    const release = this.capacity.take();
    this.active.set(source, (this.active.get(source) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      const remaining = this.active.get(source)! - 1;
      if (remaining) this.active.set(source, remaining);
      else this.active.delete(source);
    };
  }
}
