import type {
  BankrollState,
  LiveBet,
  RoundState,
  RoundStatus,
  ServerMessage
} from "@crash/shared";
import type { AppConfig } from "./config.js";
import type { PublicKey } from "@solana/web3.js";

export type TimerHandle = ReturnType<typeof setTimeout> | number | object;

export interface Clock {
  now(): number;
  monotonicNow(): number;
}

export interface Scheduler {
  setTimeout(callback: () => void, delayMs: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export interface LoggerLike {
  debug(payload: unknown, message?: string): void;
  info(payload: unknown, message?: string): void;
  warn(payload: unknown, message?: string): void;
  error(payload: unknown, message?: string): void;
}

export interface SeedChainProgress {
  readonly completed: number;
  readonly total: number;
  readonly ratio: number;
}

export interface RoundRecord {
  readonly roundId: number;
  readonly status: RoundStatus;
  readonly commitment: string;
  readonly clientCommitment: string;
  readonly clientSeed: string;
  readonly revealedSeed?: string;
  readonly houseEdgeBps: number;
  readonly crashMultiplier?: number;
  readonly startAt?: number;
  readonly crashAt?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly totalWagered: bigint;
  readonly totalPayout: bigint;
  readonly totalBets: number;
}

type PublicRoundBase = Pick<
  RoundState,
  | "roundId"
  | "status"
  | "commitment"
  | "clientCommitment"
  | "clientSeed"
  | "houseEdgeBps"
  | "startAt"
  | "totalWagered"
  | "totalPayout"
  | "totalBets"
>;

export type PublicRoundState =
  | (PublicRoundBase & {
      readonly status: "waiting" | "countdown" | "active";
      readonly revealedSeed?: never;
      readonly crashMultiplier?: never;
      readonly crashAt?: never;
    })
  | (PublicRoundBase & {
      readonly status: "crashed" | "settled" | "voided";
      readonly revealedSeed?: string;
      readonly crashMultiplier?: number;
      readonly crashAt?: number;
    });

export interface BetRecord {
  readonly id: string;
  readonly roundId: number;
  readonly player: string;
  readonly playerLabel: string;
  readonly amount: bigint;
  readonly autoCashout?: number;
  readonly reservedProfit?: bigint;
  readonly cashedOutMultiplier?: number;
  readonly payout?: bigint;
  readonly claimed: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SettlementRecord {
  readonly id: string;
  readonly betId: string;
  readonly roundId: number;
  readonly player: string;
  readonly multiplier: number;
  readonly amount: bigint;
  readonly payout: bigint;
  readonly transactionId?: string;
  readonly createdAt: number;
}

export interface BankrollSnapshotRecord {
  readonly id: string;
  readonly totalSolStaked: bigint;
  readonly lpSupply: bigint;
  readonly exchangeRate: number;
  readonly activeProfitReserve: bigint;
  readonly queuedWithdrawals: bigint;
  readonly paused: boolean;
  readonly createdAt: number;
}

export interface RoundStats {
  readonly totalRounds: number;
  readonly totalBets: number;
  readonly totalWagered: bigint;
  readonly totalPayout: bigint;
  readonly houseProfit: bigint;
  readonly activeRoundId?: number;
}

export interface CreateSettlementInput {
  readonly settlement: SettlementRecord;
  readonly bet: BetRecord;
  readonly round: RoundRecord;
}

export interface BetPlacedPersistenceInput {
  readonly eventId: string;
  readonly signature: string;
  readonly betId: string;
  readonly roundId: number;
  readonly player: string;
  readonly amount: bigint;
  readonly autoCashout: number;
  readonly reservedProfit: bigint;
  readonly createdAt: number;
}

export interface BetIngestionResult {
  readonly bet: BetRecord;
  readonly created: boolean;
}

export interface SettlementPersistenceResult {
  readonly bet: BetRecord;
  readonly applied: boolean;
}

export interface Persistence {
  initialize(): Promise<void>;
  close(): Promise<void>;
  getLatestRoundId(): Promise<number | undefined>;
  createRound(round: RoundRecord, lifecycleEventId: string): Promise<void>;
  updateRound(round: RoundRecord): Promise<void>;
  getRound(roundId: number): Promise<RoundRecord | undefined>;
  getCurrentRound(): Promise<RoundRecord | undefined>;
  // Newest first. The offset is what lets a caller read a whole round rather than a
  // window of it, which matters wherever the read is looking for bets that were placed
  // early and are still owed.
  listBets(
    roundId: number | undefined,
    limit: number,
    offset?: number
  ): Promise<readonly BetRecord[]>;
  getBet(betId: string): Promise<BetRecord | undefined>;
  // A player's open bet in a round, found by the pair rather than by scanning the round.
  // A round's bet list is ordered newest first, so scanning it for a player who bet early
  // misses them on a busy round, and the unique index on (round_id, player) is the cheap
  // way to ask the actual question.
  getOpenBet(roundId: number, player: string): Promise<BetRecord | undefined>;
  createBet(bet: BetRecord): Promise<void>;
  ingestBetPlaced(input: BetPlacedPersistenceInput): Promise<BetIngestionResult>;
  settleBet(input: CreateSettlementInput): Promise<SettlementPersistenceResult>;
  getBankroll(): Promise<BankrollState>;
  snapshotBankroll(snapshot: BankrollSnapshotRecord): Promise<void>;
  getStats(): Promise<RoundStats>;
  hasProcessedEvent(eventId: string): Promise<boolean>;
  recordProcessedEvent(eventId: string): Promise<void>;
}

export interface ReplayProtection {
  initialize(): Promise<void>;
  close(): Promise<void>;
  claim(key: string, ttlMs: number): Promise<boolean>;
  setRoundState?(roundId: number, state: PublicRoundState, ttlMs: number): Promise<void>;
  getRoundState?(roundId: number): Promise<PublicRoundState | undefined>;
}

export interface ChainRoundCommitment {
  readonly roundId: number;
  readonly commitment: Uint8Array;
  readonly clientCommitment: Uint8Array;
  readonly clientSeed: Uint8Array;
  readonly crashMultiplier: number;
  readonly houseEdgeBps: number;
}

export interface ChainRoundStart {
  readonly roundId: number;
  readonly clientSeed: Uint8Array;
  readonly startAt: number;
  readonly crashAt: number;
};

export interface ChainRoundState {
  readonly roundId: number;
  readonly status: "waiting" | "active" | "crashed" | "settled" | "voided";
  readonly serverHashCommit: Uint8Array;
  readonly clientSeedCommit: Uint8Array;
  readonly clientSeed: Uint8Array;
  readonly startSlot?: number;
  readonly revealedSeed?: Uint8Array;
  readonly crashMultiplier?: number;
  readonly totalWagered: bigint;
  readonly totalPayout: bigint;
  // How much of the wagered has already been paid out. Voiding computes the uncashed
  // remainder as wagered less this, so a round that crashed with all of it cashed out has
  // nothing left to lose and can be reclaimed rather than stranding the pool.
  readonly totalCashedStaked?: bigint;
}

export interface ChainRoundCrash {
  readonly roundId: number;
  readonly crashAt: number;
  readonly crashMultiplier: number;
  readonly outcomeDigest: Uint8Array;
}

export interface ChainRoundFinalize {
  readonly roundId: number;
  readonly revealedSeed: Uint8Array;
  readonly commitment: Uint8Array;
  readonly outcomeDigest: Uint8Array;
  readonly crashMultiplier: number;
}

export interface ChainCashoutInput {
  readonly roundId: number;
  readonly player: string;
  readonly betId: string;
  readonly multiplier: number;
  readonly elapsedMs: number;
  readonly amount: bigint;
  readonly payout: bigint;
}

export interface ChainOpenBet {
  readonly betId: string;
  readonly amount: bigint;
  readonly autoCashout?: number;
  readonly reservedProfit?: bigint;
}

export interface ChainBetState extends ChainOpenBet {
  readonly claimed: boolean;
  readonly payout?: bigint;
  readonly cashedOutMultiplier?: number;
}

export interface ChainBankrollState {
  readonly bankroll: BankrollState;
  readonly houseEdgeBps: number;
  readonly authority: string;
  readonly tickAuthority?: PublicKey;
  readonly vaultBalanceLamports: bigint;
  readonly nextRoundId: number;
  readonly hasActiveRound: boolean;
  readonly activeRoundId: number;
}

export interface ChainConfirmation {
  readonly transactionId?: string;
  readonly confirmed: true;
  readonly blockTime?: number;
}

export type ChainLifecycleKind =
  | "seed_committed"
  | "round_started"
  | "round_crashed"
  | "round_finalized"
  | "cashout_settled"
  | "bet_placed";

export interface ChainLifecycleEventBase {
  readonly kind: Exclude<ChainLifecycleKind, "bet_placed">;
  readonly roundId: number;
  readonly transactionId?: string;
  readonly confirmed: true;
  readonly balance?: bigint;
  readonly createdAt: number;
}

export interface ChainBetPlacedEvent {
  readonly kind: "bet_placed";
  readonly roundId: number;
  readonly betId: string;
  readonly player: string;
  readonly amount: bigint;
  readonly autoCashout: number;
  readonly reservedProfit: bigint;
  readonly signature: string;
  readonly slot: number;
  readonly transactionId: string;
  readonly confirmed: true;
  readonly createdAt: number;
}

export type ChainLifecycleEvent = ChainLifecycleEventBase | ChainBetPlacedEvent;

export interface OperationalStatus {
  readonly phase: EnginePhaseLike;
  readonly roundId?: number;
  readonly roundStatus?: string;
  readonly chain: ChainSyncState;
  readonly bankroll: BankrollState;
  readonly vaultBalanceLamports: bigint;
  readonly dueCashouts: number;
  readonly writtenOffCashouts: number;
  readonly unpaidCashouts: readonly {
    readonly roundId: number;
    readonly player: string;
    readonly betId: string;
    readonly writtenOff: boolean;
    readonly lastError?: string;
  }[];
  readonly queuedWithdrawals: bigint;
  readonly unbondingSeconds: number | null;
  readonly seedChainDepth: number;
  readonly serverTime: number;
  readonly problems: readonly string[];
}

export type EnginePhaseLike =
  | "stopped"
  | "starting"
  | "running"
  | "countdown"
  | "active"
  | "crashed"
  | "settling"
  | "stopping"
  | "error";

export interface ChainWithdrawalRequest {
  readonly player: string;
  readonly amount: bigint;
  readonly unbondAtSeconds: number;
  readonly claimable: boolean;
  readonly secondsRemaining: number;
}

export interface ChainSyncState {
  readonly nextRoundId: number;
  readonly activeRoundId: number;
  readonly hasActiveRound: boolean;
  readonly localRoundId?: number;
  readonly localRoundStatus?: string;
  readonly inSync: boolean;
  /** A round is in flight that this instance does not own, so it can only be voided. */
  readonly recoverable: boolean;
  /** Unix seconds after which the authority may void the stranded round. */
  readonly voidableAt?: number;
}

export interface ChainGateway {
  readonly mode: "mock" | "anchor";
  initialize(): Promise<void>;
  close(): Promise<void>;
  getClientSeed(roundId: number): Promise<Uint8Array>;
  commitSeed(input: ChainRoundCommitment): Promise<ChainConfirmation>;
  startRound(input: ChainRoundStart): Promise<ChainConfirmation>;
  markCrashed(input: ChainRoundCrash): Promise<ChainConfirmation>;
  finalizeRound(input: ChainRoundFinalize): Promise<ChainConfirmation>;
  getRoundState?(roundId: number): Promise<ChainRoundState | undefined>;
  getRoundTiming?(roundId: number): Promise<{ readonly startTimestamp: number } | undefined>;
  getChainNowMs?(): Promise<number>;
  initializeRoundTiming?(roundId: number): Promise<ChainConfirmation>;
  settleCashout(input: ChainCashoutInput): Promise<ChainConfirmation>;
  getAutoCashout(roundId: number, player: string): Promise<number | undefined>;
  getOpenBet?(roundId: number, player: string): Promise<ChainOpenBet | undefined>;
  getBetState?(roundId: number, player: string): Promise<ChainBetState | undefined>;
  getBetPlacedEvents?(roundId: number): Promise<readonly ChainBetPlacedEvent[]>;
  getWithdrawalRequest?(input: { readonly player: string }): Promise<ChainWithdrawalRequest | undefined>;
  getBankrollState(): Promise<ChainBankrollState>;
  subscribe(listener: (event: ChainLifecycleEvent) => void): () => void;
}

export interface EngineOptions {
  readonly config: AppConfig;
  readonly gateway: ChainGateway;
  readonly persistence: Persistence;
  readonly replay: ReplayProtection;
  readonly seedChain: SeedChainLike;
  readonly clock?: Clock;
  readonly scheduler?: Scheduler;
  readonly logger?: LoggerLike;
  readonly uuid?: () => string;
  readonly randomClientSeed?: () => Uint8Array;
  // Reports whether this process still holds the database lease. A lease is a claim on a
  // database session, so a session that is replaced takes the claim with it, and an engine
  // that has lost it may be sharing rounds with the instance that took it. Readiness asks.
  readonly isLeaseHeld?: () => Promise<boolean>;
}

export interface SeedChainLike {
  readonly depth: number;
  get(index: number): Uint8Array;
}

export interface EngineSnapshot {
  readonly round: PublicRoundState;
  readonly bankroll: BankrollState;
  readonly recentBets: readonly LiveBet[];
  readonly serverTime: number;
  readonly serverMessage?: ServerMessage;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterMs: number;
}
