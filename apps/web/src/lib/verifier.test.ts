import { describe, expect, it } from "vitest";
import { seedCommitment } from "@crash/shared";
import { verifyCrash } from "@/lib/verifier";

const serverSeedHex = "11".repeat(32);
const clientSeedHex = "22".repeat(32);

describe("verifyCrash", () => {
  it("derives the shared result and checks an entered commitment", async () => {
    const expectedCommitment = await seedCommitment(Uint8Array.from({ length: 32 }, () => 0x11));
    const expectedClientCommitment = await seedCommitment(Uint8Array.from({ length: 32 }, () => 0x22));
    const result = await verifyCrash({
      serverSeedHex,
      clientSeedHex,
      roundId: "42",
      houseEdgeBps: 200,
      expectedCommitmentHex: Buffer.from(expectedCommitment).toString("hex"),
      expectedClientCommitmentHex: Buffer.from(expectedClientCommitment).toString("hex")
    });
    expect(result.commitmentMatches).toBe(true);
    expect(result.clientCommitmentMatches).toBe(true);
    expect(result.digestHex).toHaveLength(64);
    expect(result.randomFractionHex).toHaveLength(16);
    expect(result.crashMultiplier).toBeGreaterThanOrEqual(100);
  });

  it("rejects seed values that are not exactly 32 bytes", async () => {
    await expect(verifyCrash({
      serverSeedHex: "11",
      clientSeedHex,
      roundId: "1",
      houseEdgeBps: 200
    })).rejects.toThrow("32 bytes");
  });

  it("reports a commitment mismatch", async () => {
    const result = await verifyCrash({
      serverSeedHex,
      clientSeedHex,
      roundId: "42",
      houseEdgeBps: 200,
      expectedCommitmentHex: "00".repeat(32)
    });
    expect(result.commitmentMatches).toBe(false);
  });
});
