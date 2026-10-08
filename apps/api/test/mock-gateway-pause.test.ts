import { describe, expect, it } from "vitest";

import { MockGateway } from "../src/mock-gateway.js";

// The mock is what runs in development and in most of the suite, so a rule it fails to enforce is
// a rule that appears to hold everywhere and then fails on a cluster. This covers the two
// instructions that refuse to touch a paused pool, because the program guards both and guarding one
// of them is what hid the gap in the other.
const seedAndCommit = async (gateway: MockGateway): Promise<number> => {
  const clientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 2);
  const { seedCommitment } = await import("@crash/shared");
  const clientCommitment = await seedCommitment(clientSeed);
  const serverCommitment = await seedCommitment(Uint8Array.from({ length: 32 }, (_, index) => index + 1));
  await gateway.commitSeed({
    roundId: 1,
    commitment: serverCommitment,
    clientSeed,
    clientCommitment,
    crashMultiplier: 200,
    houseEdgeBps: 500
  });
  return 1;
};

describe("mock gateway and a paused pool", () => {
  it("refuses to commit a round while paused, as the program does", async () => {
    const gateway = new MockGateway({ paused: true });
    await expect(
      gateway.commitSeed({
        roundId: 1,
        commitment: new Uint8Array(32),
        clientSeed: Uint8Array.from({ length: 32 }, (_, index) => index + 2),
        clientCommitment: new Uint8Array(32),
        crashMultiplier: 200,
        houseEdgeBps: 500
      })
    ).rejects.toThrow(/paused/i);
  });

  it("refuses to start a round once the pool is paused after committing", async () => {
    // The gap this covers: the program requires the pool to be unpaused to start a round, and the
    // mock did not. A pause that lands between the commit and the start is exactly when the engine
    // is most likely to get this wrong, so the mock was hiding the fault rather than surfacing it.
    const gateway = new MockGateway();
    const roundId = await seedAndCommit(gateway);
    gateway.setPaused(true);
    await expect(
      gateway.startRound({
        roundId,
        clientSeed: Uint8Array.from({ length: 32 }, (_, index) => index + 2),
        startAt: 1_000,
        crashAt: 2_000
      })
    ).rejects.toThrow(/paused/i);
  });

  it("still starts a round while unpaused, so the guard is not over broad", async () => {
    // A mock that refused everything would pass the test above while hiding the opposite fault.
    const gateway = new MockGateway();
    const roundId = await seedAndCommit(gateway);
    await expect(
      gateway.startRound({
        roundId,
        clientSeed: Uint8Array.from({ length: 32 }, (_, index) => index + 2),
        startAt: 1_000,
        crashAt: 2_000
      })
    ).resolves.toBeDefined();
  });
});