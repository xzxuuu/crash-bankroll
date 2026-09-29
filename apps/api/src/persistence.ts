import { randomUUID } from "node:crypto";

import type { BankrollState, LiveBet } from "@crash/shared";

import type {
  BankrollSnapshotRecord,
  BetIngestionResult,
  BetPlacedPersistenceInput,
  BetRecord,
  Persistence,
  PublicRoundState,
  RoundRecord,
  RoundStats,
  SettlementPersistenceResult,
  SettlementRecord
} from "./types.js";

export function toRoundState(round: RoundRecord): PublicRoundState {
  const base = {
    roundId: round.roundId,
    commitment: round.commitment,
    clientCommitment: round.clientCommitment,
    clientSeed: round.clientSeed,
    houseEdgeBps: round.houseEdgeBps,
    ...(round.startAt === undefined ? {} : { startAt: round.startAt }),
    totalWagered: round.totalWagered,
    totalPayout: round.totalPayout,
    totalBets: round.totalBets
  };
  if (round.status === "waiting" || round.status === "countdown" || round.status === "active") {
    return { ...base, status: round.status };
  }
  return {
    ...base,
    status: round.status,
    ...(round.revealedSeed === undefined ? {} : { revealedSeed: round.revealedSeed }),
    ...(round.crashMultiplier === undefined ? {} : { crashMultiplier: round.crashMultiplier }),
    ...(round.crashAt === undefined ? {} : { crashAt: round.crashAt })
  };
}

export function toLiveBet(bet: BetRecord): LiveBet {
  return {
    id: bet.id,
    roundId: bet.roundId,
    player: bet.player,
    playerLabel: bet.playerLabel,
    amount: bet.amount,
    ...(bet.cashedOutMultiplier === undefined
      ? {}
      : { cashedOutMultiplier: bet.cashedOutMultiplier }),
    ...(bet.payout === undefined ? {} : { payout: bet.payout }),
    claimed: bet.claimed,
    createdAt: bet.createdAt
  };
}

export function toBankrollState(
  snapshot: BankrollSnapshotRecord | undefined
): BankrollState {
  if (snapshot === undefined) {
    return {
      totalSolStaked: 0n,
      lpSupply: 0n,
      exchangeRate: 1,
      activeProfitReserve: 0n,
      queuedWithdrawals: 0n,
      paused: false
    };
  }
  return {
    totalSolStaked: snapshot.totalSolStaked,
    lpSupply: snapshot.lpSupply,
    exchangeRate: snapshot.exchangeRate,
    activeProfitReserve: snapshot.activeProfitReserve,
    queuedWithdrawals: snapshot.queuedWithdrawals,
    paused: snapshot.paused
  };
}

export function cloneRound(round: RoundRecord): RoundRecord {
  return { ...round };
}

export function cloneBet(bet: BetRecord): BetRecord {
  return { ...bet };
}

export function cloneSettlement(settlement: SettlementRecord): SettlementRecord {
  return { ...settlement };
}

export function cloneBankroll(
  snapshot: BankrollSnapshotRecord
): BankrollSnapshotRecord {
  return { ...snapshot };
}

export function createRoundRecord(input: {
  readonly roundId: number;
  readonly commitment: string;
  readonly clientCommitment: string;
  readonly clientSeed: string;
  readonly houseEdgeBps: number;
  readonly createdAt: number;
}): RoundRecord {
  return {
    roundId: input.roundId,
    status: "waiting",
    commitment: input.commitment,
    clientCommitment: input.clientCommitment,
    clientSeed: input.clientSeed,
    houseEdgeBps: input.houseEdgeBps,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    totalWagered: 0n,
    totalPayout: 0n,
    totalBets: 0
  };
}

export function playerLabel(player: string): string {
  return player.length <= 6 ? player : `${player.slice(0, 4)}…${player.slice(-4)}`;
}

export function newId(): string {
  return randomUUID();
}

export class MemoryPersistence implements Persistence {
  private readonly rounds = new Map<number, RoundRecord>();
  private readonly bets = new Map<string, BetRecord>();
  private readonly betKeys = new Set<string>();
  private readonly betEvents = new Map<string, string>();
  private readonly betEventSignatures = new Map<string, string>();
  private readonly settlements = new Map<string, SettlementRecord>();
  private readonly bankrollSnapshots: BankrollSnapshotRecord[] = [];
  private readonly processedEvents = new Set<string>();

  public async initialize(): Promise<void> {
    return Promise.resolve();
  }

  public async close(): Promise<void> {
    return Promise.resolve();
  }

  public async getLatestRoundId(): Promise<number | undefined> {
    let latest: number | undefined;
    for (const roundId of this.rounds.keys()) {
      if (latest === undefined || roundId > latest) {
        latest = roundId;
      }
    }
    return latest;
  }

  public async createRound(round: RoundRecord, lifecycleEventId: string): Promise<void> {
    if (this.processedEvents.has(lifecycleEventId)) {
      return;
    }
    this.processedEvents.add(lifecycleEventId);
    this.rounds.set(round.roundId, cloneRound(round));
  }

  public async updateRound(round: RoundRecord): Promise<void> {
    this.rounds.set(round.roundId, cloneRound(round));
  }

  public async getRound(roundId: number): Promise<RoundRecord | undefined> {
    const round = this.rounds.get(roundId);
    return round === undefined ? undefined : cloneRound(round);
  }

  public async getCurrentRound(): Promise<RoundRecord | undefined> {
    const latestId = await this.getLatestRoundId();
    return latestId === undefined ? undefined : this.getRound(latestId);
  }

  public async listBets(
    roundId: number | undefined,
    limit: number,
    offset = 0
  ): Promise<readonly BetRecord[]> {
    const values = [...this.bets.values()]
      .filter((bet) => roundId === undefined || bet.roundId === roundId)
      // id breaks ties the same way the database does, so a page boundary lands in the
      // same place in both implementations and a row cannot move between pages
      .sort(
        (left, right) =>
          right.createdAt - left.createdAt ||
          right.roundId - left.roundId ||
          (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)
      )
      .slice(offset, offset + limit);
    return values.map(cloneBet);
  }

  public async getOpenBet(roundId: number, player: string): Promise<BetRecord | undefined> {
    for (const bet of this.bets.values()) {
      if (bet.roundId === roundId && bet.player === player && bet.cashedOutMultiplier === undefined) {
        return cloneBet(bet);
      }
    }
    return undefined;
  }

  public async getBet(betId: string): Promise<BetRecord | undefined> {
    const bet = this.bets.get(betId);
    return bet === undefined ? undefined : cloneBet(bet);
  }

  public async createBet(bet: BetRecord): Promise<void> {
    const key = `${bet.roundId}\u0000${bet.player}`;
    if (this.bets.has(bet.id)) {
      throw new Error(`Bet already exists: ${bet.id}`);
    }
    if (this.betKeys.has(key)) {
      throw new Error(`Bet already exists for round ${bet.roundId} and player ${bet.player}`);
    }
    this.bets.set(bet.id, cloneBet(bet));
    this.betKeys.add(key);
  }

  public async ingestBetPlaced(input: BetPlacedPersistenceInput): Promise<BetIngestionResult> {
    const existingEventBetId = this.betEvents.get(input.eventId);
    if (existingEventBetId !== undefined) {
      const existingSignature = this.betEventSignatures.get(input.eventId);
      if (existingSignature !== input.signature) {
        throw new Error("Bet event signature conflicts with persisted event");
      }
      return this.existingIngestedBet(existingEventBetId, input);
    }
    if (this.processedEvents.has(input.eventId)) {
      throw new Error(`Event identifier is already used: ${input.eventId}`);
    }
    if (
      input.eventId.length === 0 ||
      input.signature.length === 0 ||
      input.betId.length === 0 ||
      input.player.length === 0 ||
      !Number.isSafeInteger(input.roundId) ||
      input.roundId < 0 ||
      input.amount <= 0n ||
      !Number.isSafeInteger(input.autoCashout) ||
      input.autoCashout < 100 ||
      input.reservedProfit < 0n
    ) {
      throw new Error("Bet placement values are invalid");
    }
    const key = `${input.roundId}\u0000${input.player}`;
    const existing = this.bets.get(input.betId);
    if (existing !== undefined) {
      this.assertMatchingBet(existing, input);
      this.betEvents.set(input.eventId, input.betId);
      this.betEventSignatures.set(input.eventId, input.signature);
      this.processedEvents.add(input.eventId);
      return { bet: cloneBet(existing), created: false };
    }
    if (this.betKeys.has(key)) {
      throw new Error(`Bet already exists for round ${input.roundId} and player ${input.player}`);
    }
    const round = this.rounds.get(input.roundId);
    if (round === undefined || (round.status !== "countdown" && round.status !== "active")) {
      throw new Error(`Round ${input.roundId} is not accepting bet events`);
    }
    const bet: BetRecord = {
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
    };
    const updatedRound: RoundRecord = {
      ...round,
      totalWagered: round.totalWagered + input.amount,
      totalBets: round.totalBets + 1,
      updatedAt: input.createdAt
    };
    this.betEvents.set(input.eventId, input.betId);
    this.betEventSignatures.set(input.eventId, input.signature);
    this.processedEvents.add(input.eventId);
    this.bets.set(bet.id, cloneBet(bet));
    this.betKeys.add(key);
    this.rounds.set(updatedRound.roundId, cloneRound(updatedRound));
    return { bet: cloneBet(bet), created: true };
  }

  public async settleBet(input: {
    readonly settlement: SettlementRecord;
    readonly bet: BetRecord;
    readonly round: RoundRecord;
  }): Promise<SettlementPersistenceResult> {
    const existing = this.bets.get(input.bet.id);
    if (existing === undefined) {
      throw new Error(`Bet does not exist: ${input.bet.id}`);
    }
    const existingSettlement = [...this.settlements.values()].find(
      (settlement) => settlement.betId === input.bet.id
    );
    if (existingSettlement !== undefined) {
      return { bet: cloneBet(existing), applied: false };
    }
    if (
      input.settlement.roundId !== input.bet.roundId ||
      input.settlement.player !== input.bet.player ||
      input.settlement.amount !== input.bet.amount
    ) {
      throw new Error("Settlement does not match bet");
    }
    if (
      input.settlement.transactionId !== undefined &&
      [...this.settlements.values()].some(
        (settlement) => settlement.transactionId === input.settlement.transactionId
      )
    ) {
      throw new Error("Settlement transaction is already used");
    }
    if (existing.cashedOutMultiplier !== undefined) {
      return { bet: cloneBet(existing), applied: false };
    }
    this.bets.set(input.bet.id, cloneBet(input.bet));
    this.settlements.set(input.settlement.id, cloneSettlement(input.settlement));
    const currentRound = this.rounds.get(input.round.roundId) ?? input.round;
    this.rounds.set(input.round.roundId, {
      ...currentRound,
      totalPayout: currentRound.totalPayout + input.settlement.payout,
      updatedAt: input.settlement.createdAt
    });
    return { bet: cloneBet(input.bet), applied: true };
  }

  private existingIngestedBet(
    betId: string,
    input: BetPlacedPersistenceInput
  ): BetIngestionResult {
    const existing = this.bets.get(betId);
    if (existing === undefined) {
      throw new Error(`Ingested event references a missing bet: ${betId}`);
    }
    this.assertMatchingBet(existing, input);
    return { bet: cloneBet(existing), created: false };
  }

  private assertMatchingBet(existing: BetRecord, input: BetPlacedPersistenceInput): void {
    if (
      existing.id !== input.betId ||
      existing.roundId !== input.roundId ||
      existing.player !== input.player ||
      existing.amount !== input.amount
    ) {
      throw new Error("Bet event conflicts with persisted bet");
    }
    if (
      existing.autoCashout !== undefined &&
      existing.autoCashout !== input.autoCashout
    ) {
      throw new Error("Bet event auto cashout conflicts with persisted bet");
    }
    if (
      existing.reservedProfit !== undefined &&
      existing.reservedProfit !== input.reservedProfit
    ) {
      throw new Error("Bet event reserve conflicts with persisted bet");
    }
  }

  public async getBankroll(): Promise<BankrollState> {
    return toBankrollState(this.bankrollSnapshots.at(-1));
  }

  public async snapshotBankroll(snapshot: BankrollSnapshotRecord): Promise<void> {
    this.bankrollSnapshots.push(cloneBankroll(snapshot));
  }

  public async getStats(): Promise<RoundStats> {
    const rounds = [...this.rounds.values()];
    const totalWagered = rounds.reduce((total, round) => total + round.totalWagered, 0n);
    const totalPayout = rounds.reduce((total, round) => total + round.totalPayout, 0n);
    const totalBets = rounds.reduce((total, round) => total + round.totalBets, 0);
    const activeRound = rounds.find((round) => round.status === "active");
    return {
      totalRounds: rounds.length,
      totalBets,
      totalWagered,
      totalPayout,
      houseProfit: totalWagered - totalPayout,
      ...(activeRound === undefined ? {} : { activeRoundId: activeRound.roundId })
    };
  }

  public async hasProcessedEvent(eventId: string): Promise<boolean> {
    return this.processedEvents.has(eventId);
  }

  public async recordProcessedEvent(eventId: string): Promise<void> {
    this.processedEvents.add(eventId);
  }
}
