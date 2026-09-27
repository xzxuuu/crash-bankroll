import type { RateLimitDecision } from "./types.js";

interface WindowState {
  startedAt: number;
  count: number;
}

export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, WindowState>();

  public constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number
  ) {}

  public check(key: string, now: number): RateLimitDecision {
    const current = this.windows.get(key);
    if (current === undefined || now - current.startedAt >= this.windowMs) {
      this.windows.set(key, { startedAt: now, count: 1 });
      this.prune(now);
      return { allowed: true, retryAfterMs: 0 };
    }
    if (current.count >= this.maxRequests) {
      return {
        allowed: false,
        retryAfterMs: Math.max(1, this.windowMs - (now - current.startedAt))
      };
    }
    current.count += 1;
    return { allowed: true, retryAfterMs: 0 };
  }

  public clear(): void {
    this.windows.clear();
  }

  private prune(now: number): void {
    if (this.windows.size < 10_000) {
      return;
    }
    for (const [key, state] of this.windows) {
      if (now - state.startedAt >= this.windowMs) {
        this.windows.delete(key);
      }
    }
  }
}
