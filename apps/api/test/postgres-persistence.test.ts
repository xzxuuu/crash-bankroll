import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BetPlacedPersistenceInput } from "../src/types.js";

// A stand in for the postgres client. It only knows how to answer a query it has been
// given rows for, and anything else is an error rather than an empty result, so a test
// cannot pass by quietly hitting a path nobody thought to fake.
interface QueryLog {
  readonly sql: string;
  readonly values: readonly unknown[];
}

const queries: QueryLog[] = [];
let answers: ((sql: string) => readonly Record<string, unknown>[]) | undefined;
// the idempotency path runs several statements in a fixed order, so answers can be
// scripted per statement rather than per pattern
let script: (readonly Record<string, unknown>[])[] = [];
let step = 0;

const scripted = (): void => {
  answers = () => {
    const rows = script[step] ?? [];
    step += 1;
    return rows;
  };
  step = 0;
};

const fakeSql = (strings: TemplateStringsArray, ...values: unknown[]): Promise<
  readonly Record<string, unknown>[]
> => {
  const sql = strings.join("?").replace(/\s+/g, " ").trim();
  queries.push({ sql, values });
  if (answers === undefined) {
    throw new Error(`no answer configured for: ${sql}`);
  }
  return Promise.resolve(answers(sql));
};

const fakeClient = Object.assign(fakeSql, {
  unsafe: (): Promise<unknown> => Promise.resolve(),
  end: (): Promise<void> => Promise.resolve(),
  // the transaction tag is the same stand in, so a query inside a transaction is recorded
  // and answered exactly as one outside it
  begin: <T>(work: (transaction: typeof fakeSql) => Promise<T>): Promise<T> => work(fakeSql)
});

vi.mock("postgres", () => ({
  default: () => fakeClient
}));

const { PostgresPersistence } = await import("../src/postgres-persistence.js");

// Postgres hands back bigint columns as strings, which is the whole reason these mappers
// exist. Reading the wrong column is silent, so the mapping is pinned column by column.
const betRow = {
  id: "bet-1",
  round_id: "7",
  player: "player-1",
  player_label: "Player One",
  amount: "20000000",
  auto_cashout: "300",
  reserved_profit: "40000000",
  cashed_out_multiplier: "250",
  payout: "50000000",
  claimed: true,
  created_at: new Date("2026-01-02T03:04:05.000Z"),
  updated_at: new Date("2026-01-02T03:05:06.000Z")
};

const persistence = () =>
  new PostgresPersistence({ connectionString: "postgres://unused", runMigrations: false });

describe("reading rows back out of postgres", () => {
  beforeEach(() => {
    queries.length = 0;
    answers = undefined;
    script = [];
    step = 0;
  });

  it("maps a settled bet from the columns it was stored in", async () => {
    answers = () => [betRow];
    const bet = await persistence().getBet("bet-1");
    expect(bet).toEqual({
      id: "bet-1",
      roundId: 7,
      player: "player-1",
      playerLabel: "Player One",
      amount: 20000000n,
      autoCashout: 300,
      reservedProfit: 40000000n,
      cashedOutMultiplier: 250,
      payout: 50000000n,
      claimed: true,
      createdAt: Date.parse("2026-01-02T03:04:05.000Z"),
      updatedAt: Date.parse("2026-01-02T03:05:06.000Z")
    });
    // the payout has to come from the payout column and the multiplier from its own, or a
    // swapped pair would still look like a plausible bet
    expect(bet?.payout).toBe(50000000n);
    expect(bet?.cashedOutMultiplier).toBe(250);
    expect(queries[0]?.values).toEqual(["bet-1"]);
  });

  it("leaves a bet that was never cashed out without the fields, rather than as undefined", async () => {
    answers = () => [
      {
        ...betRow,
        cashed_out_multiplier: null,
        payout: null,
        reserved_profit: null,
        claimed: false
      }
    ];
    const bet = await persistence().getBet("bet-1");
    // absent rather than undefined, because these records are spread over stored rounds
    // and a present undefined reads as a value that was set to nothing
    expect("payout" in (bet ?? {})).toBe(false);
    expect("cashedOutMultiplier" in (bet ?? {})).toBe(false);
    expect("reservedProfit" in (bet ?? {})).toBe(false);
    expect(bet?.claimed).toBe(false);
    expect(bet?.amount).toBe(20000000n);
  });

  it("returns nothing rather than an empty bet when the row is missing", async () => {
    answers = () => [];
    expect(await persistence().getBet("missing")).toBeUndefined();
  });

  it("keeps a lamport amount too large for a number exact", async () => {
    // Sol lamports run well past the safe integer range, which is the reason these are
    // bigint at all. Rounding one would quietly misreport a balance, so it has to survive
    // the round trip byte for byte.
    const lamports = "18446744073709551615";
    answers = () => [{ ...betRow, amount: lamports }];
    expect((await persistence().getBet("bet-1"))?.amount).toBe(18446744073709551615n);
  });

  it("refuses a round id or a multiplier it could not hold exactly", async () => {
    // These are plain numbers, so unlike a lamport amount there is no exact way to keep
    // one past the safe range, and carrying on would mean a round that is not the round
    answers = () => [{ ...betRow, round_id: "9007199254740993" }];
    await expect(persistence().getBet("bet-1")).rejects.toThrow(/safe integer/i);
    answers = () => [{ ...betRow, auto_cashout: "9007199254740993" }];
    await expect(persistence().getBet("bet-1")).rejects.toThrow(/safe integer/i);
  });

  it("maps a round with its totals and its optional fields", async () => {
    answers = () => [
      {
        round_id: "3",
        status: "settled",
        commitment: "aa",
        client_commitment: "bb",
        client_seed: "cc",
        revealed_seed: "dd",
        house_edge_bps: 500,
        crash_multiplier: "1840",
        start_at: new Date("2026-01-02T03:00:00.000Z"),
        crash_at: new Date("2026-01-02T03:01:00.000Z"),
        created_at: new Date("2026-01-02T02:59:00.000Z"),
        updated_at: new Date("2026-01-02T03:06:00.000Z"),
        total_wagered: "20000000",
        total_payout: "50000000",
        total_bets: 4
      }
    ];
    expect(await persistence().getRound(3)).toEqual({
      roundId: 3,
      status: "settled",
      commitment: "aa",
      clientCommitment: "bb",
      clientSeed: "cc",
      revealedSeed: "dd",
      houseEdgeBps: 500,
      crashMultiplier: 1840,
      startAt: Date.parse("2026-01-02T03:00:00.000Z"),
      crashAt: Date.parse("2026-01-02T03:01:00.000Z"),
      createdAt: Date.parse("2026-01-02T02:59:00.000Z"),
      updatedAt: Date.parse("2026-01-02T03:06:00.000Z"),
      totalWagered: 20000000n,
      totalPayout: 50000000n,
      totalBets: 4
    });
  });

  it("filters a round list by round and passes the limit and offset through", async () => {
    answers = () => [betRow];
    const bets = await persistence().listBets(7, 25, 50);
    expect(bets).toHaveLength(1);
    expect(queries[0]?.sql).toContain("where round_id = ?");
    // the offset is what makes reading a whole round possible, so it has to reach the
    // statement rather than be applied to the rows afterwards
    expect(queries[0]?.values).toEqual([7, 25, 50]);
    expect(queries[0]?.sql).toContain("offset ?");
  });

  it("pages bets in a stable order so a row cannot move between pages", async () => {
    // created_at alone can tie across two bets placed in the same millisecond. Ordering by
    // id as well is what stops a row being read twice or not at all across a page boundary.
    answers = () => [betRow];
    await persistence().listBets(undefined, 25);
    expect(queries[0]?.sql).toContain("order by created_at desc, id desc");
  });
});

// A replayed chain event must not become a second bet, and one that disagrees with what
// was stored must be refused rather than accepted. Both failures are silent: the first pays
// a player twice, the second lets a forged event redefine a bet that players have already
// seen.
describe("recording a bet event exactly once", () => {
  const input = {
    eventId: "event-1",
    signature: "sig-1",
    betId: "bet-1",
    roundId: 7,
    player: "player-1",
    amount: 20000000n,
    autoCashout: 300,
    reservedProfit: 40000000n,
    createdAt: 1_767_000_000_000
  } satisfies BetPlacedPersistenceInput;

  const storedBet = {
    id: "bet-1",
    round_id: "7",
    player: "player-1",
    player_label: "Player One",
    amount: "20000000",
    auto_cashout: "300",
    reserved_profit: "40000000",
    cashed_out_multiplier: null,
    payout: null,
    claimed: false,
    created_at: new Date("2026-01-02T03:04:05.000Z"),
    updated_at: new Date("2026-01-02T03:04:05.000Z")
  };

  beforeEach(() => {
    queries.length = 0;
    step = 0;
  });

  it("treats a replayed event as the same bet and writes nothing new", async () => {
    // the event insert conflicts, so the layer falls through to what it already stored
    script = [[], [{ payload: input }], [storedBet]];
    scripted();
    const result = await persistence().ingestBetPlaced(input);
    expect(result.created).toBe(false);
    expect(result.bet.id).toBe("bet-1");
    expect(result.bet.amount).toBe(20000000n);
    const inserts = queries.filter((q) => q.sql.toLowerCase().startsWith("insert into bets"));
    expect(inserts).toHaveLength(0);
  });

  it("refuses a replayed event whose payload disagrees with the stored one", async () => {
    // Same event id, different amount. Accepting this would let a replayed event change
    // what a bet is worth after players have already seen it.
    script = [[], [{ payload: { ...input, amount: 999 } }], [storedBet]];
    scripted();
    await expect(persistence().ingestBetPlaced(input)).rejects.toThrow(/payload conflicts/i);
  });

  it("refuses a replayed event whose bet disagrees with the stored one", async () => {
    script = [[], [{ payload: input }], [{ ...storedBet, amount: "1" }]];
    scripted();
    await expect(persistence().ingestBetPlaced(input)).rejects.toThrow(/conflicts with persisted bet/i);
  });

  it("refuses a replayed event that names a bet which is not there", async () => {
    script = [[], [{ payload: input }], []];
    scripted();
    await expect(persistence().ingestBetPlaced(input)).rejects.toThrow(/missing persisted bet/i);
  });

  it("refuses a new event on a round that is not taking bets", async () => {
    // the event is new, so the layer looks up the round before it looks at the bet
    script = [[{ event_id: "event-1" }], [{ round_id: "7", status: "settled" }]];
    scripted();
    await expect(persistence().ingestBetPlaced(input)).rejects.toThrow(/not accepting bet events/i);
    expect(queries.filter((q) => q.sql.toLowerCase().startsWith("insert into bets"))).toHaveLength(0);
  });

  it("records a new bet once, and does not record it again for the same round and player", async () => {
    // first run: the event is new, the round is open and no bet exists yet
    script = [[{ event_id: "event-1" }], [{ round_id: "7", status: "active" }], [], [], []];
    scripted();
    const created = await persistence().ingestBetPlaced(input);
    expect(created.created).toBe(true);
    expect(created.bet.id).toBe("bet-1");
    const inserts = queries.filter((q) => q.sql.toLowerCase().startsWith("insert into bets"));
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.values).toContain("20000000");

    // second run: a different event id, but the same player in the same round
    queries.length = 0;
    script = [[{ event_id: "event-2" }], [{ round_id: "7", status: "active" }], [storedBet]];
    scripted();
    const replayed = await persistence().ingestBetPlaced({ ...input, eventId: "event-2" });
    expect(replayed.created).toBe(false);
    expect(queries.filter((q) => q.sql.toLowerCase().startsWith("insert into bets"))).toHaveLength(0);
  });
});
