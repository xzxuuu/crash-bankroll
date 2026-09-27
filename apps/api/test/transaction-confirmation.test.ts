import { describe, expect, it } from "vitest";

import { awaitSignatureConfirmation, hasReachedCommitment } from "../src/transaction-confirmation.js";

const run = async (input: {
  readonly statuses: (readonly ({ readonly err: unknown; readonly confirmationStatus: string | null } | null)[]);
  readonly target?: "processed" | "confirmed" | "finalized";
  readonly deadlineMs?: number;
}) => {
  let index = 0;
  let now = 0;
  const sleeps: number[] = [];
  const result = await awaitSignatureConfirmation({
    signature: "sig",
    target: input.target ?? "confirmed",
    deadlineMs: input.deadlineMs ?? 1_000,
    pollIntervalMs: 100,
    now: () => now,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      now += milliseconds;
    },
    fetchStatus: async () => {
      const status = input.statuses[Math.min(index, input.statuses.length - 1)];
      index += 1;
      return status ?? null;
    }
  });
  return { result, sleeps };
};

describe("commitment ranking", () => {
  it("accepts a status at or beyond the requested commitment", () => {
    expect(hasReachedCommitment("finalized", "confirmed")).toBe(true);
    expect(hasReachedCommitment("confirmed", "confirmed")).toBe(true);
    expect(hasReachedCommitment("processed", "confirmed")).toBe(false);
    expect(hasReachedCommitment(null, "processed")).toBe(false);
  });
});

describe("signature confirmation", () => {
  it("waits until the requested commitment is reached", async () => {
    const { result } = await run({
      statuses: [
        { err: null, confirmationStatus: "processed" },
        { err: null, confirmationStatus: "processed" },
        { err: null, confirmationStatus: "confirmed" }
      ]
    });
    expect(result.outcome).toBe("confirmed");
  });

  it("reports a definitive failure as soon as the chain shows an error", async () => {
    const { result } = await run({
      statuses: [{ err: { code: 6000 }, confirmationStatus: "processed" }]
    });
    expect(result.outcome).toBe("failed");
    expect(result.status?.err).toEqual({ code: 6000 });
  });

  it("reports an unknown outcome when the deadline passes with no landing", async () => {
    const { result, sleeps } = await run({
      statuses: [{ err: null, confirmationStatus: "processed" }],
      deadlineMs: 250
    });
    expect(result.outcome).toBe("unknown");
    expect(sleeps.length).toBeGreaterThan(0);
  });

  it("keeps polling while the transaction is not yet visible", async () => {
    const { result } = await run({
      statuses: [null, null, { err: null, confirmationStatus: "confirmed" }]
    });
    expect(result.outcome).toBe("confirmed");
  });

  it("requires finalized when finalized is requested", async () => {
    const { result } = await run({
      statuses: [{ err: null, confirmationStatus: "confirmed" }],
      target: "finalized",
      deadlineMs: 200
    });
    expect(result.outcome).toBe("unknown");
  });
});
