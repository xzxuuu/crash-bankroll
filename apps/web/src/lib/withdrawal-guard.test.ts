import { describe, expect, it } from "vitest";

import type { BankrollState } from "@crash/shared";

import { depositRefusal, withdrawalRefusal } from "./withdrawal-guard";

const bankroll = (overrides: Partial<BankrollState> = {}): BankrollState => ({
  totalSolStaked: 1_000_000_000n,
  lpSupply: 1_000_000_000n,
  exchangeRate: 1,
  activeProfitReserve: 0n,
  queuedWithdrawals: 0n,
  paused: false,
  unbondingSeconds: 86_400,
  ...overrides
});

const check = (
  input: Partial<Parameters<typeof withdrawalRefusal>[1]> = {},
  pool: BankrollState | null = bankroll()
) =>
  withdrawalRefusal(pool, {
    lpAmount: 1_000_000n,
    lpBalance: 5_000_000n,
    lpSupply: pool?.lpSupply ?? 1_000_000_000n,
    unbondingSeconds: 86_400,
    withdrawalQueued: false,
    ...input
  });

describe("withdrawalRefusal", () => {
  it("accepts an ordinary withdrawal", () => {
    expect(check()).toBeUndefined();
  });

  it("refuses while the pool is paused", () => {
    // A pause stops new risk in both directions. The bet form was taught this and the
    // withdrawal form was not, which is how a player ends up signing into a refusal.
    const reason = check({}, bankroll({ paused: true }));
    expect(reason).toMatch(/paused/i);
    // and says the queued withdrawal still pays, because it does
    expect(reason).toMatch(/still unbond and pay/i);
  });

  // The paid amount is floor(lp * bankroll / supply). A small share of a large pool floors to
  // nothing, the tokens are real, and the program refuses it as an invalid amount.
  it("refuses an amount that is worth no SOL at the current ratio", () => {
    const pool = bankroll({ totalSolStaked: 1_000_000n, lpSupply: 1_000_000_000_000n });
    const reason = check({ lpAmount: 1n, lpBalance: 10n, lpSupply: pool.lpSupply }, pool);
    expect(reason).toMatch(/too small/i);
  });

  it("accepts the same amount once the pool is big enough for it to be worth a lamport", () => {
    const pool = bankroll({ totalSolStaked: 1_000_000_000_000n, lpSupply: 1_000_000_000_000n });
    expect(check({ lpAmount: 1n, lpBalance: 10n, lpSupply: pool.lpSupply }, pool)).toBeUndefined();
  });

  it("refuses when a withdrawal is already queued", () => {
    expect(check({ withdrawalQueued: true })).toMatch(/already queued/i);
  });

  it("refuses when the pool has no unbonding period", () => {
    const reason = check({ unbondingSeconds: 0 }, bankroll({ unbondingSeconds: 0 }));
    expect(reason).toMatch(/unbonding/i);
  });

  it("refuses more than the wallet holds", () => {
    expect(check({ lpAmount: 10n, lpBalance: 1n })).toMatch(/exceeds/i);
  });

  it("refuses zero", () => {
    expect(check({ lpAmount: 0n })).toMatch(/greater than zero/i);
  });

  it("says nothing before the bankroll has been read", () => {
    expect(check({}, null)).toBeUndefined();
  });
});
describe("depositRefusal", () => {
  const check = (
    input: Partial<{ amountLamports: bigint }> = {},
    pool: BankrollState | null = bankroll()
  ) => depositRefusal(pool, { amountLamports: input.amountLamports ?? 1_000_000n });

  it("accepts an ordinary deposit", () => {
    expect(check()).toBeUndefined();
  });

  it("refuses while the pool is paused", () => {
    // the third place this same rule was missing, after the bet form and the withdrawal form
    const reason = check({}, bankroll({ paused: true }));
    expect(reason).toMatch(/paused/i);
    expect(reason).toMatch(/withdrawals still unbond/i);
  });

  it("refuses a deposit that would mint no LP", () => {
    // The LP minted is floor(deposit * supply / bankroll), so a deposit far smaller than the
    // bankroll's share of the supply floors to nothing: real SOL arrives, the balance check
    // passes, and the program refuses it as an invalid amount.
    const pool = bankroll({ totalSolStaked: 1_000_000_000_000n, lpSupply: 1n });
    expect(check({ amountLamports: 1n }, pool)).toMatch(/too small/i);
  });

  it("accepts the same amount once the supply can back it", () => {
    const pool = bankroll({ totalSolStaked: 1n, lpSupply: 1_000_000_000_000n });
    expect(check({ amountLamports: 1n }, pool)).toBeUndefined();
  });

  it("refuses zero", () => {
    expect(check({ amountLamports: 0n })).toMatch(/greater than zero/i);
  });

  it("says nothing before the bankroll has been read", () => {
    expect(check({}, null)).toBeUndefined();
  });
});
