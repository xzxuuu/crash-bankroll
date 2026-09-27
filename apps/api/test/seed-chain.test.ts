import { describe, expect, it } from "vitest";

import { createSmallSeedChain } from "../src/seed-chain.js";

describe("seed chain", () => {
  it("retains the reverse SHA-256 links and reports exhaustion", async () => {
    const terminal = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const chain = await createSmallSeedChain(4, terminal);
    for (let index = 0; index < chain.depth; index += 1) {
      expect(chain.verifyLink(index)).toBe(true);
    }
    expect(chain.get(3)).toEqual(terminal);
    expect(chain.get(3)).toEqual(chain.terminalSeed);
    expect(() => chain.get(4)).toThrow("Seed chain exhausted");
  });
});
