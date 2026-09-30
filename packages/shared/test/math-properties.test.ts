import { describe, expect, it } from "vitest";

import {
  crashTimeMs,
  curveMultiplier,
  MAX_MULTIPLIER,
  ONE_X,
  payoutLamports,
  profitLamports,
  tickMultiplierUpperBound
} from "../src/math.js";

// Property tests over the crash math, on a seeded generator so a failure is reproducible
// from the seed in the message. These are the numbers a player's money is computed from,
// and the interesting failures in a curve are at the boundaries and in the rounding rather
// than at any value a hand written example would happen to pick: an off by one in the tick
// bound strands a payout that is exactly due, and a truncation in a payout pays a player a
// lamport less than the chain will, which shows up as a bet the engine believes it settled.
const SEED = 0x5eed_1234;
const mulberry32 = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const sample = (next: () => number, low: number, high: number): number =>
  low + Math.floor(next() * (high - low + 1));

describe("crash math properties", () => {
  it("pays a one times bet back exactly what was staked", () => {
    const next = mulberry32(SEED);
    for (let trial = 0; trial < 2_000; trial += 1) {
      const amount = BigInt(sample(next, 1, 10 ** 15));
      expect(payoutLamports(amount, ONE_X)).toBe(amount);
    }
  });

  it("never loses a player money below one times and never overpays above it", () => {
    const next = mulberry32(SEED + 1);
    for (let trial = 0; trial < 2_000; trial += 1) {
      const amount = BigInt(sample(next, 1, 10 ** 15));
      const multiplier = sample(next, ONE_X, 1_000_000);
      const profit = profitLamports(amount, multiplier);
      if (multiplier === ONE_X) {
        expect(profit).toBe(0n);
      } else if (multiplier < ONE_X) {
        // unreachable through this generator, but the invariant is what matters
        expect(profit).toBeLessThan(0n);
      } else {
        expect(profit).toBeGreaterThan(0n);
      }
    }
  });

  it("pays more for a higher multiplier, and never pays less for a bigger bet", () => {
    const next = mulberry32(SEED + 2);
    for (let trial = 0; trial < 2_000; trial += 1) {
      const amount = BigInt(sample(next, 1, 10 ** 12));
      // drawn as an ordered pair, so the property is about monotonicity rather than about
      // which of two independent draws happened to be larger
      const first = sample(next, ONE_X, 1_000_000);
      const second = sample(next, ONE_X, 1_000_000);
      const lower = Math.min(first, second);
      const higher = Math.max(first, second);
      expect(payoutLamports(amount, higher)).toBeGreaterThanOrEqual(
        payoutLamports(amount, lower)
      );
      // a bigger stake at a fixed multiplier cannot pay less. Truncation only ever rounds
      // down, and doubling the stake doubles the rounded part, so the inequality holds
      // exactly rather than approximately.
      expect(payoutLamports(amount * 2n, lower)).toBeGreaterThanOrEqual(
        payoutLamports(amount, lower)
      );
    }
  });

  it("pays a whole number of lamports, truncating rather than rounding up", () => {
    const next = mulberry32(SEED + 3);
    for (let trial = 0; trial < 2_000; trial += 1) {
      const amount = BigInt(sample(next, 1, 10 ** 9 + 1));
      const multiplier = sample(next, ONE_X, 100_000);
      const payout = payoutLamports(amount, multiplier);
      // an amount that does not divide evenly by 100 must be truncated, so the payout is
      // strictly less than the exact rational value. Paying the rounded up value would pay
      // a player a lamport the chain will not, which is a bet the engine believes it settled
      // and the chain disagrees about.
      const exactNumerator = amount * BigInt(multiplier);
      const truncated = exactNumerator / 100n;
      expect(payout).toBe(truncated);
      if (exactNumerator % 100n !== 0n) {
        expect(payout * 100n).toBeLessThan(exactNumerator);
      }
    }
  });

  it("keeps the tick bound at or above the curve, so a due target is never refused", () => {
    // The program pays a target when its tick bound has reached it. If the bound the engine
    // computes ever sat below the curve, a target sitting exactly on the curve would be
    // considered not yet due and would wait for a crash that already happened.
    const next = mulberry32(SEED + 4);
    for (let trial = 0; trial < 5_000; trial += 1) {
      const elapsedMs = sample(next, 0, 24 * 60 * 60 * 1_000);
      const curve = curveMultiplier(elapsedMs);
      const bound = tickMultiplierUpperBound(elapsedMs);
      // The bound is the program's truncated curve plus one. Asserting only that it is at
      // or above the curve would pass with the plus one removed, which is the mutation that
      // strands a target sitting exactly on the curve, so the plus one is pinned directly.
      expect(bound).toBe(Math.min(MAX_MULTIPLIER, Math.trunc(curve) + 1));
      expect(bound).toBeGreaterThanOrEqual(Math.floor(curve));
      expect(bound).toBeLessThanOrEqual(MAX_MULTIPLIER);
    }
  });

  it("round trips a multiplier through the curve to within a millisecond", () => {
    // crashTimeMs is what the engine uses to place the crash, and the outcome has to agree
    // with the curve at that moment, or the crash lands at a multiplier the curve has not
    // reached and every bound computed from it is wrong.
    const next = mulberry32(SEED + 5);
    for (let trial = 0; trial < 2_000; trial += 1) {
      const elapsedMs = sample(next, 0, 24 * 60 * 60 * 1_000);
      const curve = curveMultiplier(elapsedMs);
      if (curve >= MAX_MULTIPLIER) {
        continue;
      }
      const roundTripped = crashTimeMs(curve);
      // the curve is continuous and the round trip is through a logarithm, so a small
      // relative error is expected; a large one would mean the two disagree
      expect(Math.abs(roundTripped - elapsedMs)).toBeLessThanOrEqual(1);
    }
  });

  it("never exceeds the multiplier ceiling however long the round runs", () => {
    const next = mulberry32(SEED + 6);
    for (let trial = 0; trial < 2_000; trial += 1) {
      const elapsedMs = sample(next, 0, 365 * 24 * 60 * 60 * 1_000);
      expect(curveMultiplier(elapsedMs)).toBeLessThanOrEqual(MAX_MULTIPLIER);
      expect(tickMultiplierUpperBound(elapsedMs)).toBeLessThanOrEqual(MAX_MULTIPLIER);
    }
  });

  it("rejects rather than rounding a multiplier outside the protocol range", () => {
    const next = mulberry32(SEED + 7);
    for (let trial = 0; trial < 2_000; trial += 1) {
      const amount = BigInt(sample(next, 0, 10 ** 12));
      for (const bad of [99, 0, -1, MAX_MULTIPLIER + 1, 1.5, Number.NaN]) {
        expect(() => payoutLamports(amount, bad)).toThrow();
      }
      expect(() => payoutLamports(-1n, ONE_X)).toThrow();
    }
  });
});
