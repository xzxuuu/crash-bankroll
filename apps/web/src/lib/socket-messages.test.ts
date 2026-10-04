import { describe, expect, it } from "vitest";
import {
  MAX_MAX_PAYOUT_RATIO_BPS,
  MIN_MAX_PAYOUT_RATIO_BPS
} from "@crash/shared";
import { isTickTransitionValid, parseServerMessage } from "@/lib/socket-messages";

const validRound = {
  roundId: 4,
  status: "active",
  commitment: "11".repeat(32),
  clientCommitment: "22".repeat(32),
  clientSeed: "22".repeat(32),
  houseEdgeBps: 200,
  totalWagered: "1000",
  totalPayout: "0",
  totalBets: 1
};

const validBet = {
  id: "bet-1",
  roundId: 4,
  player: "player",
  playerLabel: "Player",
  amount: "1000",
  claimed: false,
  createdAt: 10
};

const validBankroll = {
  totalSolStaked: "1000",
  lpSupply: "1000",
  exchangeRate: 1,
  activeProfitReserve: "0",
  queuedWithdrawals: "0",
  paused: false
};

describe("socket message validation", () => {
  it("parses valid shared messages including cashout acknowledgements", () => {
    expect(parseServerMessage({
      type: "hello",
      round: validRound,
      bankroll: validBankroll,
      recentBets: [validBet],
      serverTime: 10
    })).not.toBeNull();
    expect(parseServerMessage({ type: "bet", bet: validBet })).not.toBeNull();
    expect(parseServerMessage({
      type: "cashout_accepted",
      requestId: "request-1",
      bet: validBet
    })).not.toBeNull();
  });

  it("carries the payout ratio cap when the server provides it", () => {
    const withCap = parseServerMessage({ type: "bankroll", bankroll: { ...validBankroll, maxPayoutRatioBps: 100 } });
    expect(withCap?.type === "bankroll" ? withCap.bankroll.maxPayoutRatioBps : undefined).toBe(100);

    // The program stops at 5000 and this used to accept up to 10000, so a ratio it would refuse
    // was taken at face value and used to compute the gross payout cap. A bet the chain rejects
    // then reads as acceptable in the form, which is worse than showing no cap at all.
    for (const refused of [MAX_MAX_PAYOUT_RATIO_BPS + 1, 6_000, 10_000]) {
      const rejected = parseServerMessage({
        type: "bankroll",
        bankroll: { ...validBankroll, maxPayoutRatioBps: refused }
      });
      expect(
        rejected?.type === "bankroll" ? rejected.bankroll.maxPayoutRatioBps : "missing"
      ).toBeUndefined();
    }
    for (const accepted of [MIN_MAX_PAYOUT_RATIO_BPS, MAX_MAX_PAYOUT_RATIO_BPS]) {
      const kept = parseServerMessage({
        type: "bankroll",
        bankroll: { ...validBankroll, maxPayoutRatioBps: accepted }
      });
      expect(
        kept?.type === "bankroll" ? kept.bankroll.maxPayoutRatioBps : "missing"
      ).toBe(accepted);
    }
    const withoutCap = parseServerMessage({ type: "bankroll", bankroll: validBankroll });
    expect(withoutCap?.type === "bankroll" ? withoutCap.bankroll.maxPayoutRatioBps : "missing").toBeUndefined();
    const invalid = parseServerMessage({ type: "bankroll", bankroll: { ...validBankroll, maxPayoutRatioBps: 0 } });
    expect(invalid?.type === "bankroll" ? invalid.bankroll.maxPayoutRatioBps : "present").toBeUndefined();
  });

  it("carries the on-chain unbonding window and rejects nonsense values", () => {
    const withWindow = parseServerMessage({
      type: "bankroll",
      bankroll: { ...validBankroll, unbondingSeconds: 3_600 }
    });
    expect(
      withWindow?.type === "bankroll" ? withWindow.bankroll.unbondingSeconds : "missing"
    ).toBe(3_600);
    for (const value of [0, -1, 2_592_001, 1.5]) {
      const parsed = parseServerMessage({
        type: "bankroll",
        bankroll: { ...validBankroll, unbondingSeconds: value }
      });
      expect(parsed?.type === "bankroll" ? parsed.bankroll.unbondingSeconds : "present").toBeUndefined();
    }
  });

  it("rejects negative identifiers, counts, and timestamps", () => {
    expect(parseServerMessage({ type: "round", round: { ...validRound, roundId: -1 } })).toBeNull();
    expect(parseServerMessage({ type: "round", round: { ...validRound, totalBets: -1 } })).toBeNull();
    expect(parseServerMessage({ type: "round", round: { ...validRound, totalBets: 0, totalWagered: "1000" } })).toBeNull();
    expect(parseServerMessage({ type: "round", round: { ...validRound, startAt: -1 } })).toBeNull();
    expect(parseServerMessage({ type: "tick", tick: {
      roundId: 4,
      status: "active",
      elapsedMs: -1,
      multiplier: 100,
      serverTime: 10,
      bets: 1,
      totalWagered: "1000"
    } })).toBeNull();
  });

  it("rejects invalid monetary values, multipliers, house edge, and exchange rate", () => {
    expect(parseServerMessage({ type: "round", round: { ...validRound, totalPayout: "1001" } })).not.toBeNull();
    expect(parseServerMessage({ type: "round", round: { ...validRound, totalWagered: "-1" } })).toBeNull();
    expect(parseServerMessage({ type: "round", round: { ...validRound, totalWagered: "18446744073709551616" } })).toBeNull();
    expect(parseServerMessage({ type: "round", round: { ...validRound, houseEdgeBps: 0 } })).toBeNull();
    expect(parseServerMessage({ type: "round", round: { ...validRound, houseEdgeBps: 2001 } })).toBeNull();
    expect(parseServerMessage({ type: "bankroll", bankroll: { ...validBankroll, exchangeRate: 0 } })).toBeNull();
    expect(parseServerMessage({ type: "tick", tick: {
      roundId: 4,
      status: "active",
      elapsedMs: 1,
      multiplier: 99,
      serverTime: 10,
      bets: 1,
      totalWagered: "1000"
    } })).toBeNull();
  });

  it("rejects pre-crash outcome fields and invalid payout relationships", () => {
    expect(parseServerMessage({ type: "round", round: {
      ...validRound,
      crashMultiplier: 100,
      revealedSeed: "33".repeat(32),
      crashAt: 10
    } })).toBeNull();
    expect(parseServerMessage({ type: "bet", bet: {
      ...validBet,
      cashedOutMultiplier: 200,
      payout: "1999"
    } })).toBeNull();
    expect(parseServerMessage({ type: "bet", bet: {
      ...validBet,
      cashedOutMultiplier: 200,
      payout: "2000"
    } })).not.toBeNull();
  });

  it("rejects decreasing ticks and ticks for another round", () => {
    const tick = {
      roundId: 4,
      status: "active" as const,
      elapsedMs: 100,
      multiplier: 150,
      serverTime: 20,
      bets: 1,
      totalWagered: 1000n
    };
    expect(isTickTransitionValid(4, 100, tick)).toBe(true);
    expect(isTickTransitionValid(4, 100, { ...tick, elapsedMs: 99 })).toBe(false);
    expect(isTickTransitionValid(4, 100, { ...tick, roundId: 5 })).toBe(false);
  });
});
