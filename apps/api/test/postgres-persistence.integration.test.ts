import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { tryAcquireEngineLease } from "../src/engine-lease.js";
import { PostgresPersistence } from "../src/postgres-persistence.js";
import type { BetRecord, RoundRecord, SettlementRecord } from "../src/types.js";

// A real postgres, or nothing. Everything below is behaviour that only a database can
// show: whether the migration actually runs, whether a constraint really refuses a bad
// write, whether a transaction really rolls back, and whether two connections racing the
// same bet produce one bet. Faking a client proves the strings we send look right, which
// is not the same as the statements being accepted.
const connectionString = process.env.TEST_DATABASE_URL;
const describePostgres = process.env.POSTGRES_E2E === "1" ? describe : describe.skip;

const HOUSE_EDGE_BPS = 200;
const CREATED_AT = Date.parse("2026-03-01T00:00:00.000Z");

const round = (overrides: Partial<RoundRecord> = {}): RoundRecord => ({
  roundId: 1,
  status: "active",
  commitment: "commitment-1",
  clientCommitment: "client-commitment-1",
  clientSeed: "client-seed-1",
  houseEdgeBps: HOUSE_EDGE_BPS,
  startAt: CREATED_AT,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  totalWagered: 0n,
  totalPayout: 0n,
  totalBets: 0,
  ...overrides
});

const betInput = (overrides: Partial<Parameters<typeof structuredClone>[0]> = {}) => ({
  eventId: "event-bet-1",
  signature: "signature-1",
  betId: "bet-1",
  roundId: 1,
  player: "player-1",
  amount: 20_000_000n,
  autoCashout: 300,
  reservedProfit: 20_000_000n,
  createdAt: CREATED_AT,
  ...overrides
});

const settledBet = (bet: BetRecord, overrides: Partial<SettlementRecord> = {}) => {
  const settlement: SettlementRecord = {
    id: "settlement-1",
    betId: bet.id,
    roundId: bet.roundId,
    player: bet.player,
    multiplier: 300,
    amount: bet.amount,
    payout: (bet.amount * 300n) / 100n,
    transactionId: "chain-tx-1",
    createdAt: CREATED_AT,
    ...overrides
  };
  return {
    settlement,
    bet: { ...bet, cashedOutMultiplier: 300, payout: settlement.payout, claimed: true },
    round: round({ status: "crashed" })
  };
};

describePostgres("postgres persistence against a real database", () => {
  const admin = postgres(connectionString ?? "postgres://unused", { max: 4, prepare: false });
  let persistence: PostgresPersistence;

  const clean = async (): Promise<void> => {
    await admin.unsafe(
      "truncate rounds, bets, settlements, bankroll_snapshots, processed_chain_events restart identity cascade"
    );
  };

  beforeAll(async () => {
    await admin.unsafe("drop table if exists settlements, bets, rounds cascade");
    await admin.unsafe("drop table if exists bankroll_snapshots, processed_chain_events cascade");
    await admin.unsafe("drop table if exists schema_migrations cascade");
    persistence = new PostgresPersistence({ connectionString: connectionString ?? "" });
    await persistence.initialize();
  });

  afterAll(async () => {
    await persistence?.close();
    await admin.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await clean();
  });

  it("runs the migration and stays runnable when it runs again", async () => {
    // A migration that only works on an empty database is a migration that cannot recover a
    // half applied deploy, so running it twice has to be a no-op rather than an error.
    await expect(persistence.initialize()).resolves.toBeUndefined();

    const tables = await admin<{ table_name: string }[]>`
      select table_name
      from information_schema.tables
      where table_schema = 'public'
      order by table_name
    `;
    expect(tables.map((row) => row.table_name)).toEqual([
      "bankroll_snapshots",
      "bets",
      "processed_chain_events",
      "rounds",
      "schema_migrations",
      "settlements"
    ]);
    const migrations = await admin<{ version: number }[]>`select version from schema_migrations`;
    expect(migrations).toEqual([{ version: 1 }]);
  });

  it("round trips lamport totals that no JavaScript number could hold", async () => {
    // Sol supply in lamports runs past 2^53, so every money column is a bigint. If any of
    // them came back as a number the balance would be wrong by thousands of lamports and
    // nothing would say so.
    const huge = 1_000_000_000_000_000_001n;
    await persistence.createRound(
      round({ totalWagered: huge, totalPayout: huge / 3n, totalBets: 7 }),
      "event-round-1"
    );

    const stored = await persistence.getRound(1);
    expect(stored?.totalWagered).toBe(huge);
    expect(stored?.totalPayout).toBe(huge / 3n);
    expect(stored?.totalBets).toBe(7);
    expect((await persistence.getCurrentRound())?.roundId).toBe(1);
    expect(await persistence.getLatestRoundId()).toBe(1);
  });

  it("treats a replayed round lifecycle event as the same round", async () => {
    await persistence.createRound(round(), "event-round-1");
    await persistence.createRound(round({ totalWagered: 500n }), "event-round-1");

    expect(await persistence.getLatestRoundId()).toBe(1);
    // the replay must not overwrite the round it already wrote
    expect((await persistence.getRound(1))?.totalWagered).toBe(0n);
  });

  it("keeps the bet and its idempotency marker in the same transaction", async () => {
    // The marker is what stops a replayed chain event being ingested twice. If it were
    // written outside the transaction that inserts the bet, a failure between the two
    // would leave the marker claiming an event that was never stored, and that player's
    // bet would be lost with nothing left to retry.
    await persistence.createRound(round({ status: "waiting" }), "event-round-1");

    await expect(persistence.ingestBetPlaced(betInput())).rejects.toThrow(
      /not accepting bet events/
    );
    expect(await persistence.hasProcessedEvent("event-bet-1")).toBe(false);

    // the round accepts bets now, and the same event is accepted exactly once
    await persistence.updateRound(round({ status: "active" }));
    const first = await persistence.ingestBetPlaced(betInput());
    expect(first.created).toBe(true);
    const replay = await persistence.ingestBetPlaced(betInput());
    expect(replay.created).toBe(false);
    expect(replay.bet.id).toBe("bet-1");

    const stored = await persistence.getRound(1);
    expect(stored?.totalWagered).toBe(20_000_000n);
    expect(stored?.totalBets).toBe(1);
  });

  it("counts one bet when two connections ingest the same event at once", async () => {
    await persistence.createRound(round(), "event-round-1");
    const input = betInput();

    const results = await Promise.all([
      persistence.ingestBetPlaced(input),
      persistence.ingestBetPlaced(input),
      persistence.ingestBetPlaced(input)
    ]);

    expect(results.filter((result) => result.created)).toHaveLength(1);
    const stored = await persistence.getRound(1);
    expect(stored?.totalWagered).toBe(20_000_000n);
    expect(stored?.totalBets).toBe(1);
    expect(await persistence.listBets(1, 10)).toHaveLength(1);
  });

  it("refuses a settlement whose money does not match the bet it settles", async () => {
    // The settlement table points at the bet by identity, amount included. Without that
    // constraint a settlement could name a real bet and pay a different amount, which is
    // the shape of a payout bug that only shows up once the house is losing money.
    await persistence.createRound(round(), "event-round-1");
    const ingested = await persistence.ingestBetPlaced(betInput());
    const mismatched = settledBet(ingested.bet, {
      id: "settlement-wrong-amount",
      amount: 999_000_000n
    });

    await expect(persistence.settleBet(mismatched)).rejects.toThrow();
    const untouched = await persistence.getBet(ingested.bet.id);
    expect(untouched?.claimed).toBe(false);
    expect(untouched?.payout).toBeUndefined();
    expect(untouched?.cashedOutMultiplier).toBeUndefined();
  });

  it("pages a round's bets instead of returning a window of them", async () => {
    // The post crash sweep reads a round's bets to find whoever is still owed, and it
    // pages until they are exhausted. A read that only returns the newest N leaves the
    // oldest bets unseen, and the oldest bets are the ones least likely to have been paid
    // already, so that is a payout silently dropped. The order has to be stable for a row
    // not to move between pages.
    await persistence.createRound(round(), "event-round-1");
    for (let index = 0; index < 600; index += 1) {
      await persistence.createBet({
        id: `bet-${index.toString().padStart(4, "0")}`,
        roundId: 1,
        player: `player-${index}`,
        playerLabel: `Player ${index}`,
        amount: 1_000n,
        claimed: false,
        // strictly increasing, so "oldest" is unambiguous
        createdAt: CREATED_AT + index,
        updatedAt: CREATED_AT + index
      });
    }

    const page = await persistence.listBets(1, 512, 0);
    expect(page).toHaveLength(512);
    // newest first, so the first page is the end of the round
    expect(page[0]?.id).toBe("bet-0599");
    expect(page[511]?.id).toBe("bet-0088");

    const paged: string[] = [];
    for (let offset = 0; ; offset += 512) {
      const part = await persistence.listBets(1, 512, offset);
      paged.push(...part.map((bet) => bet.id));
      if (part.length < 512) {
        break;
      }
    }
    expect(paged).toHaveLength(600);
    expect(new Set(paged).size).toBe(600);
    // the oldest bet is reachable, which is the whole point
    expect(paged).toContain("bet-0000");
  });

  it("finds one player's open bet without reading the rest of the round", async () => {
    // A cashout request asks for this player's bet in this round. Asking by scanning the
    // round misses anyone who bet early, because the bet list is newest first, and a unique
    // index on (round_id, player) is what answers it directly.
    await persistence.createRound(round(), "event-round-1");
    const early = await persistence.ingestBetPlaced(betInput({ betId: "early", player: "early" }));
    expect(early.created).toBe(true);
    for (let index = 0; index < 250; index += 1) {
      await persistence.ingestBetPlaced(
        betInput({ betId: `later-${index}`, player: `later-${index}`, eventId: `event-${index}` })
      );
    }

    const found = await persistence.getOpenBet(1, "early");
    expect(found?.id).toBe("early");
    // the scan it replaces genuinely cannot see this bet
    const page = await persistence.listBets(1, 200, 0);
    expect(page.some((bet) => bet.player === "early")).toBe(false);
    expect(await persistence.getOpenBet(1, "nobody")).toBeUndefined();
  });

  it("does not offer a settled bet as open", async () => {
    await persistence.createRound(round(), "event-round-1");
    const ingested = await persistence.ingestBetPlaced(betInput());
    expect((await persistence.getOpenBet(1, "player-1"))?.id).toBe("bet-1");
    await persistence.settleBet(settledBet(ingested.bet));
    // a second request for the same player must not find a bet that is already paid
    expect(await persistence.getOpenBet(1, "player-1")).toBeUndefined();
  });

  it("settles a bet once and does not pay it twice", async () => {
    await persistence.createRound(round(), "event-round-1");
    const ingested = await persistence.ingestBetPlaced(betInput());
    const input = settledBet(ingested.bet);

    expect((await persistence.settleBet(input)).applied).toBe(true);
    const replay = await persistence.settleBet(input);
    expect(replay.applied).toBe(false);

    const stored = await persistence.getBet(ingested.bet.id);
    expect(stored?.cashedOutMultiplier).toBe(300);
    expect(stored?.payout).toBe(60_000_000n);
    expect(stored?.claimed).toBe(true);
    // the round is paid once, so a replayed settlement cannot drain the house
    expect((await persistence.getRound(1))?.totalPayout).toBe(60_000_000n);
  });

  it("keeps a bankroll snapshot whole through a twelve decimal exchange rate", async () => {
    // The rate is NUMERIC(30,12) and a house balance is a bigint. A rate quietly rounded to
    // a float is how a share price drifts, so it is stored and read back exactly.
    await persistence.snapshotBankroll({
      id: "snapshot-1",
      totalSolStaked: 1_000_000_000_000_000_001n,
      lpSupply: 500_000_000n,
      exchangeRate: 1.234567890123,
      activeProfitReserve: 250_000n,
      queuedWithdrawals: 0n,
      paused: false,
      createdAt: CREATED_AT
    });

    const bankroll = await persistence.getBankroll();
    expect(bankroll.totalSolStaked).toBe(1_000_000_000_000_000_001n);
    expect(bankroll.lpSupply).toBe(500_000_000n);
    expect(bankroll.activeProfitReserve).toBe(250_000n);
    expect(bankroll.exchangeRate).toBe(1.234567890123);
  });

  it("reports totals and the round still running", async () => {
    await persistence.createRound(round({ roundId: 1 }), "event-round-1");
    await persistence.createRound(
      round({ roundId: 2, status: "active", totalWagered: 40n, totalBets: 2 }),
      "event-round-2"
    );

    const stats = await persistence.getStats();
    expect(stats.totalRounds).toBe(2);
    expect(stats.totalBets).toBe(2);
    expect(stats.totalWagered).toBe(40n);
    expect(stats.totalPayout).toBe(0n);
    expect(stats.houseProfit).toBe(40n);
    expect(stats.activeRoundId).toBe(2);
  });

  it("reports an empty database as empty rather than as broken", async () => {
    expect(await persistence.getLatestRoundId()).toBeUndefined();
    expect(await persistence.getRound(1)).toBeUndefined();
    expect(await persistence.getCurrentRound()).toBeUndefined();
    expect(await persistence.listBets(undefined, 10)).toEqual([]);
    expect(await persistence.hasProcessedEvent("event-bet-1")).toBe(false);
    const bankroll = await persistence.getBankroll();
    expect(bankroll.totalSolStaked).toBe(0n);
    expect(bankroll.exchangeRate).toBe(1);
  });
});

// The lease is the only thing standing between two engines and the same rounds, and it is
// held on a database session rather than in the process. Everything below is a property of
// postgres sessions, so none of it can be checked without a database.
describePostgres("the engine lease", () => {
  const url = process.env.TEST_DATABASE_URL ?? "";
  const key = 9_001;

  it("lets one instance in and turns the next away", async () => {
    const first = await tryAcquireEngineLease({ connectionString: url, leaseKey: key });
    expect(first).toBeDefined();
    expect(await first?.isHeld()).toBe(true);

    const second = await tryAcquireEngineLease({ connectionString: url, leaseKey: key });
    expect(second).toBeUndefined();

    await first?.release();
  });

  it("hands the lease on once it is released, and stops claiming it afterwards", async () => {
    const first = await tryAcquireEngineLease({ connectionString: url, leaseKey: key });
    expect(first).toBeDefined();
    await first?.release();
    // a released lease must not report itself as held, or a shutdown instance would keep
    // failing readiness on a lock it no longer owns
    expect(await first?.isHeld()).toBe(false);

    const next = await tryAcquireEngineLease({ connectionString: url, leaseKey: key });
    expect(next).toBeDefined();
    await next?.release();
  });

  it("can be released twice without a second unlock", async () => {
    const lease = await tryAcquireEngineLease({ connectionString: url, leaseKey: key });
    await lease?.release();
    await expect(lease?.release()).resolves.toBeUndefined();

    const next = await tryAcquireEngineLease({ connectionString: url, leaseKey: key });
    expect(next).toBeDefined();
    await next?.release();
  });

  it("keeps different keys out of each other's way", async () => {
    const one = await tryAcquireEngineLease({ connectionString: url, leaseKey: key });
    const other = await tryAcquireEngineLease({ connectionString: url, leaseKey: key + 1 });
    expect(one).toBeDefined();
    expect(other).toBeDefined();
    await one?.release();
    await other?.release();
  });
});
