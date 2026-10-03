import { Redis } from "ioredis";

import type { ReplayProtection, PublicRoundState } from "./types.js";

export interface RedisReplayOptions {
  readonly url: string;
  readonly keyPrefix?: string;
  readonly connectTimeoutMs?: number;
  /**
   * Whether to keep replay protection in this process when redis is unreachable.
   *
   * Only correct for a single instance. Opt in deliberately.
   */
  readonly allowMemoryFallback?: boolean;
  readonly logger?: {
    warn(payload: unknown, message?: string): void;
  };
}

export class RedisReplayProtection implements ReplayProtection {
  private readonly url: string;
  private readonly keyPrefix: string;
  private readonly connectTimeoutMs: number;
  private readonly allowMemoryFallback: boolean;
  private readonly logger: RedisReplayOptions["logger"];
  private readonly memoryClaims = new Map<string, number>();
  private client: Redis | undefined;
  private connectPromise: Promise<void> | undefined;
  private unavailable = false;

  public constructor(options: RedisReplayOptions) {
    this.url = options.url;
    this.keyPrefix = options.keyPrefix ?? "crash:";
    this.connectTimeoutMs = options.connectTimeoutMs ?? 250;
    // Failing closed is the default, because the fallback is only correct for one process.
    // A per process set of used nonces stops a replay on the instance that saw it and not on
    // any other, so turning a redis outage into a silent guarantee is worse than refusing the
    // request. Production already passed false here; making it the default means a future
    // caller gets the safe behaviour without having to know the fallback is unsafe at scale.
    this.allowMemoryFallback = options.allowMemoryFallback ?? false;
    this.logger = options.logger;
  }

  public async initialize(): Promise<void> {
    if (!this.allowMemoryFallback) {
      await this.getClient();
    }
  }

  public async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.connectPromise = undefined;
    if (client === undefined) {
      return;
    }
    try {
      if (client.status === "ready") {
        await client.quit();
      } else {
        client.disconnect();
      }
    } catch {
      client.disconnect();
    }
  }

  public async claim(key: string, ttlMs: number): Promise<boolean> {
    const namespacedKey = `${this.keyPrefix}nonce:${key}`;
    const client = await this.getClient();
    if (client !== undefined) {
      try {
        const result = await client.set(namespacedKey, "1", "PX", ttlMs, "NX");
        return result === "OK";
      } catch {
        this.unavailable = true;
        if (!this.allowMemoryFallback) {
          throw new Error("Redis replay protection is unavailable");
        }
      }
    }
    if (!this.allowMemoryFallback) {
      throw new Error("Redis replay protection is unavailable");
    }
    return this.claimInMemory(namespacedKey, ttlMs);
  }

  public async setRoundState(
    roundId: number,
    state: PublicRoundState,
    ttlMs: number
  ): Promise<void> {
    const client = await this.getClient();
    if (client === undefined) {
      return;
    }
    try {
      await client.set(
        `${this.keyPrefix}round:${roundId}`,
        serializeRoundState(state),
        "PX",
        ttlMs
      );
    } catch (error) {
      this.unavailable = true;
      // Said out loud, because nothing else reports it. Round state has a safe fallback: it is
      // reconstructed from the chain, so the engine keeps working and keeps settling rounds
      // correctly. What it does not do is tell anyone, so a cache that has been failing for an
      // hour looks exactly like one that is being written and read normally, and the only
      // symptom is the engine doing more work than it should with no visible cause.
      this.logger?.warn(
        { dependency: "redis", roundId, error: error instanceof Error ? error.message : String(error) },
        "Round state could not be cached; it will be rebuilt from the chain on the next read"
      );
    }
  }

  public async getRoundState(roundId: number): Promise<PublicRoundState | undefined> {
    const client = await this.getClient();
    if (client === undefined) {
      return undefined;
    }
    try {
      const value = await client.get(`${this.keyPrefix}round:${roundId}`);
      return value === null ? undefined : parseRoundState(value);
    } catch {
      this.unavailable = true;
      return undefined;
    }
  }

  private async getClient(): Promise<Redis | undefined> {
    if (this.unavailable) {
      return undefined;
    }
    if (this.client !== undefined && this.client.status === "ready") {
      return this.client;
    }
    if (this.connectPromise !== undefined) {
      await this.connectPromise;
      return this.client?.status === "ready" ? this.client : undefined;
    }
    const client = new Redis(this.url, {
      lazyConnect: true,
      connectTimeout: this.connectTimeoutMs,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null
    });
    client.on("error", () => undefined);
    this.client = client;
    this.connectPromise = client.connect().then(() => undefined).catch((error: unknown) => {
      this.unavailable = true;
      this.client?.disconnect();
      this.client = undefined;
      if (!this.allowMemoryFallback) {
        throw new Error("Redis replay protection is unavailable", { cause: error });
      }
      this.logger?.warn({ dependency: "redis" }, "Redis unavailable; using memory fallback");
    });
    await this.connectPromise;
    this.connectPromise = undefined;
    return this.client?.status === "ready" ? this.client : undefined;
  }

  private claimInMemory(key: string, ttlMs: number): boolean {
    const now = Date.now();
    const expiry = this.memoryClaims.get(key);
    if (expiry !== undefined && expiry > now) {
      return false;
    }
    this.memoryClaims.set(key, now + ttlMs);
    if (this.memoryClaims.size > 10_000) {
      for (const [storedKey, storedExpiry] of this.memoryClaims) {
        if (storedExpiry <= now) {
          this.memoryClaims.delete(storedKey);
        }
      }
    }
    return true;
  }
}

function serializeRoundState(state: PublicRoundState): string {
  return JSON.stringify(state, (_, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value
  );
}

function parseRoundState(value: string): PublicRoundState {
  const parsed = JSON.parse(value) as Record<string, unknown>;
  const base = {
    roundId: Number(parsed.roundId),
    commitment: String(parsed.commitment),
    clientCommitment: String(parsed.clientCommitment),
    clientSeed: String(parsed.clientSeed),
    houseEdgeBps: Number(parsed.houseEdgeBps),
    ...(typeof parsed.startAt === "number" ? { startAt: parsed.startAt } : {}),
    totalWagered: BigInt(String(parsed.totalWagered)),
    totalPayout: BigInt(String(parsed.totalPayout)),
    totalBets: Number(parsed.totalBets)
  };
  const status = String(parsed.status) as PublicRoundState["status"];
  if (status === "waiting" || status === "countdown" || status === "active") {
    return { ...base, status };
  }
  if (status === "crashed" || status === "settled") {
    return {
      ...base,
      status,
      ...(typeof parsed.revealedSeed === "string" ? { revealedSeed: parsed.revealedSeed } : {}),
      ...(typeof parsed.crashMultiplier === "number" ? { crashMultiplier: parsed.crashMultiplier } : {}),
      ...(typeof parsed.crashAt === "number" ? { crashAt: parsed.crashAt } : {})
    };
  }
  throw new Error("Invalid round state status");
}
