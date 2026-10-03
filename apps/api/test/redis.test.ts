import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PublicRoundState } from "../src/types.js";

// A stand in for ioredis. It records exactly what it was asked for, because the whole point
// of the production replay protection is one property of one call: the claim must be a single
// atomic set-if-absent with a expiry, or two requests carrying the same nonce can both be told
// they are the first. Dropping the NX from that call would leave every test here green and
// leave a nonce usable twice.
interface RedisCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

const calls: RedisCall[] = [];
let connectFails = false;
// Makes one operation fail without taking the client down, which is the only way to reach a
// write that fails while the connection itself is healthy.
let setFails = false;
const store = new Map<string, string>();

class FakeRedis {
  public status = "wait";

  public constructor(
    public readonly url: string,
    public readonly options?: unknown
  ) {
    calls.push({ method: "new", args: [url, options] });
  }

  public on(): this {
    return this;
  }

  public async connect(): Promise<void> {
    calls.push({ method: "connect", args: [] });
    if (connectFails) {
      throw new Error("redis is down");
    }
    this.status = "ready";
  }

  public async quit(): Promise<void> {
    calls.push({ method: "quit", args: [] });
    this.status = "end";
  }

  public disconnect(): void {
    calls.push({ method: "disconnect", args: [] });
    this.status = "end";
  }

  public async set(key: string, ...rest: unknown[]): Promise<"OK" | null> {
    calls.push({ method: "set", args: [key, ...rest] });
    if (setFails) {
      throw new Error("write timed out");
    }
    const nx = rest.includes("NX");
    if (nx && store.has(key)) {
      return null;
    }
    store.set(key, String(rest[0]));
    return "OK";
  }

  public async get(key: string): Promise<string | null> {
    calls.push({ method: "get", args: [key] });
    return store.get(key) ?? null;
  }
}

vi.mock("ioredis", () => ({ Redis: FakeRedis }));

const { RedisReplayProtection } = await import("../src/redis.js");

const roundState = (overrides: Record<string, unknown> = {}): PublicRoundState =>
  ({
    roundId: 7,
    status: "crashed",
    commitment: "a".repeat(64),
    clientCommitment: "b".repeat(64),
    clientSeed: "c".repeat(64),
    houseEdgeBps: 500,
    totalWagered: 1_000n,
    totalPayout: 0n,
    totalBets: 1,
    crashMultiplier: 150,
    ...overrides
  }) as unknown as PublicRoundState;

const build = (
  options: {
    allowMemoryFallback?: boolean;
    keyPrefix?: string;
    logger?: { warn: (payload: unknown, message: string) => void };
  } = {}
) =>
  new RedisReplayProtection({
    url: "redis://unused",
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.allowMemoryFallback === undefined
      ? {}
      : { allowMemoryFallback: options.allowMemoryFallback }),
    ...(options.keyPrefix === undefined ? {} : { keyPrefix: options.keyPrefix })
  });

describe("redis replay protection", () => {
  beforeEach(() => {
    calls.length = 0;
    store.clear();
    connectFails = false;
    setFails = false;
  });

  it("claims a nonce with a single atomic set-if-absent carrying the expiry", async () => {
    // NX is what makes two concurrent requests with the same nonce resolve to one winner, and
    // PX is what makes the claim expire. Both are load bearing and neither is obvious.
    const protection = build();
    await protection.initialize();
    await protection.claim("player:nonce-atomic", 30_000);
    const claim = calls.find((call) => call.method === "set");
    expect(claim?.args.slice(1)).toEqual(["1", "PX", 30_000, "NX"]);
  });

  it("lets the first nonce through and refuses the second", async () => {
    const protection = build();
    await protection.initialize();
    expect(await protection.claim("player:nonce-1", 30_000)).toBe(true);
    expect(await protection.claim("player:nonce-1", 30_000)).toBe(false);
  });

  it("namespaces the nonce so two deployments cannot collide on one key", async () => {
    const protection = build({ keyPrefix: "other:" });
    await protection.initialize();
    await protection.claim("player:nonce-1", 30_000);
    expect(store.has("other:nonce:player:nonce-1")).toBe(true);
    expect(store.has("crash:nonce:player:nonce-1")).toBe(false);
  });

  // The fallback keeps used nonces in this process. That is correct for one instance and
  // wrong for two, which is why it is opt in, and this pins what opting in actually does.
  it("refuses to fall back when redis is down unless the caller opted in", async () => {
    connectFails = true;
    const protection = build();
    await expect(protection.initialize()).rejects.toThrow(/unavailable/i);
  });

  it("still refuses a replayed nonce when the fallback is opted into", async () => {
    connectFails = true;
    const protection = build({ allowMemoryFallback: true });
    await protection.initialize();
    expect(await protection.claim("player:nonce-2", 30_000)).toBe(true);
    expect(await protection.claim("player:nonce-2", 30_000)).toBe(false);
  });

  // This is the hazard the opt in carries, written down rather than asserted away. A claim
  // that went through redis is invisible to the in process fallback, so once redis goes away
  // the same nonce can be taken again. It is why the default is to fail closed rather than to
  // fall back, and why the fallback is only ever right for a single instance.
  it("cannot see a redis claim once it falls back to memory, which is why it is opt in", async () => {
    const protection = build({ allowMemoryFallback: true });
    await protection.initialize();
    expect(await protection.claim("player:nonce-3", 30_000)).toBe(true);
    // the process loses redis and falls back to memory, which has not seen the nonce
    (protection as unknown as { unavailable: boolean }).unavailable = true;
    expect(await protection.claim("player:nonce-3", 30_000)).toBe(true);
  });

  it("round trips a round state through the client", async () => {
    const protection = build();
    await protection.initialize();
    const state = roundState();
    await protection.setRoundState(7, state, 60_000);
    const read = await protection.getRoundState(7);
    expect(read).toMatchObject({ roundId: 7, status: "crashed", crashMultiplier: 150 });
    // the money columns are bigints and must not come back as numbers
    expect(typeof (read as { totalWagered: unknown }).totalWagered).toBe("bigint");
  });

  it("reports no round state for a round it has never stored", async () => {
    const protection = build();
    await protection.initialize();
    expect(await protection.getRoundState(99)).toBeUndefined();
  });

  it("stays unreachable after redis fails once, rather than reconnecting per request", async () => {
    connectFails = true;
    const protection = build({ allowMemoryFallback: true });
    await protection.initialize();
    await protection.claim("player:nonce-4", 30_000);
    const connects = calls.filter((call) => call.method === "connect").length;
    await protection.claim("player:nonce-5", 30_000);
    expect(calls.filter((call) => call.method === "connect").length).toBe(connects);
  });

  it("says so when a round state cannot be cached, rather than failing silently", async () => {
    // The engine still works: round state is rebuilt from the chain on the next read. What it
    // must not do is fail quietly, because a cache that stopped being written looks identical
    // to one that is being written normally and the only symptom is unexplained extra work.
    const warnings: string[] = [];
    const protection = build({
      logger: { warn: (_payload, message) => warnings.push(message) }
    });
    setFails = true;
    await protection.setRoundState(7, roundState(), 60_000);
    expect(warnings.some((message) => /round state could not be cached/i.test(message))).toBe(true);
  });
});