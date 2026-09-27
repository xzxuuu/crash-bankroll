import { describe, expect, it } from "vitest";
import { formatLamports, parseMultiplier, parseSolAmount } from "@/lib/amounts";

describe("amount parsing", () => {
  it("parses SOL into exact lamports", () => {
    expect(parseSolAmount("1.000000001")).toBe(1_000_000_001n);
    expect(parseSolAmount("0.1")).toBe(100_000_000n);
    expect(parseSolAmount("12")).toBe(12_000_000_000n);
  });

  it("rejects malformed or over-precise amounts", () => {
    expect(parseSolAmount("")).toBeNull();
    expect(parseSolAmount("-1")).toBeNull();
    expect(parseSolAmount("1.0000000001")).toBeNull();
    expect(parseSolAmount("1e2")).toBeNull();
    expect(parseSolAmount("1,000")).toBeNull();
  });

  it("parses multiplier display values into shared scale", () => {
    expect(parseMultiplier("1")).toBe(100);
    expect(parseMultiplier("2.35")).toBe(235);
    expect(parseMultiplier("0.99")).toBeNull();
    expect(parseMultiplier("2.345")).toBeNull();
    expect(parseMultiplier("42949672.95")).toBe(4_294_967_295);
    expect(parseMultiplier("42949672.96")).toBeNull();
  });

  it("formats lamports without floating point drift", () => {
    expect(formatLamports(1_000_000_001n, 9)).toBe("1.000000001");
    expect(formatLamports(12_345_678_901n, 2)).toBe("12.34");
  });
});
