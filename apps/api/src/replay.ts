import type { ReplayProtection } from "./types.js";

export class MemoryReplayProtection implements ReplayProtection {
  private readonly claims = new Map<string, number>();

  public async initialize(): Promise<void> {
    return Promise.resolve();
  }

  public async close(): Promise<void> {
    this.claims.clear();
    return Promise.resolve();
  }

  public async claim(key: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const currentExpiry = this.claims.get(key);
    if (currentExpiry !== undefined && currentExpiry > now) {
      return false;
    }
    this.claims.set(key, now + ttlMs);
    if (this.claims.size > 10_000) {
      for (const [storedKey, expiry] of this.claims) {
        if (expiry <= now) {
          this.claims.delete(storedKey);
        }
      }
    }
    return true;
  }
}
