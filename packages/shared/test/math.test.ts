import { describe, expect, it } from "vitest";

import {
  HOUSE_EDGE_MAX_BPS,
  HOUSE_EDGE_MIN_BPS,
  MAX_MULTIPLIER,
  ONE_X,
  bytesToHex,
  crashMultiplierFromDigest,
  crashTimeMs,
  curveMultiplier,
  deriveCrash,
  payoutLamports,
  seedCommitment,
  tickMultiplierUpperBound,
} from "../src/index.js";

const ZERO_SEED = new Uint8Array(32);
const CLIENT_SEED = Uint8Array.from({ length: 32 }, (_, index) => index);

describe("crash math", () => {
  it("creates the canonical seed commitment", async () => {
    const commitment = await seedCommitment(ZERO_SEED);
    expect(bytesToHex(commitment)).toBe(
      "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925"
    );
  });

  it("forces values below one percent to 1x", () => {
    const digest = new Uint8Array(32);
    digest[7] = 0x02;
    const derivation = crashMultiplierFromDigest(digest, 200);
    expect(derivation.instantCrash).toBe(true);
    expect(derivation.crashMultiplier).toBe(ONE_X);
  });

  it("uses exact fixed-point arithmetic", () => {
    const digest = new Uint8Array(32);
    digest[0] = 0x80;
    const derivation = crashMultiplierFromDigest(digest, 200);
    expect(derivation.randomFraction).toBe(1n << 63n);
    expect(derivation.crashMultiplier).toBe(196);
  });

  it("derives deterministic outcomes", async () => {
    const input = {
      serverSeed: Uint8Array.from({ length: 32 }, (_, index) => index + 1),
      clientSeed: CLIENT_SEED,
      roundId: 42,
      houseEdgeBps: 200,
    };
    const first = await deriveCrash(input);
    const second = await deriveCrash(input);
    expect(first.digest).toEqual(second.digest);
    expect(first.crashMultiplier).toBe(second.crashMultiplier);
  });

  it("rejects multipliers outside the unsigned 32-bit protocol range", () => {
    expect(() => payoutLamports(1_000n, MAX_MULTIPLIER + 1)).toThrow();
  });

  it("tracks the exponential curve", () => {
    expect(curveMultiplier(0)).toBeCloseTo(100, 8);
    expect(curveMultiplier(1_000)).toBeCloseTo(106.1836546545, 9);
  });
});

describe("house edge range", () => {
  it("refuses an edge the program would reject, rather than computing a crash point from it", () => {
    // This used to accept anything that looked like a bps value, from 0 to 10000, while the
    // program and the Rust maths both refuse anything outside 1 to 2000. So the client could
    // derive and display an outcome the chain would never honour, and a player would be shown a
    // crash point that the payout they receive does not match.
    const digest = new Uint8Array(32).fill(0x11);
    for (const bad of [0, HOUSE_EDGE_MAX_BPS + 1, 10_000]) {
      expect(() => crashMultiplierFromDigest(digest, bad)).toThrow(/houseEdgeBps/);
    }
    for (const good of [HOUSE_EDGE_MIN_BPS, 500, HOUSE_EDGE_MAX_BPS]) {
      expect(() => crashMultiplierFromDigest(digest, good)).not.toThrow();
    }
  });
});

describe("tickMultiplierUpperBound", () => {
  it("matches the shared cross language vectors", async () => {
    const { default: vectors } = await import("../test-vectors/math-vectors.json", {
      with: { type: "json" }
    });
    for (const vector of vectors.tickMultiplierUpperBounds) {
      expect({
        elapsedMs: vector.elapsedMs,
        upperBound: String(tickMultiplierUpperBound(Number(vector.elapsedMs)))
      }).toEqual({ elapsedMs: vector.elapsedMs, upperBound: vector.upperBound });
    }
  });

  it("allows a target that is exactly on the curve", () => {
    for (const target of [100, 150, 200, 605, 1000]) {
      const elapsed = crashTimeMs(target);
      expect(tickMultiplierUpperBound(elapsed)).toBeGreaterThanOrEqual(target);
    }
  });

  it("refuses a target the curve has not reached", () => {
    expect(tickMultiplierUpperBound(0)).toBeLessThan(200);
    expect(tickMultiplierUpperBound(1_000)).toBeLessThan(200);
  });

  it("never exceeds the multiplier ceiling", () => {
    expect(tickMultiplierUpperBound(Number.MAX_SAFE_INTEGER)).toBe(MAX_MULTIPLIER);
  });
});
