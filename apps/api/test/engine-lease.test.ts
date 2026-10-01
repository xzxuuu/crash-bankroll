import { beforeEach, describe, expect, it, vi } from "vitest";

// A stand in for the postgres client the lease uses. The lease's whole claim on being the only
// engine rests on the lock, and every way it can lose that claim is a branch the rest of the
// suite never touches, because it is the one file that talks to a live database in production
// and has no test at all.
const calls: { readonly sql: string; readonly values: readonly unknown[] }[] = [];
let tryLockResult = true;
let advisoryLockRows: { held: boolean }[] = [{ held: true }];
let queryFails = false;
let ownedLocks = 0;
let clientOptions: Record<string, unknown> = {};

const fakeSql = (
  strings: TemplateStringsArray,
  ...values: unknown[]
): Promise<readonly Record<string, unknown>[]> => {
  const sql = strings.join("?").replace(/\s+/g, " ").trim();
  calls.push({ sql, values });
  if (queryFails) {
    throw new Error("database is unreachable");
  }
  if (sql.includes("pg_try_advisory_lock")) {
    return Promise.resolve([{ acquired: tryLockResult }] as never);
  }
  if (sql.includes("pg_locks")) {
    return Promise.resolve(advisoryLockRows as never);
  }
  if (sql.includes("pg_advisory_unlock")) {
    ownedLocks = Math.max(0, ownedLocks - 1);
    return Promise.resolve([] as never);
  }
  if (sql.includes("pg_backend_pid")) {
    return Promise.resolve([{ pid: "4242" }] as never);
  }
  throw new Error(`unexpected query: ${sql}`);
};

const fakeClient = Object.assign(fakeSql, {
  end: (): Promise<void> => Promise.resolve()
});

vi.mock("postgres", () => ({
  default: (_url: string, options: Record<string, unknown>) => {
    clientOptions = options ?? {};
    return fakeClient;
  }
}));

const { tryAcquireEngineLease, DEFAULT_ENGINE_LEASE_KEY } = await import("../src/engine-lease.js");

const lease = (key = DEFAULT_ENGINE_LEASE_KEY) =>
  tryAcquireEngineLease({ connectionString: "postgres://unused", leaseKey: key });

describe("the engine lease", () => {
  beforeEach(() => {
    calls.length = 0;
    tryLockResult = true;
    advisoryLockRows = [{ held: true }];
    queryFails = false;
    ownedLocks = 0;
    clientOptions = {};
  });

  it("takes the lock and reports holding it", async () => {
    const held = await lease();
    expect(held).toBeDefined();
    expect(await held?.isHeld()).toBe(true);
    // the lock is asked for by its numeric key, since that is what the key is
    expect(calls[0]?.values).toEqual([DEFAULT_ENGINE_LEASE_KEY]);
  });

  it("refuses to start when another instance holds it", async () => {
    tryLockResult = false;
    expect(await lease()).toBeUndefined();
  });

  it("keeps the session alive, because the lock lives on it", async () => {
    // A connection reaped for idleness takes the advisory lock with it. The engine would carry
    // on believing it owns the pool while another instance takes it, so the keepalive is what
    // makes the lease mean anything between writes.
    await lease();
    expect(clientOptions.keep_alive).toBeGreaterThan(0);
    // and it is a single dedicated connection, since a pooled one could hand the lock away
    expect(clientOptions.max).toBe(1);
  });

  it("reports the lock lost when pg_locks no longer shows it on this session", async () => {
    const held = await lease();
    expect(await held?.isHeld()).toBe(true);
    // the session was replaced, so the lock belongs to somebody else now
    advisoryLockRows = [{ held: false }];
    expect(await held?.isHeld()).toBe(false);
  });

  // Readiness turns on this. A lease whose holder cannot tell is worse than no lease, because
  // the operator sees a healthy engine while two of them settle the same rounds.
  it("reports the lock lost when the question cannot be asked", async () => {
    const held = await lease();
    queryFails = true;
    expect(await held?.isHeld()).toBe(false);
  });

  it("releases the lock and can be released twice", async () => {
    const held = await lease();
    await held?.release();
    await held?.release();
    const unlocks = calls.filter((call) => call.sql.includes("pg_advisory_unlock"));
    expect(unlocks).toHaveLength(1);
    // a released lease must not keep claiming to hold a lock nobody is protecting
    expect(await held?.isHeld()).toBe(false);
  });

  it("closes cleanly even when the unlock cannot reach the database", async () => {
    const held = await lease();
    queryFails = true;
    // the session is gone, so there is nothing to unlock and failing to do it must not stop a
    // shutdown from completing
    await expect(held?.release()).resolves.toBeUndefined();
  });

  it("propagates a failure to reach the database when the fallback is off", async () => {
    queryFails = true;
    await expect(lease()).rejects.toThrow();
  });

  it("does not let two keys collide", async () => {
    const one = await lease(DEFAULT_ENGINE_LEASE_KEY);
    const other = await lease(DEFAULT_ENGINE_LEASE_KEY + 1);
    expect(one).toBeDefined();
    expect(other).toBeDefined();
    const keys = calls.map((call) => call.values[0]).filter((value) => typeof value === "number");
    expect(new Set(keys).size).toBeGreaterThan(1);
  });
});