import { describe, expect, it } from "vitest";
import { toAnchorUint64 } from "../src/solana-gateway.js";

describe("anchor argument encoding", () => {
  it("converts u64 arguments to BN because the borsh coder rejects plain numbers", () => {
    const value = toAnchorUint64(12_345);
    expect(value.toString()).toBe("12345");
    expect(typeof (value as unknown as { toArrayLike: unknown }).toArrayLike).toBe("function");
  });

  it("rejects values that cannot be represented exactly", () => {
    expect(() => toAnchorUint64(-1)).toThrow(RangeError);
    expect(() => toAnchorUint64(1.5)).toThrow(RangeError);
    expect(() => toAnchorUint64(Number.MAX_SAFE_INTEGER + 2)).toThrow(RangeError);
  });
});
