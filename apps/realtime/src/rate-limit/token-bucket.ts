export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs: number;
}

interface BucketEntry {
  count: number;
  windowResetAt: number;
}

/**
 * In-memory fixed-window / cooldown rate limiter for single-instance realtime server (B9, B10).
 */
export class RateLimiter {
  private readonly buckets = new Map<string, BucketEntry>();

  public consume(
    key: string,
    limit: number,
    windowMs: number,
    nowMs = Date.now(),
  ): RateLimitResult {
    const existing = this.buckets.get(key);
    if (!existing || nowMs >= existing.windowResetAt) {
      this.buckets.set(key, {
        count: 1,
        windowResetAt: nowMs + windowMs,
      });
      return { allowed: true, retryAfterMs: 0 };
    }

    if (existing.count >= limit) {
      return {
        allowed: false,
        retryAfterMs: Math.max(0, existing.windowResetAt - nowMs),
      };
    }

    existing.count += 1;
    return { allowed: true, retryAfterMs: 0 };
  }

  public clear(prefix?: string): void {
    if (!prefix) {
      this.buckets.clear();
      return;
    }
    for (const key of this.buckets.keys()) {
      if (key.startsWith(prefix)) {
        this.buckets.delete(key);
      }
    }
  }
}
