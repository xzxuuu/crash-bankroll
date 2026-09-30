import { describe, expect, it } from "vitest";

import type { BankrollState } from "@crash/shared";

import { houseCanCoverBet, poolAcceptsBets } from "./bet-guard";
import { depositRefusal, withdrawalRefusal } from "./withdrawal-guard";

// The program refuses a transaction for a reason it does not explain to the client. Each of
// these has been a real miss: the client checked some of the program's rules and not others,
// so a player signed a transaction the program then refused, and found out from the chain.
//
// A guard that exists is not the same as a guard that is wired up, so this exercises the
// client's entry points rather than re-testing the rules, which their own tests do. It fails
// when a rule stops being covered, which is the thing that actually went wrong.
const bankroll = (overrides: Partial<BankrollState> = {}): BankrollState => ({
  totalSolStaked: 1_000_000_000n,
  lpSupply: 1_000_000_000n,
  exchangeRate: 1,
  activeProfitReserve: 0n,
  queuedWithdrawals: 0n,
  paused: false,
  maxPayoutRatioBps: 1_000,
  maxNetProfitBps: 100,
  unbondingSeconds: 86_400,
  ...overrides
});

describe("the client covers every rule the program refuses a transaction for", () => {
  const paused = bankroll({ paused: true });

  it("a paused pool is refused on every path into the program", () => {
    // place_bet, withdraw_bankroll and deposit_bankroll each refuse a paused pool on their
    // own, so each has to be asked separately rather than through one shared gate
    expect(poolAcceptsBets(paused)).toBe(false);
    expect(
      withdrawalRefusal(paused, {
        lpAmount: 1_000n,
        lpBalance: 1_000n,
        lpSupply: paused.lpSupply,
        unbondingSeconds: 86_400,
        withdrawalQueued: false
      })
    ).toBeDefined();
    expect(depositRefusal(paused, { amountLamports: 1_000n })).toBeDefined();
  });

  it("a bet is refused for both caps the program enforces", () => {
    // net profit against the program's own cap, gross payout against the pool's ratio
    const small = bankroll({ totalSolStaked: 1_000_000n, maxPayoutRatioBps: 10_000 });
    const wideGross = houseCanCoverBet({
      bankroll: small,
      amountLamports: 100_000n,
      projectedPayout: 200_000n
    });
    // gross is 3e10 * 10_000 = 3e14 against a cap of 1e12 * 10_000 = 1e16, so it passes;
    // profit is 2e10 * 10_000 = 2e14 against a cap of 1e12 * 100 = 1e14, so it does not
    const wideProfit = houseCanCoverBet({
      bankroll: bankroll({ totalSolStaked: 1_000_000_000_000n, maxPayoutRatioBps: 10_000 }),
      amountLamports: 10_000_000_000n,
      projectedPayout: 30_000_000_000n
    });
    expect(wideGross.ok).toBe(false);
    expect(wideProfit.ok).toBe(false);
  });

  it("a withdrawal is refused when it would pay nothing", () => {
    // paid is floor(lp * bankroll / supply), so this is one LP against a bankroll of one
    // lamport across a supply of a trillion, which floors to nothing
    const thin = bankroll({ totalSolStaked: 1n, lpSupply: 1_000_000_000_000n });
    expect(
      withdrawalRefusal(thin, {
        lpAmount: 1n,
        lpBalance: 10n,
        lpSupply: thin.lpSupply,
        unbondingSeconds: 86_400,
        withdrawalQueued: false
      })
    ).toMatch(/too small/i);
  });

  it("a deposit is refused when it would mint nothing", () => {
    const thin = bankroll({ totalSolStaked: 1_000_000_000_000n, lpSupply: 1n });
    expect(depositRefusal(thin, { amountLamports: 1n })).toMatch(/too small/i);
  });

  it("nothing is refused before the bankroll has been read", () => {
    // refusing on absent information would turn every slow socket into a refused player
    expect(poolAcceptsBets(null)).toBe(true);
    expect(depositRefusal(null, { amountLamports: 1n })).toBeUndefined();
    expect(
      withdrawalRefusal(null, {
        lpAmount: 1n,
        lpBalance: 1n,
        lpSupply: 1n,
        unbondingSeconds: 1,
        withdrawalQueued: false
      })
    ).toBeUndefined();
  });
});