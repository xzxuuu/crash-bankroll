import { describe, expect, it } from "vitest";

import type { BankrollState } from "@crash/shared";

import { POOL_PAUSED_MESSAGE, poolAcceptsBets } from "./bet-guard";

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
