import { describe, expect, it } from "vitest";

import {
  MAX_MULTIPLIER,
  ONE_X,
  bytesToHex,
  crashMultiplierFromDigest,
  curveMultiplier,
  deriveCrash,
  payoutLamports,
  seedCommitment,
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
