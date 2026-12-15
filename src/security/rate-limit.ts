export interface RatePolicy {
  limit: number;
  windowMs: number;
}

export const UPDATE_RATE: RatePolicy = { limit: 20, windowMs: 60_000 };
export const PROMPT_RATE: RatePolicy = { limit: 6, windowMs: 60_000 };

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  allow(key: string, now: number, policy: RatePolicy): boolean {
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < policy.windowMs);
    if (recent.length >= policy.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }

  reset(): void {
    this.hits.clear();
  }
}
