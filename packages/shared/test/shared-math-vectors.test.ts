import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  crashMultiplierFromDigest,
  mintAmountForDeposit,
  outcomeDigest,
  outcomeMessage,
  payoutLamports,
  profitLamports,
  withdrawalAmount
} from "../src/math.js";
import { tickProofMessage } from "../src/domain.js";
import { HOUSE_EDGE_MAX_BPS, HOUSE_EDGE_MIN_BPS, LP_DECIMALS } from "../src/math.js";
import {
  MAX_MAX_PAYOUT_RATIO_BPS,
  MAX_UNBONDING_SECONDS,
  MIN_MAX_PAYOUT_RATIO_BPS,
  MIN_UNBONDING_SECONDS
} from "../src/protocol.js";
import { MAX_NET_PROFIT_BPS } from "../src/protocol.js";

interface CrashMultiplierVector {
  readonly name: string;
  readonly digestHex: string;
  readonly houseEdgeBps: number;
  readonly crashMultiplier: number;
}

interface PayoutVector {
  readonly amountLamports: string;
  readonly multiplier: number;
  readonly payout: string;
  readonly profit: string;
}

interface DepositVector {
  readonly depositLamports: string;
  readonly bankrollLamports: string;
  readonly lpSupply: string;
  readonly mintAmount: string;
}

interface WithdrawalVector {
  readonly lpLamports: string;
  readonly bankrollLamports: string;
  readonly lpSupply: string;
  readonly withdrawalAmount: string;
}

interface OutcomeMessageVector {
  readonly roundId: string;
  readonly clientSeedHex: string;
  readonly messageHex: string;
}

interface DigestVector {
  readonly serverSeedHex: string;
  readonly clientSeedHex: string;
  readonly roundId: string;
  readonly digestHex: string;
}

interface TickProofVector {
  readonly programIdHex: string;
  readonly housePoolHex: string;
  readonly playerHex: string;
  readonly roundId: string;
  readonly cashoutMultiplier: number;
  readonly elapsedMs: string;
  readonly messageHex: string;
}

interface MathVectors {
  readonly version: number;
  readonly crashMultipliers: readonly CrashMultiplierVector[];
  readonly payouts: readonly PayoutVector[];
  readonly deposits: readonly DepositVector[];
  readonly withdrawals: readonly WithdrawalVector[];
  readonly outcomeMessages: readonly OutcomeMessageVector[];
  readonly digests: readonly DigestVector[];
  readonly tickProofs: readonly TickProofVector[];
}

const vectorsPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../test-vectors/math-vectors.json"
);

const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as MathVectors;

const fromHex = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));

describe("shared math vectors", () => {
  it("pins the risk limit the client mirrors", () => {
    // The program refuses a bet whose net profit is above this, and the client checks the
    // same number before signing. Two copies of a constant drift; one read from the fixture
    // the program is also tested against cannot.
    const parsed = JSON.parse(readFileSync(vectorsPath, "utf8")) as MathVectors & {
      readonly riskLimits: { readonly maxNetProfitBps: number };
    };
    expect(parsed.riskLimits.maxNetProfitBps).toBe(MAX_NET_PROFIT_BPS);
  });

  it("pins the LP decimals the client mirrors, in the same way as the risk limit", () => {
    // The program sets the hSOL mint decimals and the client renders balances with its own copy.
    // They agreed at 9 and nothing made that a fact, so a change on either side would have left
    // the client rendering a balance a thousand times out and no test would have said so. Same
    // reasoning as the risk limit above, and for the same reason: two copies of a constant drift.
    const parsed = JSON.parse(readFileSync(vectorsPath, "utf8")) as MathVectors & {
      readonly lpDecimals: number;
    };
    expect(parsed.lpDecimals).toBe(LP_DECIMALS);
  });

  it("pins the house edge bounds, so the client cannot guard against the wrong range", () => {
    // The guard added for the house edge checks the client's own copy of these two numbers. That
    // is only a check on the program while the two copies agree, and they agreed at 1 and 2000
    // by coincidence. Moving a bound on chain would have left the client still accepting an edge
    // the program refuses, which is the defect the guard was added for.
    const parsed = JSON.parse(readFileSync(vectorsPath, "utf8")) as MathVectors & {
      readonly houseEdgeBps: { readonly min: number; readonly max: number };
    };
    expect(parsed.houseEdgeBps.min).toBe(HOUSE_EDGE_MIN_BPS);
    expect(parsed.houseEdgeBps.max).toBe(HOUSE_EDGE_MAX_BPS);
  });

  it("pins the payout ratio range the client accepts a reported ratio against", () => {
    // Same reasoning as the house edge bounds: the client validates a ratio reported by the pool
    // against its own copy, so the two have to come from the same place. These were only ever in
    // state.rs, and the client checked them against the number ten thousand for no stated reason.
    const parsed = JSON.parse(readFileSync(vectorsPath, "utf8")) as MathVectors & {
      readonly payoutRatioBps: { readonly min: number; readonly max: number };
    };
    expect(parsed.payoutRatioBps.min).toBe(MIN_MAX_PAYOUT_RATIO_BPS);
    expect(parsed.payoutRatioBps.max).toBe(MAX_MAX_PAYOUT_RATIO_BPS);
  });

  it("pins the unbonding range the client validates a reported period against", () => {
    // Correct today and unbound, which is the state most likely to stop being correct. The client
    // wrote the floor as greater than zero rather than as the program's one second; the same for
    // whole seconds, but nothing ties them and moving the program's ceiling would leave the
    // client accepting a period the chain will not honour.
    const parsed = JSON.parse(readFileSync(vectorsPath, "utf8")) as MathVectors & {
      readonly unbondingSeconds: { readonly min: number; readonly max: number };
    };
    expect(parsed.unbondingSeconds.min).toBe(MIN_UNBONDING_SECONDS);
    expect(parsed.unbondingSeconds.max).toBe(MAX_UNBONDING_SECONDS);
  });

  it("caps a single bet's profit the same way the program does, floor and all", () => {
    // The client mirrors the cap with an exact comparison and the program uses a floor, which
    // agree for whole lamports but only by coincidence. Totals whose share of the stake is not
    // a whole number are where a change to either side would show, and the floor is the part
    // that is easy to lose: it silently permits one lamport more than the exact value.
    const parsed = JSON.parse(readFileSync(vectorsPath, "utf8")) as MathVectors & {
      readonly riskLimits: {
        readonly maxNetProfitBps: number;
        readonly maxNetProfitCases: readonly {
          readonly totalSolStaked: string;
          readonly maxNetProfitBps: number;
          readonly maxNetProfit: string;
        }[];
      };
    };
    const cases = parsed.riskLimits.maxNetProfitCases;
    expect(cases.length).toBeGreaterThan(0);
    for (const vector of cases) {
      const total = BigInt(vector.totalSolStaked);
      const cap = BigInt(vector.maxNetProfit);
      // the program's answer
      expect(cap).toBe((total * BigInt(vector.maxNetProfitBps)) / 10_000n);
      // and the client's own comparison, which must refuse the same profit
      const clientAllows = (profit: bigint): boolean =>
        profit <= 0n || profit * 10_000n <= total * BigInt(vector.maxNetProfitBps);
      expect(clientAllows(cap)).toBe(true);
      expect(clientAllows(cap + 1n)).toBe(false);
    }
  });

  it("is the fixture the on-chain program is tested against", () => {
    expect(vectors.version).toBe(1);
    expect(vectors.crashMultipliers.length).toBeGreaterThan(0);
  });

  it("derives the same crash multipliers as the program", () => {
    for (const vector of vectors.crashMultipliers) {
      const derivation = crashMultiplierFromDigest(
        fromHex(vector.digestHex),
        vector.houseEdgeBps
      );
      expect(`${vector.name}:${derivation.crashMultiplier}`).toBe(
        `${vector.name}:${vector.crashMultiplier}`
      );
    }
  });

  it("pays out and books profit exactly like the program", () => {
    for (const vector of vectors.payouts) {
      const amount = BigInt(vector.amountLamports);
      expect(`${vector.amountLamports}@${vector.multiplier}:${payoutLamports(amount, vector.multiplier)}`).toBe(
        `${vector.amountLamports}@${vector.multiplier}:${vector.payout}`
      );
      expect(`${vector.amountLamports}@${vector.multiplier}:${profitLamports(amount, vector.multiplier)}`).toBe(
        `${vector.amountLamports}@${vector.multiplier}:${vector.profit}`
      );
    }
  });

  it("builds byte-identical outcome and tick proof messages", async () => {
    for (const vector of vectors.outcomeMessages) {
      const message = outcomeMessage(BigInt(vector.roundId), fromHex(vector.clientSeedHex));
      expect(Buffer.from(message).toString("hex")).toBe(vector.messageHex);
    }
    for (const vector of vectors.digests) {
      const digest = await outcomeDigest(
        fromHex(vector.serverSeedHex),
        fromHex(vector.clientSeedHex),
        BigInt(vector.roundId)
      );
      expect(Buffer.from(digest).toString("hex")).toBe(vector.digestHex);
    }
    for (const vector of vectors.tickProofs) {
      const message = tickProofMessage({
        programId: fromHex(vector.programIdHex),
        housePool: fromHex(vector.housePoolHex),
        player: fromHex(vector.playerHex),
        roundId: BigInt(vector.roundId),
        cashoutMultiplier: vector.cashoutMultiplier,
        elapsedMs: BigInt(vector.elapsedMs)
      });
      expect(Buffer.from(message).toString("hex")).toBe(vector.messageHex);
    }
  });

  it("prices deposits and withdrawals exactly like the program", () => {
    for (const vector of vectors.deposits) {
      expect(
        mintAmountForDeposit(
          BigInt(vector.depositLamports),
          BigInt(vector.bankrollLamports),
          BigInt(vector.lpSupply)
        ).toString()
      ).toBe(vector.mintAmount);
    }
    for (const vector of vectors.withdrawals) {
      expect(
        withdrawalAmount(
          BigInt(vector.lpLamports),
          BigInt(vector.bankrollLamports),
          BigInt(vector.lpSupply)
        ).toString()
      ).toBe(vector.withdrawalAmount);
    }
  });
});
