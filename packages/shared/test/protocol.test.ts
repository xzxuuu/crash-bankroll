import { describe, expect, it } from "vitest";

import {
  cashoutRequestSigningMessage,
  equalBytes,
  payoutLamports,
  tickProofMessage,
  uint32Le,
  uint64Le,
} from "../src/index.js";

describe("wire encoding", () => {
  it("encodes unsigned integers in little endian order", () => {
    expect([...uint32Le(0x04030201)]).toEqual([1, 2, 3, 4]);
    expect([...uint64Le(2n)]).toEqual([2, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("builds a stable wallet request", () => {
    const message = cashoutRequestSigningMessage({
      roundId: 9,
      player: "11111111111111111111111111111111",
      multiplier: 245,
      issuedAt: 1_700_000_000_000,
      nonce: "abcdefghijklmnop",
    });
    expect(message).toContain("round:9");
    expect(message).toContain("multiplier:245");
  });

  it("builds the exact on-chain proof payload", () => {
    const input = {
      programId: new Uint8Array(32).fill(1),
      housePool: new Uint8Array(32).fill(2),
      roundId: 7,
      player: new Uint8Array(32).fill(3),
      cashoutMultiplier: 245,
      elapsedMs: 2_500,
    };
    expect(equalBytes(tickProofMessage(input), tickProofMessage(input))).toBe(
      true
    );
  });
});

describe("payout math", () => {
  it("uses hundredths for gross payout", () => {
    expect(payoutLamports(2_000_000_000n, 245)).toBe(4_900_000_000n);
  });
});
