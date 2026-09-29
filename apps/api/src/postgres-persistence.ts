import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import postgres, { type Sql } from "postgres";

import type { BankrollState } from "@crash/shared";

import { playerLabel, toBankrollState } from "./persistence.js";
import { parseJson, serializeJson } from "./serialization.js";
import type {
  BankrollSnapshotRecord,
  BetIngestionResult,
  BetPlacedPersistenceInput,
  BetRecord,
  CreateSettlementInput,
  Persistence,
  RoundRecord,
  RoundStats,
  SettlementPersistenceResult
} from "./types.js";

interface RoundRow {
  readonly round_id: string | number | bigint;
  readonly status: RoundRecord["status"];
  readonly commitment: string;
  readonly client_commitment: string | null;
  readonly client_seed: string;
  readonly revealed_seed: string | null;
  readonly house_edge_bps: number;
  readonly crash_multiplier: string | number | null;
  readonly start_at: Date | string | number | null;
  readonly crash_at: Date | string | number | null;
  readonly created_at: Date | string | number;
  readonly updated_at: Date | string | number;
  readonly total_wagered: string | number | bigint;
  readonly total_payout: string | number | bigint;
  readonly total_bets: number | string;
}

interface BetRow {
  readonly id: string;
  readonly round_id: string | number | bigint;
  readonly player: string;
  readonly player_label: string;
  readonly amount: string | number | bigint;
  readonly auto_cashout: string | number | null;
  readonly reserved_profit: string | number | bigint | null;
  readonly cashed_out_multiplier: string | number | null;
  readonly payout: string | number | bigint | null;
  readonly claimed: boolean;
  readonly created_at: Date | string | number;
  readonly updated_at: Date | string | number;
}

interface BankrollRow {
  readonly id: string;
  readonly total_sol_staked: string | number | bigint;
  readonly lp_supply: string | number | bigint;
  readonly exchange_rate: string | number;
  readonly active_profit_reserve: string | number | bigint;
  readonly queued_withdrawals: string | number | bigint;
  readonly paused: boolean;
  readonly created_at: Date | string | number;
}

export interface PostgresPersistenceOptions {
  readonly connectionString: string;
  readonly runMigrations?: boolean;
  readonly maxConnections?: number;
}

export class PostgresPersistence implements Persistence {
  private readonly sql: Sql;
  private readonly runMigrations: boolean;
  private readonly migrationPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../migrations/001_init.sql"
  );

  public constructor(options: PostgresPersistenceOptions) {
    this.sql = postgres(options.connectionString, {
      max: options.maxConnections ?? 10,
      connect_timeout: 5,
      idle_timeout: 20,
      prepare: false
    });
    this.runMigrations = options.runMigrations ?? true;
  }

  public async initialize(): Promise<void> {
    await this.sql`select 1`;
    if (!this.runMigrations) {
      return;
    }
    const migration = await readFile(this.migrationPath, "utf8");
    // The transaction belongs to the driver. The migration is a single multi statement
    // script, and postgres.js refuses one that carries its own BEGIN or COMMIT unless it
    // owns a dedicated connection: with the default pool of ten, a migration that opened
    // its own transaction fails startup outright. Letting the driver hold the transaction
    // keeps the migration atomic and lets it run on any connection in the pool.
    await this.sql.begin(async (transaction) => {
      await transaction.unsafe(migration, [], { prepare: false });
    });
  }

  public async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }

  public async getLatestRoundId(): Promise<number | undefined> {
    const rows = await this.sql<{ round_id: string }[]>`
      select round_id::text
      from rounds
      order by round_id desc
      limit 1
    `;
    const value = rows[0]?.round_id;
    return value === undefined ? undefined : parseSafeNumber(value);
  }

  public async createRound(round: RoundRecord, lifecycleEventId: string): Promise<void> {
    const startAt = round.startAt === undefined ? null : new Date(round.startAt);
    const crashAt = round.crashAt === undefined ? null : new Date(round.crashAt);
    await this.sql.begin(async (transaction) => {
      const events = await transaction<{ event_id: string }[]>`
        insert into processed_chain_events (event_id, event_type, payload)
        values (${lifecycleEventId}, ${"round_created"}, ${serializeJson(round)})
        on conflict (event_id) do nothing
        returning event_id
      `;
      if (events.length === 0) {
        return;
      }
      await transaction`
        insert into rounds (
          round_id, status, commitment, client_commitment, client_seed, revealed_seed,
          house_edge_bps, crash_multiplier, start_at, crash_at, created_at,
          updated_at, total_wagered, total_payout, total_bets
        ) values (
          ${round.roundId}, ${round.status}, ${round.commitment}, ${round.clientCommitment}, ${round.clientSeed},
          ${round.revealedSeed ?? null}, ${round.houseEdgeBps},
          ${round.crashMultiplier ?? null}, ${startAt}, ${crashAt},
          ${new Date(round.createdAt)}, ${new Date(round.updatedAt)},
          ${round.totalWagered.toString()}, ${round.totalPayout.toString()}, ${round.totalBets}
        )
        on conflict (round_id) do nothing
      `;
    });
  }

  public async updateRound(round: RoundRecord): Promise<void> {
    const startAt = round.startAt === undefined ? null : new Date(round.startAt);
    const crashAt = round.crashAt === undefined ? null : new Date(round.crashAt);
    await this.sql`
      update rounds
      set status = ${round.status},
          revealed_seed = ${round.revealedSeed ?? null},
          crash_multiplier = ${round.crashMultiplier ?? null},
          start_at = ${startAt},
          crash_at = ${crashAt},
          updated_at = ${new Date(round.updatedAt)},
          total_wagered = ${round.totalWagered.toString()},
          total_payout = ${round.totalPayout.toString()},
          total_bets = ${round.totalBets}
      where round_id = ${round.roundId}
    `;
  }

  public async getRound(roundId: number): Promise<RoundRecord | undefined> {
    const rows = await this.sql<RoundRow[]>`
      select round_id, status, commitment, client_commitment, client_seed, revealed_seed,
             house_edge_bps, crash_multiplier, start_at, crash_at, created_at,
             updated_at, total_wagered, total_payout, total_bets
      from rounds
      where round_id = ${roundId}
      limit 1
    `;
    const row = rows[0];
    return row === undefined ? undefined : rowToRound(row);
  }

  public async getCurrentRound(): Promise<RoundRecord | undefined> {
    const rows = await this.sql<RoundRow[]>`
      select round_id, status, commitment, client_commitment, client_seed, revealed_seed,
             house_edge_bps, crash_multiplier, start_at, crash_at, created_at,
             updated_at, total_wagered, total_payout, total_bets
      from rounds
      order by round_id desc
      limit 1
    `;
    const row = rows[0];
    return row === undefined ? undefined : rowToRound(row);
  }

  public async listBets(
    roundId: number | undefined,
    limit: number,
    offset = 0
  ): Promise<readonly BetRecord[]> {
    // The id is part of the ordering so that paging is stable: created_at alone can tie
    // across two bets placed in the same millisecond, and a row that moves between pages
    // would be read twice or not at all.
    const rows = roundId === undefined
      ? await this.sql<BetRow[]>`
          select id, round_id, player, player_label, amount,
                 auto_cashout, reserved_profit, cashed_out_multiplier, payout, claimed, created_at, updated_at
          from bets
          order by created_at desc, id desc
          limit ${limit} offset ${offset}
        `
      : await this.sql<BetRow[]>`
          select id, round_id, player, player_label, amount,
                 auto_cashout, reserved_profit, cashed_out_multiplier, payout, claimed, created_at, updated_at
          from bets
          where round_id = ${roundId}
          order by created_at desc, id desc
          limit ${limit} offset ${offset}
        `;
    return rows.map(rowToBet);
  }

  public async getOpenBet(roundId: number, player: string): Promise<BetRecord | undefined> {
    // The unique index on (round_id, player) answers this without touching the round's
    // other bets, which is what a scan of the round would have to do.
    const rows = await this.sql<BetRow[]>`
      select id, round_id, player, player_label, amount,
             auto_cashout, reserved_profit, cashed_out_multiplier, payout, claimed, created_at, updated_at
      from bets
      where round_id = ${roundId}
        and player = ${player}
        and cashed_out_multiplier is null
      limit 1
    `;
    const row = rows[0];
    return row === undefined ? undefined : rowToBet(row);
  }

  public async getBet(betId: string): Promise<BetRecord | undefined> {
    const rows = await this.sql<BetRow[]>`
      select id, round_id, player, player_label, amount,
             auto_cashout, reserved_profit, cashed_out_multiplier, payout, claimed, created_at, updated_at
      from bets
      where id = ${betId}
      limit 1
    `;
    const row = rows[0];
    return row === undefined ? undefined : rowToBet(row);
  }

  public async createBet(bet: BetRecord): Promise<void> {
    await this.sql`
      insert into bets (
        id, round_id, player, player_label, amount, auto_cashout, reserved_profit,
        cashed_out_multiplier, payout, claimed, created_at, updated_at
      ) values (
        ${bet.id}, ${bet.roundId}, ${bet.player}, ${bet.playerLabel}, ${bet.amount.toString()},
        ${bet.autoCashout ?? null}, ${bet.reservedProfit?.toString() ?? null},
        ${bet.cashedOutMultiplier ?? null}, ${bet.payout?.toString() ?? null},
        ${bet.claimed}, ${new Date(bet.createdAt)}, ${new Date(bet.updatedAt)}
      )
    `;
  }

  public async ingestBetPlaced(input: BetPlacedPersistenceInput): Promise<BetIngestionResult> {
    return this.sql.begin(async (transaction) => {
      const eventInsert = await transaction<{ event_id: string }[]>`
        insert into processed_chain_events (event_id, event_type, payload)
        values (${input.eventId}, ${"bet_placed"}, ${serializeJson(input)})
        on conflict (event_id) do nothing
        returning event_id
      `;
      if (eventInsert.length === 0) {
        const existingEvent = await transaction<{ payload: unknown }[]>`
          select payload
          from processed_chain_events
          where event_id = ${input.eventId}
          limit 1
        `;
        const existingBet = await transaction<BetRow[]>`
          select id, round_id, player, player_label, amount,
                 auto_cashout, reserved_profit, cashed_out_multiplier, payout, claimed, created_at, updated_at
          from bets
          where id = ${input.betId}
          limit 1
        `;
        if (existingBet[0] === undefined) {
          throw new Error("Bet event references a missing persisted bet");
        }
        assertBetEventPayload(readPayload(existingEvent[0]?.payload), input);
        const bet = withBetEventFields(rowToBet(existingBet[0]), input);
        assertMatchingBet(bet, input);
        return { bet, created: false };
      }

      const roundRows = await transaction<{
        readonly round_id: string | number | bigint;
        readonly status: RoundRecord["status"];
      }[]>`
        select round_id, status
        from rounds
        where round_id = ${input.roundId}
        for update
      `;
      const round = roundRows[0];
      if (round === undefined || (round.status !== "countdown" && round.status !== "active")) {
        throw new Error(`Round ${input.roundId} is not accepting bet events`);
      }

      const existingBet = await transaction<BetRow[]>`
        select id, round_id, player, player_label, amount,
               auto_cashout, reserved_profit, cashed_out_multiplier, payout, claimed, created_at, updated_at
        from bets
        where id = ${input.betId}
           or (round_id = ${input.roundId} and player = ${input.player})
        limit 1
      `;
      if (existingBet[0] !== undefined) {
        const bet = withBetEventFields(rowToBet(existingBet[0]), input);
        assertMatchingBet(bet, input);
        return { bet, created: false };
      }

      await transaction`
        insert into bets (
          id, round_id, player, player_label, amount, auto_cashout, reserved_profit,
          cashed_out_multiplier, payout, claimed, created_at, updated_at
        ) values (
          ${input.betId}, ${input.roundId}, ${input.player}, ${playerLabel(input.player)},
          ${input.amount.toString()}, ${input.autoCashout}, ${input.reservedProfit.toString()},
          null, null, false, ${new Date(input.createdAt)}, ${new Date(input.createdAt)}
        )
      `;
      await transaction`
        update rounds
        set total_wagered = total_wagered + ${input.amount.toString()},
            total_bets = total_bets + 1,
            updated_at = ${new Date(input.createdAt)}
        where round_id = ${input.roundId}
      `;
      return {
        bet: {
          id: input.betId,
          roundId: input.roundId,
          player: input.player,
          playerLabel: playerLabel(input.player),
          amount: input.amount,
          autoCashout: input.autoCashout,
          reservedProfit: input.reservedProfit,
          claimed: false,
          createdAt: input.createdAt,
          updatedAt: input.createdAt
        },
        created: true
      };
    });
  }

  public async settleBet(input: CreateSettlementInput): Promise<SettlementPersistenceResult> {
    return this.sql.begin(async (transaction) => {
      const inserted = await transaction<{ id: string }[]>`
        insert into settlements (
          id, bet_id, round_id, player, multiplier, amount, payout,
          transaction_id, created_at
        ) values (
          ${input.settlement.id}, ${input.settlement.betId}, ${input.settlement.roundId},
          ${input.settlement.player}, ${input.settlement.multiplier}, ${input.settlement.amount.toString()},
          ${input.settlement.payout.toString()}, ${input.settlement.transactionId ?? null},
          ${new Date(input.settlement.createdAt)}
        )
        on conflict (bet_id) do nothing
        returning id
      `;
      if (inserted.length === 0) {
        const existing = await transaction<BetRow[]>`
          select id, round_id, player, player_label, amount,
                 auto_cashout, reserved_profit, cashed_out_multiplier, payout, claimed, created_at, updated_at
          from bets
          where id = ${input.bet.id}
          limit 1
        `;
        if (existing[0] === undefined) {
          throw new Error("Settlement references a missing persisted bet");
        }
        return { bet: rowToBet(existing[0]), applied: false };
      }
      await transaction`
        update bets
        set cashed_out_multiplier = ${input.bet.cashedOutMultiplier ?? null},
            payout = ${input.bet.payout?.toString() ?? null},
            claimed = ${input.bet.claimed},
            updated_at = ${new Date(input.bet.updatedAt)}
        where id = ${input.bet.id}
      `;
      await transaction`
        update rounds
        set total_payout = total_payout + ${input.settlement.payout.toString()},
            updated_at = ${new Date(input.settlement.createdAt)}
        where round_id = ${input.settlement.roundId}
      `;
      return { bet: input.bet, applied: true };
    });
  }

  public async getBankroll(): Promise<BankrollState> {
    const rows = await this.sql<BankrollRow[]>`
      select id, total_sol_staked, lp_supply, exchange_rate, active_profit_reserve,
             queued_withdrawals, paused, created_at
      from bankroll_snapshots
      order by created_at desc, id desc
      limit 1
    `;
    return toBankrollState(rows[0] === undefined ? undefined : rowToBankroll(rows[0]));
  }

  public async snapshotBankroll(snapshot: BankrollSnapshotRecord): Promise<void> {
    await this.sql`
      insert into bankroll_snapshots (
        id, total_sol_staked, lp_supply, exchange_rate, active_profit_reserve,
        queued_withdrawals, paused, created_at
      ) values (
        ${snapshot.id}, ${snapshot.totalSolStaked.toString()}, ${snapshot.lpSupply.toString()},
        ${snapshot.exchangeRate}, ${snapshot.activeProfitReserve.toString()},
        ${snapshot.queuedWithdrawals.toString()}, ${snapshot.paused}, ${new Date(snapshot.createdAt)}
      )
    `;
  }

  public async getStats(): Promise<RoundStats> {
    const rows = await this.sql<
      {
        readonly total_rounds: string | number;
        readonly total_bets: string | number;
        readonly total_wagered: string | number | bigint;
        readonly total_payout: string | number | bigint;
      }[]
    >`
      select count(*)::text as total_rounds,
             coalesce(sum(total_bets), 0)::text as total_bets,
             coalesce(sum(total_wagered), 0)::text as total_wagered,
             coalesce(sum(total_payout), 0)::text as total_payout
      from rounds
    `;
    const row = rows[0];
    const totalWagered = row === undefined ? 0n : parseBigInt(row.total_wagered);
    const totalPayout = row === undefined ? 0n : parseBigInt(row.total_payout);
    const activeRows = await this.sql<{ round_id: string }[]>`
      select round_id::text
      from rounds
      where status = 'active'
      order by round_id desc
      limit 1
    `;
    return {
      totalRounds: row === undefined ? 0 : parseSafeNumber(row.total_rounds),
      totalBets: row === undefined ? 0 : parseSafeNumber(row.total_bets),
      totalWagered,
      totalPayout,
      houseProfit: totalWagered - totalPayout,
      ...(activeRows[0] === undefined
        ? {}
        : { activeRoundId: parseSafeNumber(activeRows[0].round_id) })
    };
  }

  public async hasProcessedEvent(eventId: string): Promise<boolean> {
    const rows = await this.sql<{ event_id: string }[]>`
      select event_id
      from processed_chain_events
      where event_id = ${eventId}
      limit 1
    `;
    return rows.length > 0;
  }

  public async recordProcessedEvent(eventId: string): Promise<void> {
    await this.sql`
      insert into processed_chain_events (event_id, event_type, payload)
      values (${eventId}, ${"manual"}, ${"{}"})
      on conflict (event_id) do nothing
    `;
  }
}

function withBetEventFields(bet: BetRecord, input: BetPlacedPersistenceInput): BetRecord {
  return {
    ...bet,
    autoCashout: input.autoCashout,
    reservedProfit: input.reservedProfit
  };
}

function assertMatchingBet(bet: BetRecord, input: BetPlacedPersistenceInput): void {
  if (
    bet.id !== input.betId ||
    bet.roundId !== input.roundId ||
    bet.player !== input.player ||
    bet.amount !== input.amount
  ) {
    throw new Error("Bet event conflicts with persisted bet");
  }
  if (bet.autoCashout !== undefined && bet.autoCashout !== input.autoCashout) {
    throw new Error("Bet event auto cashout conflicts with persisted bet");
  }
  if (bet.reservedProfit !== undefined && bet.reservedProfit !== input.reservedProfit) {
    throw new Error("Bet event reserve conflicts with persisted bet");
  }
}

// A jsonb column arrives as the text postgres stores, not as an object, so a replayed
// event has to be parsed before it can be compared. Reading it as an object instead makes
// every replay look malformed, which turns a duplicate chain event into a hard failure
// rather than the no-op the idempotency marker exists to make it.
function readPayload(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  try {
    return parseJson(value);
  } catch {
    return undefined;
  }
}

function assertBetEventPayload(value: unknown, input: BetPlacedPersistenceInput): void {
  if (!isRecord(value)) {
    throw new Error("Bet event payload is malformed");
  }
  if (
    value.eventId !== input.eventId ||
    value.signature !== input.signature ||
    value.betId !== input.betId ||
    Number(value.roundId) !== input.roundId ||
    value.player !== input.player ||
    String(value.amount) !== input.amount.toString() ||
    Number(value.autoCashout) !== input.autoCashout ||
    String(value.reservedProfit) !== input.reservedProfit.toString() ||
    Number(value.createdAt) !== input.createdAt
  ) {
    throw new Error("Bet event payload conflicts with persisted event");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rowToRound(row: RoundRow): RoundRecord {
  return {
    roundId: parseSafeNumber(row.round_id),
    status: row.status,
    commitment: row.commitment,
    clientCommitment: row.client_commitment ?? "",
    clientSeed: row.client_seed,
    ...(row.revealed_seed === null ? {} : { revealedSeed: row.revealed_seed }),
    houseEdgeBps: row.house_edge_bps,
    ...(row.crash_multiplier === null
      ? {}
      : { crashMultiplier: parseSafeNumber(row.crash_multiplier) }),
    ...(row.start_at === null ? {} : { startAt: toMillis(row.start_at) }),
    ...(row.crash_at === null ? {} : { crashAt: toMillis(row.crash_at) }),
    createdAt: toMillis(row.created_at),
    updatedAt: toMillis(row.updated_at),
    totalWagered: parseBigInt(row.total_wagered),
    totalPayout: parseBigInt(row.total_payout),
    totalBets: Number(row.total_bets)
  };
}

function rowToBet(row: BetRow): BetRecord {
  return {
    id: row.id,
    roundId: parseSafeNumber(row.round_id),
    player: row.player,
    playerLabel: row.player_label,
    amount: parseBigInt(row.amount),
    ...(row.auto_cashout === null ? {} : { autoCashout: parseSafeNumber(row.auto_cashout) }),
    ...(row.reserved_profit === null ? {} : { reservedProfit: parseBigInt(row.reserved_profit) }),
    ...(row.cashed_out_multiplier === null
      ? {}
      : { cashedOutMultiplier: parseSafeNumber(row.cashed_out_multiplier) }),
    ...(row.payout === null ? {} : { payout: parseBigInt(row.payout) }),
    claimed: row.claimed,
    createdAt: toMillis(row.created_at),
    updatedAt: toMillis(row.updated_at)
  };
}

function rowToBankroll(row: BankrollRow): BankrollSnapshotRecord {
  return {
    id: row.id,
    totalSolStaked: parseBigInt(row.total_sol_staked),
    lpSupply: parseBigInt(row.lp_supply),
    exchangeRate: Number(row.exchange_rate),
    activeProfitReserve: parseBigInt(row.active_profit_reserve),
    queuedWithdrawals: parseBigInt(row.queued_withdrawals),
    paused: row.paused,
    createdAt: toMillis(row.created_at)
  };
}

function parseSafeNumber(value: string | number | bigint): number {
  const number = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new Error("Database numeric value exceeds JavaScript safe integer range");
  }
  return number;
}

function parseBigInt(value: string | number | bigint): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error("Database numeric value exceeds JavaScript safe integer range");
    }
    return BigInt(value);
  }
  return BigInt(value);
}

function toMillis(value: Date | string | number): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === "number") {
    return value;
  }
  return Date.parse(value);
}
