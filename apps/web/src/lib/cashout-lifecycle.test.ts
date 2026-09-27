import { describe, expect, it } from "vitest";
import { isAuthoritativeCashoutBet, isMatchingCashoutAck, type PendingCashout } from "@/lib/cashout-lifecycle";

const pending: PendingCashout = { requestId: "request-1", roundId: 4, player: "player" };
const bet = { id: "bet-1", roundId: 4, player: "player", playerLabel: "Player", amount: 1000n, claimed: false, createdAt: 1 };

describe("cashout lifecycle matching", () => {
  it("only accepts a matching acknowledgement", () => {
    expect(isMatchingCashoutAck(pending, { type: "cashout_accepted", requestId: "request-1", bet })).toBe(true);
    expect(isMatchingCashoutAck(pending, { type: "cashout_accepted", requestId: "old-request", bet })).toBe(false);
  });

  it("requires an authoritative bet event for settlement", () => {
    expect(isAuthoritativeCashoutBet(pending, bet)).toBe(false);
    expect(isAuthoritativeCashoutBet(pending, { ...bet, cashedOutMultiplier: 200 })).toBe(true);
     expect(isAuthoritativeCashoutBet({ ...pending, betId: "bet-1" }, bet)).toBe(false);
     expect(isAuthoritativeCashoutBet({ ...pending, betId: "bet-1" }, { ...bet, claimed: true })).toBe(true);
     expect(isAuthoritativeCashoutBet({ ...pending, betId: "bet-1" }, { ...bet, id: "other", claimed: true })).toBe(false);
  });
});
