// Fixed-window-free rate limiting: a token bucket per key, refilled continuously.
//
// Limits exist to bound cost and abuse — one client signing up thousands of guests, or flooding a
// room, or hammering an upstream endpoint through discovery — not to be a fair-share scheduler. A
// bucket with a burst allowance is enough for that and never punishes normal human typing.
export type RateDecision = {
  allowed: boolean;
  /** Whole seconds until at least one token is available; 0 when allowed. */
  retryAfterSeconds: number;
  /** Tokens left after this decision, for headers and tests. */
  remaining: number;
};

export type RateLimiter = {
  /** Consume `cost` tokens for `key`; never consumes when the bucket cannot pay. */
  check(key: string, cost?: number): RateDecision;
  /** Distinct keys currently tracked (buckets are pruned once they refill to full). */
  tracked(): number;
};

export type RateLimiterOptions = {
  /** Tokens replenished per minute. */
  perMinute: number;
  /** Bucket capacity; defaults to twice the per-minute rate so short bursts feel free. */
  burst?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Buckets idle longer than this are dropped once they are back at full capacity. */
  pruneAfterMs?: number;
};

const SWEEP_INTERVAL_MS = 60_000;

export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const perMinute = Math.max(1, options.perMinute);
  const capacity = options.burst ?? perMinute * 2;
  const now = options.now ?? (() => Date.now());
  const pruneAfterMs = options.pruneAfterMs ?? 10 * 60_000;

  const buckets = new Map<string, { tokens: number; at: number }>();
  let lastSweep = now();

  const refillFor = (bucket: { tokens: number; at: number }): number => {
    const elapsedMs = Math.max(0, now() - bucket.at);
    return Math.min(capacity, bucket.tokens + (elapsedMs * perMinute) / 60_000);
  };

  const sweep = (): void => {
    if (now() - lastSweep < SWEEP_INTERVAL_MS) return;
    lastSweep = now();
    for (const [key, bucket] of buckets) {
      if (now() - bucket.at > pruneAfterMs && refillFor(bucket) >= capacity) buckets.delete(key);
    }
  };

  return {
    check(key: string, cost = 1): RateDecision {
      sweep();
      const existing = buckets.get(key);
      const tokens = existing ? refillFor(existing) : capacity;
      const at = existing?.at ?? now();

      if (tokens < cost) {
        // Keep the bucket's own clock: refilling continues from when it last spoke.
        buckets.set(key, { tokens, at });
        const needed = cost - tokens;
        return { allowed: false, retryAfterSeconds: Math.ceil((needed * 60_000) / perMinute), remaining: Math.floor(tokens) };
      }

      buckets.set(key, { tokens: tokens - cost, at: now() });
      return { allowed: true, retryAfterSeconds: 0, remaining: Math.floor(tokens - cost) };
    },
    tracked: () => buckets.size,
  };
}

/**
 * The client address a rate limit should key on. `x-forwarded-for` is only believable when something
 * in front of this process sets it; without `TRUST_PROXY` every unauthenticated request shares one
 * bucket rather than letting clients invent addresses.
 */
export function clientKey(forwardedFor: string | undefined, trustProxy: boolean): string {
  if (!trustProxy) return "unauthenticated";
  const first = forwardedFor?.split(",")[0]?.trim();
  return first && first.length > 0 ? first : "unknown-address";
}
