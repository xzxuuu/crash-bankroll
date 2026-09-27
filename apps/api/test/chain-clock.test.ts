import { describe, expect, it } from "vitest";

import { parseChainNowMs } from "../src/solana-gateway.js";

const clockSysvar = (unixSeconds: bigint, slot = 4321n): Buffer => {
  const data = Buffer.alloc(40);
  data.writeBigInt64LE(slot, 0);
  data.writeBigInt64LE(1_600_000_000n, 8);
  data.writeBigInt64LE(10n, 16);
  data.writeBigInt64LE(11n, 24);
  data.writeBigInt64LE(unixSeconds, 32);
  return data;
};

describe("chain clock parsing", () => {
  it("reads unix_timestamp rather than the slot", () => {
    expect(parseChainNowMs(clockSysvar(1_700_000_123n))).toBe(1_700_000_123_000);
  });

  it("rejects a sysvar whose timestamp is not a real unix time", () => {
    expect(() => parseChainNowMs(clockSysvar(4_321n))).toThrow(/implausible/);
  });

  it("rejects a truncated account instead of reading garbage", () => {
    expect(() => parseChainNowMs(Buffer.alloc(12))).toThrow(/malformed/);
  });
});
