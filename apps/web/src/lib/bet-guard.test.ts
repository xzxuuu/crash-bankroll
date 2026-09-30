import { describe, expect, it } from "vitest";

import type { BankrollState } from "@crash/shared";

import { MAX_NET_PROFIT_BPS, POOL_PAUSED_MESSAGE, houseCanCoverBet, poolAcceptsBets } from "./bet-guard";

const bankroll = (overrides: Partial<BankrollState> = {}): BankrollState => ({
  totalSolStaked: 1_000n,
  lpSupply: 1_000n,
  exchangeRate: 1,
  activeProfitReserve: 0n,
  queuedWithdrawals: 0n,
  paused: false,
  ...overrides
});

describe("poolAcceptsBets", () => {
  it("refuses a bet while the pool is paused", () => {
    expect(poolAcceptsBets(bankroll({ paused: true }))).toBe(false);
  });

  it("accepts a bet while the pool is running", () => {
    expect(poolAcceptsBets(bankroll({ paused: false }))).toBe(true);
  });

  // Until the socket says otherwise the form has nothing to refuse on, and refusing a bet
  // because a message has not arrived yet would be worse than the pause it is watching for.
  it("accepts a bet when the bankroll has not been read yet", () => {
    expect(poolAcceptsBets(null)).toBe(true);
  });

  it("says the round still settles, so a player holding a bet is not alarmed", () => {
    // A pause stops new risk rather than freezing players who are owed, so a message that
    // only said "paused" would read as everything having stopped.
    expect(POOL_PAUSED_MESSAGE).toMatch(/still settles/i);
    expect(POOL_PAUSED_MESSAGE).toMatch(/cashouts still pay/i);
  });
});

describe("houseCanCoverBet", () => {
  const cover = (overrides: {
    bankroll?: BankrollState | null;
    amount?: bigint;
    payout?: bigint;
  }) =>
    houseCanCoverBet({
      bankroll: overrides.bankroll === undefined ? bankroll() : overrides.bankroll,
      amountLamports: overrides.amount ?? 1_000n,
      projectedPayout: overrides.payout ?? 1_000n
    });

  it("refuses a gross payout above the pool's ratio", () => {
    const result = cover({
      bankroll: bankroll({ totalSolStaked: 10_000n, maxPayoutRatioBps: 100 }),
      amount: 1_000n,
      payout: 200n
    });
    expect(result.ok).toBe(false);
  });

  // The cap the program enforces on a single bet's net profit is separate from the pool's
  // gross payout ratio, and a pool whose ratio has been widened above it is the case where
  // checking only the gross one lets a bet through that the program then refuses.
  it("refuses a profit above the cap even when the gross payout ratio allows it", () => {
    const result = cover({
      bankroll: bankroll({ totalSolStaked: 1_000_000n, maxPayoutRatioBps: 10_000 }),
      amount: 100_000n,
      payout: 200_000n
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/profit/i);
    }
  });

  it("accepts a bet inside both caps", () => {
    const result = cover({
      bankroll: bankroll({ totalSolStaked: 1_000_000_000n, maxPayoutRatioBps: 1_000 }),
      amount: 1_000n,
      payout: 2_000n
    });
    expect(result.ok).toBe(true);
  });

  it("accepts a losing bet, since no profit is taken", () => {
    const result = cover({ amount: 1_000n, payout: 500n });
    expect(result.ok).toBe(true);
  });

  it("accepts anything before the bankroll has been read", () => {
    expect(cover({ bankroll: null }).ok).toBe(true);
  });

  it("uses the same cap the program's fixture pins", () => {
    expect(MAX_NET_PROFIT_BPS).toBe(100);
  });
});
