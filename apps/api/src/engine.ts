import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import {
  bytesToHex,
  curveMultiplier,
  equalBytes,
  crashTimeMs,
  deriveCrash,
  hexToBytes,
  MAX_MULTIPLIER,
  payoutLamports,
  seedCommitment,
  tickMultiplierUpperBound,
  type BankrollState,
  type CashoutRequest,
  type LiveBet,
  type ServerMessage,
  type TickMessage,
  type TickState
} from "@crash/shared";

import { decodeBase58, verifyCashoutSignature } from "./protocol.js";
import { toBankrollState, toLiveBet, toRoundState } from "./persistence.js";
import type {
  ChainSyncState,
  OperationalStatus,
  BetRecord,
  ChainBankrollState,
  ChainBetPlacedEvent,
  ChainBetState,
  ChainConfirmation,
  ChainLifecycleEvent,
  ChainRoundState,
  Clock,
  EngineOptions,
  EngineSnapshot,
  LoggerLike,
  PublicRoundState,
  RoundRecord,
  Scheduler,
  SeedChainLike,
  SettlementPersistenceResult,
  TimerHandle
} from "./types.js";

export type EnginePhase =
  | "stopped"
  | "starting"
  | "running"
  | "countdown"
  | "active"
  | "crashed"
  | "settling"
  | "error"
  | "stopping";

export interface MockBetInput {
  readonly roundId?: number;
  readonly player: string;
  readonly amountLamports: bigint;
}

export interface CashoutSuccess {
  readonly ok: true;
  readonly bet: BetRecord;
}

export interface CashoutFailure {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export type CashoutResult = CashoutSuccess | CashoutFailure;

export interface EngineMessageListener {
  (message: ServerMessage): void;
}

interface AutoCashoutTarget {
  readonly bet: BetRecord;
  readonly autoCashout: number;
}

const AUTO_CASHOUT_RETRY_BASE_MS = 250;
const PRE_CRASH_CASHOUT_ATTEMPTS = 3;

const UNPAID_AUTOCASHOUT_HISTORY = 500;

type UnpaidAutoCashout = {
  readonly roundId: number;
  readonly player: string;
  readonly betId: string;
  readonly target: AutoCashoutTarget;
  writtenOff: boolean;
  lastError?: string;
};
const VOID_ROUND_GRACE_MS = 3_600_000;
const PRE_CRASH_CASHOUT_PASSES = 3;
const POST_CRASH_CASHOUT_PASSES = 3;
// A page, not a window. The sweep pages until the round's bets are exhausted, because the
// bets it cannot see are the ones it will never pay: it has already recorded what it found
// and moved on, and an owed bet that fell outside a fixed limit is a player who is owed
// money and never told so.
const POST_CRASH_CASHOUT_BET_SCAN = 512;
// 512 a page, 64 pages, so about 32k bets in a round is where the read gives up and says so
// rather than quietly stopping. A round cannot realistically hold more, and the point of
// the bound is that running out of it is visible.
const MAX_BET_READ_PAGES = 64;
// Bets held while the engine is between rounds, or working a different one. A round cannot
// plausibly hold more than this, and the bound exists so a stream for a round nobody has
// adopted cannot grow without limit.
const MAX_PENDING_BET_EVENTS = 10_000;
const POST_CRASH_CASHOUT_POLL_MS = 500;
// bounded as well as timed, because this runs while the round is open for settlement and every
// later round waits behind it. At 500ms with a chain read each time, twenty polls is ten
// seconds of the deadline spent on about forty requests, which a rate limited endpoint can
// actually answer. The bound is normally satisfied on the first check, since the round
// crashed at the multiplier the target sits at or below.
const POST_CRASH_CASHOUT_MAX_POLLS = 20;
const PAUSED_RECHECK_MS = 5_000;
const AUTO_CASHOUT_RETRY_MAX_MS = 30_000;

export class EngineError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = "EngineError";
    this.code = code;
  }
}

let activeEngine: CrashEngine | undefined;

export class CrashEngine {
  private readonly config: EngineOptions["config"];
  private readonly gateway: EngineOptions["gateway"];
  private readonly persistence: EngineOptions["persistence"];
  private readonly replay: EngineOptions["replay"];
  private readonly isLeaseHeld: (() => Promise<boolean>) | undefined;
  private readonly seedChain: SeedChainLike;
  private readonly clock: Clock;
  private readonly scheduler: Scheduler;
  private readonly logger: LoggerLike;
  private readonly uuid: () => string;
  private readonly randomClientSeed: (() => Uint8Array) | undefined;
  private readonly listeners = new Set<EngineMessageListener>();
  private readonly pendingTasks = new Set<Promise<void>>();
  private readonly manualCashoutTasks = new Set<Promise<void>>();
  private readonly autoCashoutTasks = new Set<Promise<void>>();
  private readonly settlementTasks = new Set<Promise<void>>();
  private readonly autoCashoutQueues = new Map<number, Map<string, AutoCashoutTarget>>();
  // Cashouts the pre-crash drain could not pay. Finalizing the round makes them
  // impossible on chain, so they are tracked until they are paid or written off
  // and are surfaced in the operational status rather than only in a log line.
  private readonly unpaidAutoCashouts = new Map<string, UnpaidAutoCashout>();
  private readonly lastAutoCashoutError = new Map<string, string>();
  private crashDrainHoldUntil: number | undefined;
  private crashDrainRetryHandle: ReturnType<Scheduler["setTimeout"]> | undefined;
  private crashDrainScheduled = false;
  private betPollHandle: TimerHandle | undefined;
  private readonly autoCashoutAttempted = new Set<string>();
  private readonly autoCashoutRetryAt = new Map<string, number>();
  private readonly autoCashoutAttempts = new Map<string, number>();
  private readonly settlementInFlight = new Set<string>();
  private readonly knownBetIds = new Map<number, Set<string>>();
  private readonly pendingBetIntakes = new Map<string, Set<Promise<void>>>();
  private readonly pendingBetEvents: ChainBetPlacedEvent[] = [];
  private phase: EnginePhase = "stopped";
  // Timers are a set rather than a single handle. Every callback is guarded on the engine
  // phase, so one that fires late is a no-op, while a single slot meant that scheduling
  // anything while a timer was already pending silently dropped the first: the crash drain
  // retry and the active tick contend for it, and one of them would vanish without a trace.
  private readonly timers = new Set<TimerHandle>();
  private stateQueue: Promise<void> = Promise.resolve();
  private manualCashoutQueue: Promise<void> = Promise.resolve();
  private unsubscribeGateway: (() => void) | undefined;
  private nextRoundId = 0;
  // the round this engine is in the middle of putting on chain, if any. The chain
  // legitimately runs ahead of the round the engine has adopted while a round is being
  // started, and that is not a round stranded by a crash.
  private pendingRoundId: number | undefined;
  private pausedRecheckScheduled = false;
  private round: RoundRecord | undefined;
  private serverSeed: Uint8Array | undefined;
  private clientSeed: Uint8Array | undefined;
  private outcomeDigest: Uint8Array | undefined;
  private crashElapsedMs = 0;
  private activeStartMonotonic = 0;
  private bankroll: BankrollState = toBankrollState(undefined);
  private houseEdgeBps: number;
  private servicesClosed = false;

  public constructor(options: EngineOptions) {
    this.config = options.config;
    this.gateway = options.gateway;
    this.persistence = options.persistence;
    this.replay = options.replay;
    this.isLeaseHeld = options.isLeaseHeld;
    this.seedChain = options.seedChain;
    this.clock = options.clock ?? {
      now: () => Date.now(),
      monotonicNow: () => performance.now()
    };
    this.scheduler = options.scheduler ?? {
      setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimeout: (handle) => {
        clearTimeout(handle as NodeJS.Timeout);
      }
    };
    this.logger = options.logger ?? silentLogger;
    this.uuid = options.uuid ?? defaultUuid;
    this.randomClientSeed = options.randomClientSeed;
    this.houseEdgeBps = options.config.HOUSE_EDGE_BPS;
  }

  public get currentPhase(): EnginePhase {
    return this.phase;
  }

  public get currentRound(): RoundRecord | undefined {
    return this.round === undefined ? undefined : { ...this.round };
  }

  public get currentRoundState(): PublicRoundState | undefined {
    return this.round === undefined ? undefined : toRoundState(this.round);
  }

  public get currentBankroll(): BankrollState {
    return this.bankroll;
  }

  public subscribe(listener: EngineMessageListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public async start(): Promise<void> {
    if (this.phase !== "stopped") {
      throw new EngineError("ENGINE_RUNNING", "Crash engine is already started");
    }
    if (activeEngine !== undefined && activeEngine !== this) {
      throw new EngineError("ENGINE_SINGLETON", "A crash engine is already running in this process");
    }
    activeEngine = this;
    this.phase = "starting";
    try {
      await this.persistence.initialize();
      await this.replay.initialize();
      await this.gateway.initialize();
      this.unsubscribeGateway = this.gateway.subscribe((event) => {
        if (event.kind === "bet_placed") {
          this.enqueueBetEvent(event);
        } else {
          this.track(this.recordGatewayEvent(event));
        }
      });
      const bankrollState = await this.readBankrollState();
      this.houseEdgeBps = bankrollState.houseEdgeBps;
      const latest = await this.persistence.getCurrentRound();
      const latestId = await this.persistence.getLatestRoundId();
      const persistedNextRoundId = latestId === undefined ? 0 : nextSafeRoundId(latestId);
      this.assertChainRoundCursor(bankrollState, persistedNextRoundId, latest);
      const voidedRound =
        latest !== undefined && latest.status !== "settled"
          ? await this.adoptVoidedRound(latest)
          : undefined;
      if (voidedRound !== undefined) {
        this.nextRoundId = nextSafeRoundId(voidedRound.roundId);
        this.phase = "running";
        await this.prepareRound();
      } else if (latest !== undefined && latest.status !== "settled") {
        await this.backfillRoundEvents(latest.roundId);
        await this.restoreRound(latest);
      } else {
        this.nextRoundId = persistedNextRoundId;
        this.phase = "running";
        await this.prepareRound();
      }
      this.drainPendingBetEvents();
    } catch (error) {
      this.phase = "stopped";
      this.unsubscribeGateway?.();
      this.unsubscribeGateway = undefined;
      if (activeEngine === this) {
        activeEngine = undefined;
      }
      throw error;
    }
  }

  public async stop(): Promise<void> {
    if (this.phase === "stopped") {
      return;
    }
    this.phase = "stopping";
    this.clearBetPoll();
    this.clearTimer();
    await this.stateQueue;
    await this.manualCashoutQueue;
    while (
      this.pendingTasks.size > 0 ||
      this.manualCashoutTasks.size > 0 ||
      this.autoCashoutTasks.size > 0
    ) {
      await Promise.allSettled([
        ...this.pendingTasks,
        ...this.manualCashoutTasks,
        ...this.autoCashoutTasks
      ]);
      await this.manualCashoutQueue;
      await this.stateQueue;
    }
    this.unsubscribeGateway?.();
    this.unsubscribeGateway = undefined;
    this.listeners.clear();
    this.phase = "stopped";
    if (activeEngine === this) {
      activeEngine = undefined;
    }
  }

  public async close(): Promise<void> {
    if (this.servicesClosed) {
      return;
    }
    await this.stop();
    await Promise.allSettled([
      this.gateway.close(),
      this.persistence.close(),
      this.replay.close()
    ]);
    this.servicesClosed = true;
  }

  public async getSnapshot(): Promise<EngineSnapshot> {
    const round = this.requireRoundState();
    const recentBets = await this.persistence.listBets(round.roundId, 50);
    return {
      round,
      bankroll: this.bankroll,
      recentBets: recentBets.map(toLiveBet),
      serverTime: this.serverTime()
    };
  }

  public async getBankrollState(): Promise<BankrollState> {
    const state = await this.readBankrollState();
    this.houseEdgeBps = state.houseEdgeBps;
    return state.bankroll;
  }

  public async placeMockBet(input: MockBetInput): Promise<LiveBet> {
    return this.enqueueOperation(() => this.placeMockBetNow(input));
  }

  private async placeMockBetNow(input: MockBetInput): Promise<LiveBet> {
    if (this.config.CHAIN_MODE !== "mock" || this.gateway.mode !== "mock") {
      throw new EngineError("MOCK_ONLY", "Mock bets are only available in mock mode");
    }
    if (input.amountLamports <= 0n) {
      throw new EngineError("INVALID_AMOUNT", "Bet amount must be a positive integer");
    }
    const playerKey = decodeBase58(input.player);
    if (playerKey === undefined || playerKey.length !== 32) {
      throw new EngineError("INVALID_PLAYER", "Player must be a valid Solana public key");
    }
    const round = this.requireRound();
    const elapsedMs = this.elapsedMs();
    if (
      (input.roundId !== undefined && input.roundId !== round.roundId) ||
      round.status !== "active" ||
      elapsedMs >= this.crashElapsedMs ||
      this.crashReached(round) ||
      (this.config.BET_WINDOW_MS > 0 && elapsedMs > this.config.BET_WINDOW_MS)
    ) {
      throw new EngineError("ROUND_CLOSED", "The round is not accepting bets");
    }
    const createdAt = this.clock.now();
    const bet: BetRecord = {
      id: this.uuid(),
      roundId: round.roundId,
      player: input.player,
      playerLabel: playerLabel(input.player),
      amount: input.amountLamports,
      claimed: false,
      createdAt,
      updatedAt: createdAt
    };
    await this.persistence.createBet(bet);
    this.markKnownBet(bet.id, bet.roundId);
    const currentRound = this.requireRound();
    if (currentRound.roundId !== round.roundId || currentRound.status !== "active") {
      throw new EngineError("ROUND_CHANGED", "Round changed before bet acceptance completed");
    }
    const updatedRound: RoundRecord = {
      ...currentRound,
      totalWagered: currentRound.totalWagered + bet.amount,
      totalBets: currentRound.totalBets + 1,
      updatedAt: createdAt
    };
    await this.persistence.updateRound(updatedRound);
    this.round = updatedRound;
    this.publish({ type: "bet", bet: toLiveBet(bet) });
    return toLiveBet(bet);
  }

  public async processCashout(request: CashoutRequest): Promise<CashoutResult> {
    try {
      return await this.enqueueManualCashout(() =>
        this.trackSettlementTask(() => this.processCashoutNow(request))
      );
    } catch (error) {
      this.logger.error({ error: safeError(error), requestId: request.requestId }, "Cashout processing failed");
      return {
        ok: false,
        code: "CASHOUT_FAILED",
        message: "Cashout could not be processed"
      };
    }
  }

  public serverTime(): number {
    if (
      this.round !== undefined &&
      (this.round.status === "active" || this.round.status === "crashed") &&
      this.round.startAt !== undefined
    ) {
      if (this.round.status === "crashed") {
        return Math.floor(this.round.crashAt ?? this.round.startAt);
      }
      return Math.floor(this.round.startAt + this.elapsedMs());
    }
    return this.clock.now();
  }

  private async tickElapsedMs(roundId: number, fallbackElapsedMs?: number): Promise<number> {
    const local = Math.floor(fallbackElapsedMs ?? this.elapsedMs());
    const timing = await this.gateway.getRoundTiming?.(roundId);
    if (timing === undefined) {
      return local;
    }
    const chainNowMs = await this.gateway.getChainNowMs?.();
    if (chainNowMs === undefined) {
      return local;
    }
    return Math.max(0, Math.floor(chainNowMs - timing.startTimestamp * 1_000));
  }

  public elapsedMs(): number {
    if (this.round?.status !== "active") {
      return this.round?.status === "crashed" ? this.crashElapsedMs : 0;
    }
    return Math.max(0, this.clock.monotonicNow() - this.activeStartMonotonic);
  }

  private async voidableAt(roundId: number): Promise<number | undefined> {
    const round = await this.gateway.getRoundState?.(roundId).catch(() => undefined);
    if (round === undefined) {
      return undefined;
    }
    // The program lets the authority void a round straight away when it was never started
    // or has already crashed and holds no wagers, because neither exposes player funds.
    // Reporting a grace period here would tell an operator to wait out an hour for a round
    // that is already reclaimable, which is the difference between clearing a stall and
    // leaving every later round blocked for the hour.
    const holdsNoWagers = round.totalWagered === 0n;
    if (holdsNoWagers && (round.status === "waiting" || round.status === "crashed")) {
      return 0;
    }
    if (round.status === "settled" || round.status === "voided") {
      return undefined;
    }
    const timing = await this.gateway.getRoundTiming?.(roundId).catch(() => undefined);
    if (timing === undefined || timing.startTimestamp <= 0) {
      return undefined;
    }
    return timing.startTimestamp + Math.ceil(VOID_ROUND_GRACE_MS / 1_000);
  }

  public async getOperationalStatus(): Promise<OperationalStatus> {
    const state = await this.gateway.getBankrollState();
    const chain = await this.getChainSync(state);
    const problems: string[] = [];
    if (this.phase === "error") {
      problems.push("engine_phase_error");
    }
    // The lease is what stops a second engine settling the same rounds, and it is held on
    // a database session rather than in this process. If that session was replaced the
    // lock is gone while the engine carries on as though it still owns the pool, so the
    // instance that took it may be running the same rounds. That is worth failing readiness
    // over: a second engine here pays players twice.
    if (this.isLeaseHeld !== undefined && !(await this.isLeaseHeld())) {
      problems.push("engine_lease_lost");
    }
    // An engine that has no round of its own is not serving, so a round live on chain is
    // one it has yet to adopt rather than one stranded by a crash. Reporting that as a
    // divergence points an operator at the void tooling for a routine restart, and the
    // void tooling will happily destroy a live round with player funds in it. This is not
    // only the window labelled starting: the engine marks itself running before it has
    // prepared its first round, so it also applies to a fresh instance coming up.
    const ownsNoRound =
      this.round === undefined &&
      this.phase !== "stopped" &&
      this.phase !== "stopping" &&
      this.phase !== "error";
    if (state.bankroll.paused) {
      // the pool takes no bets, no deposits and no new rounds while paused, so this is not a
      // healthy engine with nothing to do. Cashouts and settlement still run, which is
      // deliberate: a pause stops new risk rather than freezing players who are owed.
      problems.push("pool_paused");
    } else if (ownsNoRound) {
      // readiness still has to fail, because funds are in a round nobody is serving yet
      problems.push("engine_starting");
    } else if (!chain.inSync) {
      problems.push("chain_round_diverged");
    }
    if (state.vaultBalanceLamports < state.bankroll.activeProfitReserve) {
      problems.push("vault_below_profit_reserve");
    }
    if (state.bankroll.activeProfitReserve > state.bankroll.totalSolStaked) {
      problems.push("profit_reserve_exceeds_stake");
    }
    // A cashout target that has been reached while the round is still running is
    // normal: the payout waits for the crash so the outcome cannot be front-run.
    // Only once the round has crashed is an unpaid cashout a real fault, and
    // treating the normal case as a problem would keep the service permanently
    // out of rotation for every round that has a live auto-cashout bet.
    const settlementDue = this.round?.status === "crashed";
    if (settlementDue && this.pendingDueCashouts() > 0) {
      problems.push("due_cashouts_pending");
    }
    // Only a cashout that is still being retried means the engine can act on it.
    // Once the round is finalized the payout is gone for good, and leaving that in
    // the readiness set would take the service out of rotation permanently over an
    // event that can never be retried. It stays visible as writtenOffCashouts.
    if (this.pendingUnpaidAutoCashoutCount() > 0) {
      problems.push("unpaid_cashouts");
    }
    return {
      phase: this.phase,
      roundId: this.round?.roundId,
      roundStatus: this.round?.status,
      chain,
      bankroll: state.bankroll,
      vaultBalanceLamports: state.vaultBalanceLamports,
      dueCashouts: this.pendingDueCashouts() + this.pendingUnpaidAutoCashoutCount(),
      writtenOffCashouts: this.writtenOffAutoCashoutCount(),
      unpaidCashouts: [...this.unpaidAutoCashouts.values()].map((entry) => ({
        roundId: entry.roundId,
        player: entry.player,
        betId: entry.betId,
        writtenOff: entry.writtenOff,
        ...(entry.lastError === undefined ? {} : { lastError: entry.lastError })
      })),
      queuedWithdrawals: state.bankroll.queuedWithdrawals,
      unbondingSeconds: state.bankroll.unbondingSeconds ?? null,
      seedChainDepth: this.seedChain.depth,
      serverTime: this.serverTime(),
      problems
    };
  }

  private pendingUnpaidAutoCashoutCount(): number {
    let pending = 0;
    for (const entry of this.unpaidAutoCashouts.values()) {
      if (!entry.writtenOff) {
        pending += 1;
      }
    }
    return pending;
  }

  private writtenOffAutoCashoutCount(): number {
    let writtenOff = 0;
    for (const entry of this.unpaidAutoCashouts.values()) {
      if (entry.writtenOff) {
        writtenOff += 1;
      }
    }
    return writtenOff;
  }

  // written off entries exist for reporting only, so the map is bounded and drops
  // the oldest ones rather than growing for the lifetime of the process
  private recordUnpaidAutoCashout(entry: UnpaidAutoCashout): void {
    this.unpaidAutoCashouts.set(entry.betId, entry);
    while (this.unpaidAutoCashouts.size > UNPAID_AUTOCASHOUT_HISTORY) {
      const oldest = this.unpaidAutoCashouts.keys().next();
      if (oldest.done === true) {
        break;
      }
      this.unpaidAutoCashouts.delete(oldest.value);
    }
  }

  private pendingDueCashouts(): number {
    const payable = this.payableMultiplier();
    if (payable <= 0) {
      return 0;
    }
    let pending = 0;
    for (const queue of this.autoCashoutQueues.values()) {
      for (const target of queue.values()) {
        if (target.autoCashout <= payable && target.bet.cashedOutMultiplier === undefined) {
          pending += 1;
        }
      }
    }
    return pending;
  }

  private payableMultiplier(): number {
    const round = this.round;
    if (round === undefined || round.status === "waiting" || round.status === "countdown") {
      return 0;
    }
    if (round.status === "crashed" || round.status === "settled") {
      return round.crashMultiplier ?? 100;
    }
    const ceiling = round.crashMultiplier ?? MAX_MULTIPLIER;
    return Math.min(ceiling, Math.floor(curveMultiplier(this.elapsedMs())));
  }

  public async getChainSync(
    known?: ChainBankrollState
  ): Promise<ChainSyncState> {
    // A caller that has already read the bankroll can pass it in. Reading it twice made the
    // sync view and the operational view describe two different moments on chain, and an
    // operator reading both would see a pool that disagreed with itself.
    const state = known ?? await this.gateway.getBankrollState();
    const round = this.round;
    // A round the engine is in the middle of putting on chain is expected to be on chain
    // before the engine has adopted it. Treating that as an unowned round reports a
    // stranded round on every single round transition, and the answer an operator reaches
    // for is to void a live round that has player funds in it.
    const chainRoundIsBeingAdopted =
      this.pendingRoundId !== undefined && state.activeRoundId === this.pendingRoundId;
    const chainHoldsUnownedRound =
      state.hasActiveRound &&
      !chainRoundIsBeingAdopted &&
      (round === undefined || round.status === "settled" || state.activeRoundId !== round.roundId);
    const ownsCurrentRound =
      round !== undefined &&
      round.status !== "settled" &&
      state.hasActiveRound &&
      state.activeRoundId === round.roundId;
    const voidableAt = state.hasActiveRound && !ownsCurrentRound
      ? await this.voidableAt(state.activeRoundId)
      : undefined;
    return {
      nextRoundId: state.nextRoundId,
      activeRoundId: state.activeRoundId,
      hasActiveRound: state.hasActiveRound,
      localRoundId: round?.roundId,
      localRoundStatus: round?.status,
      inSync: !chainHoldsUnownedRound && state.nextRoundId >= this.nextRoundId,
      recoverable: chainHoldsUnownedRound,
      ...(voidableAt === undefined ? {} : { voidableAt })
    };
  }

  public getTickState(): TickState {
    const round = this.requireRound();
    const crashed = round.status === "crashed" || this.crashReached(round);
    const elapsedMs = crashed ? this.crashElapsedMs : this.elapsedMs();
    const multiplier = round.crashMultiplier === undefined
      ? 100
      : crashed
        ? round.crashMultiplier
        : Math.min(round.crashMultiplier, Math.floor(curveMultiplier(elapsedMs)));
    return {
      roundId: round.roundId,
      status: crashed ? "crashed" : "active",
      elapsedMs: Math.floor(elapsedMs),
      multiplier: Math.max(100, multiplier),
      serverTime: this.serverTime(),
      bets: round.totalBets,
      totalWagered: round.totalWagered
    };
  }

  private async reconcileChainRound(
    roundId: number,
    operation: () => Promise<ChainConfirmation>,
    isComplete: (state: ChainRoundState) => boolean
  ): Promise<ChainConfirmation> {
    try {
      return await operation();
    } catch (error) {
      if (this.gateway.getRoundState === undefined) {
        throw error;
      }
      let state: ChainRoundState | undefined;
      try {
        state = await this.gateway.getRoundState(roundId);
      } catch {
        throw error;
      }
      if (state === undefined || !isComplete(state)) {
        throw error;
      }
      return { confirmed: true };
    }
  }

  private async verifyChainCrashMultiplier(
    roundId: number,
    expected: number
  ): Promise<void> {
    if (this.gateway.getRoundState === undefined) {
      return;
    }
    const state = await this.gateway.getRoundState(roundId);
    if (state === undefined || state.crashMultiplier === undefined) {
      return;
    }
    if (state.crashMultiplier !== expected) {
      this.logger.error(
        { roundId, expected, actual: state.crashMultiplier },
        "Chain crash multiplier disagrees with the derived outcome"
      );
      throw new Error(
        `Round ${roundId} crash multiplier mismatch: chain ${state.crashMultiplier} vs derived ${expected}`
      );
    }
  }

  private async ensureChainRoundTiming(roundId: number): Promise<void> {
    const gateway = this.gateway;
    if (gateway.getRoundTiming === undefined || gateway.initializeRoundTiming === undefined) {
      return;
    }
    const existing = await gateway.getRoundTiming(roundId);
    if (existing !== undefined) {
      return;
    }
    this.logger.warn(
      { roundId },
      "Round timing account is missing; repairing so cashouts stay provable"
    );
    try {
      await gateway.initializeRoundTiming(roundId);
    } catch (error) {
      const raced = await gateway.getRoundTiming(roundId);
      if (raced === undefined) {
        throw error;
      }
      this.logger.info(
        { roundId, startTimestamp: raced.startTimestamp },
        "Round timing account was repaired concurrently"
      );
      return;
    }
    const repaired = await gateway.getRoundTiming(roundId);
    if (repaired === undefined) {
      throw new Error(
        `Round ${roundId} timing account is still missing after repair`
      );
    }
    this.logger.info(
      { roundId, startTimestamp: repaired.startTimestamp },
      "Round timing account repaired"
    );
  }

  private async adoptVoidedRound(round: RoundRecord): Promise<RoundRecord | undefined> {
    const state = await this.gateway.getRoundState?.(round.roundId);
    if (state?.status !== "voided") {
      return undefined;
    }
    this.logger.error(
      { roundId: round.roundId },
      "Round was voided on chain by the authority; it can no longer be settled and its pending payouts were not paid"
    );
    const voided: RoundRecord = {
      ...round,
      status: "settled",
      totalPayout: 0n,
      updatedAt: this.clock.now(),
      ...(state.revealedSeed === undefined
        ? {}
        : { revealedSeed: bytesToHex(state.revealedSeed) })
    };
    await this.persistence.updateRound(voided);
    this.round = voided;
    this.publishRound();
    return voided;
  }

  private async restoreRound(round: RoundRecord): Promise<void> {
    const serverSeed = Uint8Array.from(this.seedChain.get(round.roundId));
    const clientSeed = hexToBytes(round.clientSeed);
    if (clientSeed.length !== 32) {
      throw new Error(`Round ${round.roundId} has an invalid client seed`);
    }
    const clientCommitment = await seedCommitment(clientSeed);
    if (bytesToHex(clientCommitment) !== round.clientCommitment.toLowerCase()) {
      throw new Error(`Round ${round.roundId} client commitment does not verify`);
    }
    const commitment = await seedCommitment(serverSeed);
    if (bytesToHex(commitment) !== round.commitment.toLowerCase()) {
      throw new Error(`Round ${round.roundId} seed commitment does not verify`);
    }
    const derivation = await deriveCrash({
      serverSeed,
      clientSeed,
      roundId: round.roundId,
      houseEdgeBps: round.houseEdgeBps
    });
    this.serverSeed = serverSeed;
    this.clientSeed = clientSeed;
    this.outcomeDigest = Uint8Array.from(derivation.digest);
    this.crashElapsedMs = crashTimeMs(derivation.crashMultiplier);
    this.assertRoundDuration(this.crashElapsedMs, round.roundId);
    this.nextRoundId = nextSafeRoundId(round.roundId);
    this.round = {
      ...round,
      crashMultiplier: derivation.crashMultiplier
    };
    this.phase = "running";

    if (round.status === "waiting" || round.status === "countdown") {
      const startAt = round.startAt ?? this.clock.now() + this.config.COUNTDOWN_MS;
      this.round = { ...this.round, status: "countdown", startAt };
      await this.persistence.updateRound(this.round);
      this.publishRound();
      await this.persistEphemeralRound();
      await this.restoreAutoCashouts(round.roundId);
      const remaining = Math.max(0, startAt - this.clock.now());
      this.schedule(remaining, () => {
        this.queueStateTask(() => this.activateRound());
      });
      return;
    }

    if (round.status === "active") {
      const startAt = round.startAt ?? this.clock.now();
      const elapsed = Math.max(0, this.clock.now() - startAt);
      this.round = {
        ...this.round,
        status: "active",
        startAt,
        crashAt: startAt + this.crashElapsedMs
      };
      this.activeStartMonotonic = this.clock.monotonicNow() - elapsed;
      await this.persistence.updateRound(this.round);
      this.publishRound();
      await this.persistEphemeralRound();
      await this.ensureChainRoundTiming(round.roundId);
      await this.restoreAutoCashouts(round.roundId);
      this.scheduleActiveTick();
      return;
    }

    if (round.status === "crashed") {
      this.phase = "crashed";
      this.schedule(0, () => {
        this.queueStateTask(() => this.settleRound());
      });
    }
  }

  private async prepareRound(): Promise<void> {
    if (this.phase === "stopping" || this.phase === "stopped") {
      return;
    }
    const roundId = this.nextRoundId;
    this.pendingRoundId = roundId;
    try {
      await this.prepareRoundFromSeed(roundId);
    } finally {
      this.pendingRoundId = undefined;
    }
  }

  private async prepareRoundFromSeed(roundId: number): Promise<void> {
    const serverSeed = Uint8Array.from(this.seedChain.get(roundId));
    const clientSeed = Uint8Array.from(
      this.randomClientSeed === undefined
        ? await this.gateway.getClientSeed(roundId)
        : this.randomClientSeed()
    );
    if (clientSeed.length !== 32) {
      throw new Error("Client seed must contain 32 bytes");
    }
    const commitment = await seedCommitment(serverSeed);
    const clientCommitment = await seedCommitment(clientSeed);
    const derivation = await deriveCrash({
      serverSeed,
      clientSeed,
      roundId,
      houseEdgeBps: this.houseEdgeBps
    });
    const crashElapsedMs = crashTimeMs(derivation.crashMultiplier);
    this.assertRoundDuration(crashElapsedMs, roundId);

    await this.reconcileChainRound(
      roundId,
      () => this.gateway.commitSeed({
        roundId,
        commitment,
        clientCommitment,
        clientSeed,
        crashMultiplier: derivation.crashMultiplier,
        houseEdgeBps: this.houseEdgeBps
      }),
      (state) =>
        equalBytes(state.serverHashCommit, commitment) &&
        equalBytes(state.clientSeedCommit, clientCommitment)
    );

    const createdAt = this.clock.now();
    const startAt = createdAt + this.config.COUNTDOWN_MS;
    const countdownRound: RoundRecord = {
      roundId,
      status: "countdown",
      commitment: bytesToHex(commitment),
      clientCommitment: bytesToHex(clientCommitment),
      clientSeed: bytesToHex(clientSeed),
      houseEdgeBps: this.houseEdgeBps,
      crashMultiplier: derivation.crashMultiplier,
      startAt,
      crashAt: startAt + crashElapsedMs,
      createdAt,
      updatedAt: createdAt,
      totalWagered: 0n,
      totalPayout: 0n,
      totalBets: 0
    };
    await this.persistence.createRound(countdownRound, `round:${roundId}:created`);
    this.serverSeed = serverSeed;
    this.clientSeed = clientSeed;
    this.outcomeDigest = Uint8Array.from(derivation.digest);
    this.crashElapsedMs = crashElapsedMs;
    this.round = countdownRound;
    this.nextRoundId = nextSafeRoundId(roundId);
    this.phase = "countdown";
    this.drainPendingBetEvents();
    this.publishRound();
    await this.persistEphemeralRound();
    this.schedule(Math.max(0, startAt - this.clock.now()), () => {
      this.queueStateTask(() => this.activateRound());
    });
  }

  private async activateRound(): Promise<void> {
    if (this.phase !== "countdown" || this.round === undefined) {
      return;
    }
    const countdownRound = this.round;
    const requestedStartAt = this.clock.now();
    const requestedCrashAt = requestedStartAt + this.crashElapsedMs;
    const clientSeed = this.clientSeed ?? hexToBytes(countdownRound.clientSeed);
    await this.reconcileChainRound(
      countdownRound.roundId,
      () => this.gateway.startRound({
        roundId: countdownRound.roundId,
        clientSeed,
        startAt: requestedStartAt,
        crashAt: requestedCrashAt
      }),
      (state) => state.status !== "waiting" && equalBytes(state.clientSeed, clientSeed)
    );
    const startAt = this.clock.now();
    const crashAt = startAt + this.crashElapsedMs;
    this.activeStartMonotonic = this.clock.monotonicNow();
    this.round = {
      ...countdownRound,
      status: "active",
      startAt,
      crashAt,
      updatedAt: startAt
    };
    await this.persistence.updateRound(this.round);
    this.phase = "active";
    this.publishRound();
    await this.persistEphemeralRound();
    await this.ensureChainRoundTiming(countdownRound.roundId);
    if (this.crashElapsedMs <= 0) {
      this.schedule(0, () => {
        this.queueStateTask(async () => {
          void this.crashWithSettlementDrain();
        });
      });
      return;
    }
    this.scheduleActiveTick();
  }

  private scheduleCrashDrainRetry(): void {
    if (this.crashDrainRetryHandle !== undefined) {
      return;
    }
    this.crashDrainRetryHandle = this.scheduler.setTimeout(() => {
      this.crashDrainRetryHandle = undefined;
      void this.crashWithSettlementDrain();
    }, this.config.CRASH_DRAIN_RETRY_MS);
  }

  private clearCrashDrainRetry(): void {
    if (this.crashDrainRetryHandle !== undefined) {
      this.scheduler.clearTimeout(this.crashDrainRetryHandle);
      this.crashDrainRetryHandle = undefined;
    }
  }

  private scheduleActiveTick(): void {
    if (this.phase !== "active" || this.round === undefined) {
      return;
    }
    const elapsed = this.elapsedMs();
    if (elapsed >= this.crashElapsedMs || this.crashReached(this.round)) {
      this.schedule(0, () => {
        this.queueStateTask(async () => {
          void this.crashWithSettlementDrain();
        });
      });
      return;
    }
    const delay = Math.min(this.config.ROUND_TICK_MS, this.crashElapsedMs - elapsed);
    this.schedule(delay, () => {
      this.queueStateTask(() => this.emitActiveTick());
    });
  }

  private async emitActiveTick(): Promise<void> {
    if (this.phase !== "active" || this.round === undefined) {
      return;
    }
    if (this.elapsedMs() >= this.crashElapsedMs || this.crashReached(this.round)) {
      void this.crashWithSettlementDrain();
      return;
    }
    const tick = this.getTickState();
    const message: TickMessage = { type: "tick", tick };
    this.publish(message);
    await this.triggerAutoCashouts(tick);
    this.scheduleBetPoll(tick.roundId);
    this.scheduleActiveTick();
  }

  private async crashWithSettlementDrain(): Promise<void> {
    const round = this.round;
    if (this.crashDrainScheduled) {
      await this.stateQueue;
      return;
    }
    if (round === undefined) {
      await this.enqueueStateOperation(() => this.crashRound());
      return;
    }
    this.crashDrainScheduled = true;
    const roundId = round.roundId;
    const crashMultiplier = round.crashMultiplier ?? 100;
    this.crashDrainHoldUntil ??= this.clock.now() + this.config.CRASH_DRAIN_MAX_HOLD_MS;
    const task = (async (): Promise<void> => {
      // A bet can land on chain in the same instant the crash fires. Once the round is
      // no longer active the program refuses to pay it, so a bet the engine has not
      // seen yet is money the player silently loses. Take one final look and let any
      // intake it started finish before deciding to crash.
      await this.enqueueStateOperation(() => this.backfillRoundEvents(roundId));
      await this.waitForBetIntakes();
      await this.settleDueAutoCashoutsBeforeCrash(roundId, crashMultiplier);
      // The program only pays a cashout while the round is active, and the payout
      // bound grows with chain time, so waiting can only help a player who is owed
      // money. Hold the crash briefly rather than forfeiting the payout, but never
      // hold it forever: a round that cannot resolve blocks every later round.
      if (
        this.pendingDueCashouts() > 0 &&
        this.clock.now() < (this.crashDrainHoldUntil ?? 0)
      ) {
        this.scheduleCrashDrainRetry();
        this.scheduleBetPoll(roundId);
        return;
      }
      this.clearCrashDrainRetry();
      await this.enqueueStateOperation(() => this.crashRound());
    })().finally(() => {
      this.crashDrainScheduled = false;
    });
    this.track(task);
    await task;
  }

  private async settleDueAutoCashoutsBeforeCrash(
    roundId: number,
    crashMultiplier: number
  ): Promise<void> {
    const deadline = this.clock.now() + this.config.PRE_CRASH_CASHOUT_DEADLINE_MS;
    const unpaid = new Set<string>();
    for (let pass = 1; pass <= PRE_CRASH_CASHOUT_PASSES; pass += 1) {
      const queue = this.autoCashoutQueues.get(roundId);
      const due = queue === undefined
        ? []
        : [...queue.values()].filter(
          (target) =>
            target.autoCashout <= crashMultiplier &&
            target.bet.cashedOutMultiplier === undefined &&
            !unpaid.has(target.bet.id)
        );
      if (due.length === 0) {
        break;
      }
      for (const target of due) {
        if (this.clock.now() >= deadline) {
          unpaid.add(target.bet.id);
          continue;
        }
        const settled = await this.settleDueAutoCashout(target, deadline);
        if (!settled) {
          unpaid.add(target.bet.id);
        }
      }
      if (this.clock.now() >= deadline) {
        break;
      }
    }
    if (unpaid.size > 0) {
      for (const betId of unpaid) {
        const queue = this.autoCashoutQueues.get(roundId);
        const target = queue === undefined
          ? undefined
          : [...queue.values()].find((candidate) => candidate.bet.id === betId);
        if (target !== undefined) {
          this.recordUnpaidAutoCashout({
            roundId,
            player: target.bet.player,
            betId,
            target,
            writtenOff: false,
            ...(this.lastAutoCashoutError.get(betId) === undefined
              ? {}
              : { lastError: this.lastAutoCashoutError.get(betId) })
          });
        }
      }
      // finalize_round pays nothing back to players, and the program only accepts a
      // cashout while the round is active, so a target that is still unpaid once the
      // round crashes is money the player will never receive. Keep it visible.
      this.logger.error(
        { roundId, betIds: [...unpaid] },
        "auto cashouts were unpaid at the crash; the round can no longer pay them out"
      );
    }
  }

  private async settleDueAutoCashout(
    target: AutoCashoutTarget,
    deadline: number
  ): Promise<boolean> {
    for (let attempt = 1; attempt <= PRE_CRASH_CASHOUT_ATTEMPTS; attempt += 1) {
      if (this.clock.now() >= deadline) {
        return false;
      }
      if (target.bet.cashedOutMultiplier !== undefined) {
        return true;
      }
      if (attempt > 1) {
        const payout = payoutLamports(target.bet.amount, target.autoCashout);
        const adopted = await this.reconcileSettlement(
          target.bet.roundId,
          target.bet,
          target.autoCashout,
          payout
        );
        if (adopted !== undefined) {
          return true;
        }
      }
      const elapsedMs = await this.tickElapsedMs(target.bet.roundId, this.crashElapsedMs);
      if (tickMultiplierUpperBound(elapsedMs) < target.autoCashout) {
        return false;
      }
      try {
        const confirmation = await this.gateway.settleCashout({
          roundId: target.bet.roundId,
          player: target.bet.player,
          betId: target.bet.id,
          multiplier: target.autoCashout,
          elapsedMs,
          amount: target.bet.amount,
          payout: payoutLamports(target.bet.amount, target.autoCashout)
        });
        await this.persistSettlement(
          target.bet.roundId,
          target.bet,
          target.autoCashout,
          payoutLamports(target.bet.amount, target.autoCashout),
          confirmation
        );
        return true;
      } catch (error) {
        const reconciled = await this.reconcileSettlement(
          target.bet.roundId,
          target.bet,
          target.autoCashout,
          payoutLamports(target.bet.amount, target.autoCashout)
        );
        if (reconciled !== undefined) {
          return true;
        }
        const reason = safeError(error).message;
        this.lastAutoCashoutError.set(target.bet.id, reason);
        this.logger.error(
          { error: safeError(error), betId: target.bet.id, attempt },
          "Pre-crash auto cashout attempt failed"
        );
      }
    }
    return false;
  }

  private async crashRound(): Promise<void> {
    if (this.phase !== "active" || this.round === undefined) {
      return;
    }
    this.clearBetPoll();
    this.clearCrashDrainRetry();
    this.crashDrainHoldUntil = undefined;
    const round = this.round;
    const crashAt = round.startAt === undefined
      ? this.clock.now()
      : round.startAt + this.crashElapsedMs;
    this.clearTimer();
    this.round = {
      ...round,
      status: "crashed",
      crashAt,
      updatedAt: this.clock.now()
    };
    this.phase = "crashed";
    this.clearAutoCashoutQueue(round.roundId);
    await this.persistence.updateRound(this.round);
    this.publishRound();
    await this.persistEphemeralRound();
    if (this.outcomeDigest === undefined) {
      throw new Error("Round outcome digest is missing");
    }
    const crashMultiplier = this.round.crashMultiplier ?? 100;
    const outcomeDigest = this.outcomeDigest;
    await this.reconcileChainRound(
      round.roundId,
      () => this.gateway.markCrashed({
        roundId: round.roundId,
        crashAt,
        crashMultiplier,
        outcomeDigest
      }),
      (state) => state.status === "crashed" || state.status === "settled"
    );
    this.schedule(this.config.SETTLEMENT_MS, () => {
      this.queueStateTask(() => this.settleRound());
    });
  }

  private async settleRound(): Promise<void> {
    if (this.phase !== "crashed" || this.round === undefined || this.serverSeed === undefined) {
      return;
    }
    this.phase = "settling";
    const roundId = this.round.roundId;
    this.track(this.finishSettlement(roundId).catch((error: unknown) => {
      this.handleLifecycleError(error);
      throw error;
    }));
  }

  private async finishSettlement(roundId: number): Promise<void> {
    await this.waitForSettlementTasks();
    // A cashout that could not land before the crash can still be paid now, because the
    // program caps a payout after the crash at the outcome instead of refusing it. This
    // is the last moment that is true: finalize pays nothing and closes the round for
    // good, so anything still unpaid at this point is a real loss for the player.
    try {
      // Deliberately not on the state queue. Paying a bet persists its settlement, which
      // re-enters that queue, so running the sweep inside it would wait on a task that
      // cannot start until the sweep returns.
      await this.settleUnpaidAutoCashoutsAfterCrash(roundId);
    } catch (error: unknown) {
      this.logger.error(
        { roundId, reason: error instanceof Error ? error.message : String(error) },
        "the post crash cashout sweep failed, settling the round anyway"
      );
    }
    await this.enqueueStateOperation(() => this.finalizeSettledRound(roundId));
  }

  // Every bet in the round, read a page at a time. A single read with a limit returns the
  // newest bets, and the sweep is looking for whoever is still owed, so anything past the
  // limit is exactly the bet that gets left unpaid with nothing written down. Paging costs
  // a few more round trips on a large round and removes a way to lose a payout silently.
  private async readRoundBets(roundId: number): Promise<readonly BetRecord[]> {
    const collected: BetRecord[] = [];
    for (let page = 0; page < MAX_BET_READ_PAGES; page += 1) {
      const batch = await this.persistence.listBets(
        roundId,
        POST_CRASH_CASHOUT_BET_SCAN,
        page * POST_CRASH_CASHOUT_BET_SCAN
      );
      collected.push(...batch);
      if (batch.length < POST_CRASH_CASHOUT_BET_SCAN) {
        return collected;
      }
    }
    // Bounded because a persistence layer that ignored the offset would otherwise page
    // forever, returning the same full page each time. Stopping here means a round with
    // more bets than the bound can hold may leave an owed bet unread, which is worth
    // logging: silently missing one is the failure this whole read exists to prevent.
    this.logger.error(
      { roundId, read: collected.length },
      "Bets for a round exceeded the read bound; some auto cashouts may be unaccounted for"
    );
    return collected;
  }

  private async settleUnpaidAutoCashoutsAfterCrash(roundId: number): Promise<void> {
    const round = this.round;
    if (
      round === undefined ||
      round.roundId !== roundId ||
      round.status !== "crashed" ||
      this.serverSeed === undefined
    ) {
      return;
    }
    const crashMultiplier = round.crashMultiplier ?? 100;
    // Deliberately real time rather than the injected clock. What this waits for is the
    // program's tick bound reaching a target, and that bound is measured against the
    // chain clock, so a deadline on any other clock either gives up before the chain has
    // caught up or waits for a clock nobody is advancing. On a manual clock the sweep
    // would give up instantly and write off a player the chain would have paid.
    const deadline = Date.now() + this.config.POST_CRASH_CASHOUT_DEADLINE_MS;
    // Who is owed is decided from the chain, not from whatever the event stream happened
    // to deliver. A bet can be on chain while its event is still in flight, and this sweep
    // runs after the pre crash drain has already finished, so an event that lands late
    // would otherwise leave a bet that is unpaid, unrecorded and invisible. The crash
    // path already re-reads the round's events before deciding to crash, and this does the
    // same again here, where it is the last chance to notice a player who is owed.
    const owed = new Map<string, AutoCashoutTarget>();
    for (const bet of await this.readRoundBets(roundId)) {
      if (bet.autoCashout === undefined || bet.cashedOutMultiplier !== undefined) {
        continue;
      }
      // only a target the round actually reached is owed, and the program refuses
      // anything above the outcome, so a target above the crash stays unpaid
      if (bet.autoCashout > crashMultiplier) {
        continue;
      }
      owed.set(bet.id, { bet: { ...bet }, autoCashout: bet.autoCashout });
    }
    for (const target of this.autoCashoutQueues.get(roundId)?.values() ?? []) {
      if (owed.has(target.bet.id) || target.bet.cashedOutMultiplier !== undefined) {
        continue;
      }
      if (target.autoCashout <= crashMultiplier) {
        owed.set(target.bet.id, target);
      }
    }
    // Re-derived on every pass rather than snapshotted once, because a bet whose event
    // arrives while the sweep is already paying someone else is on chain and owed just the
    // same. Re-reading the round's events makes the sweep converge on the real set instead
    // of depending on which events had landed by the time it started.
    const refreshOwed = async (): Promise<Map<string, AutoCashoutTarget>> => {
      await this.backfillRoundEvents(roundId);
      await this.waitForBetIntakes();
      for (const bet of await this.readRoundBets(roundId)) {
        if (bet.autoCashout === undefined || bet.cashedOutMultiplier !== undefined) {
          continue;
        }
        if (bet.autoCashout > crashMultiplier || owed.has(bet.id)) {
          continue;
        }
        owed.set(bet.id, { bet: { ...bet }, autoCashout: bet.autoCashout });
      }
      return owed;
    };
    const remaining = (): AutoCashoutTarget[] =>
      [...owed.values()].filter((target) => target.bet.cashedOutMultiplier === undefined);

    // The program will not pay a target until its tick bound has reached it, and that
    // bound runs on the chain clock. Retrying without waiting for it just repeats a
    // refusal, so wait for the chain to actually get there before trying. Polling the
    // same function the program mirrors avoids inverting the curve, which is off by one
    // at the boundary and would either strand a payout or wait for a multiplier the round
    // never reached.
    const chainDeadline = deadline;
    for (let poll = 1; poll <= POST_CRASH_CASHOUT_MAX_POLLS; poll += 1) {
      if (remaining().length === 0 || Date.now() >= chainDeadline) {
        break;
      }
      const due = remaining();
      const required = due.reduce((highest, target) => Math.max(highest, target.autoCashout), 0);
      const elapsedMs = await this.tickElapsedMs(roundId);
      if (tickMultiplierUpperBound(elapsedMs) >= required) {
        break;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, POST_CRASH_CASHOUT_POLL_MS));
    }

    const attemptDeadline = this.clock.now() + this.config.POST_CRASH_CASHOUT_DEADLINE_MS;
    for (let pass = 1; pass <= POST_CRASH_CASHOUT_PASSES; pass += 1) {
      await refreshOwed();
      const due = remaining();
      if (due.length === 0) {
        return;
      }
      let progressed = false;
      for (const target of due) {
        if (this.clock.now() >= attemptDeadline) {
          return;
        }
        let settled = false;
        try {
          settled = await this.settleDueAutoCashout(target, attemptDeadline);
        } catch (error: unknown) {
          // A payout that cannot be made must not hold the round open. Finalize pays
          // nothing and the pool cannot move on until the round closes, so the sweep
          // records what it could not pay and lets settlement carry on regardless.
          this.lastAutoCashoutError.set(
            target.bet.id,
            error instanceof Error ? error.message : String(error)
          );
        }
        if (!settled) {
          // The sweep works from a stored copy of the bet, which can be behind the chain
          // when the payout landed but the record did not. The chain is the authority on
          // whether a player was paid, so a failure is only recorded as unpaid after the
          // chain has been asked and said no.
          const payout = payoutLamports(target.bet.amount, target.autoCashout);
          const adopted = await this.reconcileSettlement(
            roundId,
            target.bet,
            target.autoCashout,
            payout
          );
          if (adopted !== undefined) {
            settled = true;
            owed.delete(target.bet.id);
          }
        }
        if (settled) {
          progressed = true;
          continue;
        }
        const lastError = this.lastAutoCashoutError.get(target.bet.id);
        this.recordUnpaidAutoCashout({
          roundId,
          player: target.bet.player,
          betId: target.bet.id,
          target,
          writtenOff: false,
          ...(lastError === undefined ? {} : { lastError })
        });
      }
      if (!progressed) {
        return;
      }
    }
  }

  private async finalizeSettledRound(roundId: number): Promise<void> {
    const round = this.round;
    if (
      this.phase !== "settling" ||
      round === undefined ||
      round.roundId !== roundId ||
      round.status !== "crashed" ||
      this.serverSeed === undefined
    ) {
      return;
    }
    if (this.outcomeDigest === undefined) {
      throw new Error("Round outcome digest is missing");
    }
    for (const entry of this.unpaidAutoCashouts.values()) {
      if (entry.roundId === roundId) {
        entry.writtenOff = true;
        this.logger.error(
          { roundId, betId: entry.betId, player: entry.player, reason: entry.lastError },
          "auto cashout is unpaid and the round is being finalized, which forecloses the payout"
        );
      }
    }
    const serverSeed = this.serverSeed;
    const outcomeDigest = this.outcomeDigest;
    await this.reconcileChainRound(
      round.roundId,
      () => this.gateway.finalizeRound({
        roundId: round.roundId,
        revealedSeed: serverSeed,
        commitment: hexToBytes(round.commitment),
        outcomeDigest,
        crashMultiplier: round.crashMultiplier ?? 100
      }),
      (state) => state.status === "settled" &&
        state.revealedSeed !== undefined &&
        equalBytes(state.revealedSeed, serverSeed)
    );
    await this.verifyChainCrashMultiplier(round.roundId, round.crashMultiplier ?? 100);
    const settled: RoundRecord = {
      ...round,
      status: "settled",
      revealedSeed: bytesToHex(serverSeed),
      updatedAt: this.clock.now()
    };
    this.round = settled;
    await this.persistence.updateRound(settled);
    await this.recordProcessedEvent(`round:${round.roundId}:finalized`);
    this.publishRound();
    await this.persistEphemeralRound();
    await this.refreshBankroll(true);
    this.phase = "running";
    if (await this.deferWhilePaused()) {
      return;
    }
    await this.prepareRound();
  }

  private async deferWhilePaused(): Promise<boolean> {
    let paused: boolean;
    try {
      paused = (await this.gateway.getBankrollState()).bankroll.paused;
    } catch (error) {
      // Failing open is deliberate and safe: the program refuses to commit a round on a paused
      // pool, so this costs a rejected transaction rather than a round played while paused. What
      // it must not do is fail quietly, because a pool that is paused and unreadable looks
      // exactly like one that is not paused, and the symptom is an engine repeatedly trying to
      // start rounds that cannot start.
      this.logger?.warn(
        { error: error instanceof Error ? error.message : String(error) },
        "Could not read the pool pause state; proceeding, and the program will refuse a paused pool"
      );
      return false;
    }
    if (!paused) {
      this.pausedRecheckScheduled = false;
      return false;
    }
    if (!this.pausedRecheckScheduled) {
      this.pausedRecheckScheduled = true;
      this.schedule(PAUSED_RECHECK_MS, () => {
        this.queueStateTask(() => this.resumeAfterPause());
      });
    }
    return true;
  }

  private async resumeAfterPause(): Promise<void> {
    this.pausedRecheckScheduled = false;
    if (this.phase !== "running") {
      return;
    }
    if (await this.deferWhilePaused()) {
      return;
    }
    await this.prepareRound();
  }

  private async processCashoutNow(request: CashoutRequest): Promise<CashoutResult> {
    if (!verifyCashoutSignature(
      request,
      this.clock.now(),
      this.config.CASH_OUT_REQUEST_MAX_AGE_MS,
      this.config.CASH_OUT_REQUEST_CLOCK_SKEW_MS
    )) {
      return {
        ok: false,
        code: "INVALID_SIGNATURE",
        message: "Cashout signature is invalid or expired"
      };
    }
    const round = this.round;
    if (round === undefined || round.status !== "active") {
      return { ok: false, code: "ROUND_NOT_ACTIVE", message: "Round is not active" };
    }
    if (request.roundId !== round.roundId) {
      return { ok: false, code: "ROUND_MISMATCH", message: "Round does not match cashout request" };
    }
    let elapsedMs = this.elapsedMs();
    if (elapsedMs >= this.crashElapsedMs || this.crashReached(round)) {
      await this.crashWithSettlementDrain();
      return { ok: false, code: "ROUND_CLOSED", message: "Round has already crashed" };
    }
    const currentMultiplier = Math.floor(curveMultiplier(elapsedMs));
    if (request.multiplier > currentMultiplier) {
      return {
        ok: false,
        code: "MULTIPLIER_EXCEEDED",
        message: "Requested multiplier exceeds the current curve"
      };
    }
    if (round.crashMultiplier !== undefined && request.multiplier > round.crashMultiplier) {
      return {
        ok: false,
        code: "MULTIPLIER_EXCEEDED",
        message: "Requested multiplier exceeds the crash outcome"
      };
    }

    const bet = await this.findOpenBet(round.roundId, request.player);
    if (this.round?.status !== "active" || this.crashReached(this.round)) {
      await this.crashWithSettlementDrain();
      return { ok: false, code: "ROUND_CLOSED", message: "Round is no longer active" };
    }
    if (bet === undefined) {
      return { ok: false, code: "BET_NOT_FOUND", message: "No open bet was found for this player" };
    }
    if (bet.cashedOutMultiplier !== undefined) {
      return { ok: false, code: "BET_ALREADY_SETTLED", message: "Bet is already settled" };
    }
    const autoCashout = await this.gateway.getAutoCashout(round.roundId, request.player);
    if (autoCashout !== undefined) {
      this.retainAutoCashout({
        ...bet,
        autoCashout,
        reservedProfit: bet.reservedProfit
      }, autoCashout);
      if (request.multiplier > autoCashout) {
        return {
          ok: false,
          code: "AUTO_CASHOUT_EXCEEDED",
          message: "Requested multiplier exceeds the on-chain auto cashout"
        };
      }
    }
    if (this.round?.status !== "active") {
      return { ok: false, code: "ROUND_CLOSED", message: "Round is no longer active" };
    }
    elapsedMs = this.elapsedMs();
    if (elapsedMs >= this.crashElapsedMs || this.crashReached(round)) {
      await this.crashWithSettlementDrain();
      return { ok: false, code: "ROUND_CLOSED", message: "Round has already crashed" };
    }

    const settlementKey = this.settlementKey(round.roundId, request.player);
    if (this.settlementInFlight.has(settlementKey) || this.autoCashoutAttempted.has(settlementKey)) {
      return {
        ok: false,
        code: "AUTO_CASHOUT_IN_FLIGHT",
        message: "An automatic cashout is already in flight for this bet"
      };
    }
    this.settlementInFlight.add(settlementKey);
    try {
      const claimed = await this.replay.claim(
        `${request.player}:${request.nonce}`,
        this.config.CASH_OUT_REQUEST_MAX_AGE_MS + this.config.CASH_OUT_REQUEST_CLOCK_SKEW_MS
      );
      if (!claimed) {
        return { ok: false, code: "REPLAY_DETECTED", message: "Cashout nonce was already used" };
      }
      if (this.round?.status !== "active" || this.crashReached(this.round)) {
        return { ok: false, code: "ROUND_CLOSED", message: "Round is no longer active" };
      }
      const chainElapsedMs = await this.tickElapsedMs(round.roundId, elapsedMs);
      if (chainElapsedMs <= 0) {
        return {
          ok: false,
          code: "CASHOUT_NOT_READY",
          message: "The round has not been open long enough to settle a cashout yet"
        };
      }
      this.autoCashoutAttempted.add(settlementKey);
      const payout = payoutLamports(bet.amount, request.multiplier);
      try {
        const confirmation = await this.gateway.settleCashout({
          roundId: round.roundId,
          player: request.player,
          betId: bet.id,
          multiplier: request.multiplier,
          elapsedMs: chainElapsedMs,
          amount: bet.amount,
          payout
        });
        const result = await this.persistSettlement(
          round.roundId,
          bet,
          request.multiplier,
          payout,
          confirmation
        );
        if (!result.applied) {
          this.autoCashoutAttempted.delete(settlementKey);
          return { ok: true, bet: result.bet };
        }
        return { ok: true, bet: result.bet };
      } catch (error) {
        const reconciled = await this.reconcileSettlement(
          round.roundId,
          bet,
          request.multiplier,
          payout
        );
        if (reconciled !== undefined) {
          this.autoCashoutAttempted.delete(settlementKey);
          return { ok: true, bet: reconciled };
        }
        this.autoCashoutAttempted.delete(settlementKey);
        throw error;
      }
    } finally {
      this.settlementInFlight.delete(settlementKey);
    }
  }

  private scheduleBetPoll(roundId: number): void {
    if (this.betPollHandle !== undefined) {
      return;
    }
    this.betPollHandle = this.scheduler.setTimeout(() => {
      this.betPollHandle = undefined;
      void this.pollBetEvents(roundId);
    }, this.config.CHAIN_BET_POLL_MS);
  }

  private clearBetPoll(): void {
    if (this.betPollHandle !== undefined) {
      this.scheduler.clearTimeout(this.betPollHandle);
      this.betPollHandle = undefined;
    }
  }

  private async pollBetEvents(roundId: number): Promise<void> {
    const round = this.round;
    if (round === undefined || round.roundId !== roundId) {
      return;
    }
    if (
      round.status === "waiting" ||
      round.status === "countdown" ||
      round.status === "active" ||
      round.status === "crashed"
    ) {
      await this.backfillRoundEvents(roundId);
      // a bet that lands just before the crash is still claimable while the round is
      // crashed, so the scan has to keep running until the round is finalized
      if (
        this.phase === "active" ||
        this.phase === "countdown" ||
        this.phase === "running" ||
        this.phase === "crashed" ||
        this.phase === "settling"
      ) {
        this.scheduleBetPoll(roundId);
      }
    }
  }

  private async backfillRoundEvents(roundId: number): Promise<void> {
    if (this.gateway.getBetPlacedEvents === undefined) {
      return;
    }
    try {
      const events = await this.gateway.getBetPlacedEvents(roundId);
      for (const event of events) {
        this.enqueueBetEvent(event);
      }
    } catch (error) {
      this.logger.warn({ error: safeError(error), roundId }, "Bet event backfill failed");
    }
  }

  private enqueueBetEvent(event: ChainBetPlacedEvent): void {
    if (this.round === undefined || this.round.roundId !== event.roundId) {
      // Held rather than dropped while the engine catches up to the round. The bound is
      // there to stop a bet stream for a round nobody has adopted from growing without
      // limit, and passing it is a bet the engine will not ingest, so it is logged rather
      // than discarded quietly: the backfill that normally recovers a missed bet only
      // covers the round the engine is working on.
      if (this.pendingBetEvents.length >= MAX_PENDING_BET_EVENTS) {
        this.logger.error(
          { roundId: event.roundId, betId: event.betId, held: this.pendingBetEvents.length },
          "Bet event backlog is full; this bet will not be ingested and the player must be paid from the chain"
        );
        return;
      }
      this.pendingBetEvents.push(event);
      return;
    }
    const task = this.ingestBetPlaced(event).then(
      () => undefined,
      () => undefined
    );
    const tasks = this.pendingBetIntakes.get(event.betId) ?? new Set<Promise<void>>();
    tasks.add(task);
    this.pendingBetIntakes.set(event.betId, tasks);
    this.track(task);
    void task.then(() => {
      tasks.delete(task);
      if (tasks.size === 0) {
        this.pendingBetIntakes.delete(event.betId);
      }
    });
  }

  private drainPendingBetEvents(): void {
    if (this.pendingBetEvents.length === 0) {
      return;
    }
    const pending = this.pendingBetEvents.splice(0);
    for (const event of pending) {
      this.enqueueBetEvent(event);
    }
  }

  private validateBetPlacedEvent(event: ChainBetPlacedEvent): void {
    const player = decodeBase58(event.player);
    const signature = decodeBase58(event.signature);
    if (
      !Number.isSafeInteger(event.roundId) ||
      event.roundId < 0 ||
      event.betId.length === 0 ||
      player === undefined ||
      player.length !== 32 ||
      event.amount <= 0n ||
      !Number.isSafeInteger(event.autoCashout) ||
      event.autoCashout < 100 ||
      event.autoCashout > MAX_MULTIPLIER ||
      event.reservedProfit < 0n ||
      signature === undefined ||
      signature.length !== 64 ||
      event.transactionId !== event.signature ||
      !Number.isSafeInteger(event.slot) ||
      event.slot < 0
    ) {
      throw new EngineError("INVALID_BET_EVENT", "Bet event is malformed");
    }
  }

  private async ingestBetPlaced(event: ChainBetPlacedEvent): Promise<void> {
    try {
      this.validateBetPlacedEvent(event);
      const result = await this.persistence.ingestBetPlaced({
        eventId: `chain:bet_placed:${event.signature}:${event.betId}`,
        signature: event.signature,
        betId: event.betId,
        roundId: event.roundId,
        player: event.player,
        amount: event.amount,
        autoCashout: event.autoCashout,
        reservedProfit: event.reservedProfit,
        createdAt: event.createdAt
      });
      await this.enqueueStateOperation(async () => {
        const round = this.round;
        if (round === undefined || round.roundId !== result.bet.roundId) {
          throw new EngineError("ROUND_CHANGED", "Bet event arrived for an unavailable round");
        }
        this.retainAutoCashout({
          ...result.bet,
          autoCashout: event.autoCashout,
          reservedProfit: event.reservedProfit
        }, event.autoCashout);
        if (result.created && !this.hasKnownBet(result.bet.id, result.bet.roundId)) {
          this.markKnownBet(result.bet.id, result.bet.roundId);
          this.round = {
            ...round,
            totalWagered: round.totalWagered + result.bet.amount,
            totalBets: round.totalBets + 1,
            updatedAt: result.bet.createdAt
          };
          this.publish({ type: "bet", bet: toLiveBet(result.bet) });
        } else {
          this.markKnownBet(result.bet.id, result.bet.roundId);
        }
      });
    } catch (error) {
      this.logger.error({ error: safeError(error) }, "Bet event was rejected");
    }
  }

  private async restoreAutoCashouts(roundId: number): Promise<void> {
    // Paged for the same reason the post crash sweep is: this rebuilds who is owed from
    // stored bets, so a bet past a fixed limit is a player whose auto cashout the engine
    // never restores, and the round carries on as though nobody set one.
    const bets = await this.readRoundBets(roundId);
    for (const bet of bets) {
      if (bet.claimed || bet.autoCashout === undefined) {
        continue;
      }
      if (await this.adoptSettledBetFromChain(bet)) {
        continue;
      }
      this.retainAutoCashout(bet, bet.autoCashout);
    }
  }

  private async adoptSettledBetFromChain(bet: BetRecord): Promise<boolean> {
    if (this.gateway.getBetState === undefined) {
      return false;
    }
    let state: ChainBetState | undefined;
    try {
      state = await this.gateway.getBetState(bet.roundId, bet.player);
    } catch {
      return false;
    }
    if (
      state === undefined ||
      !state.claimed ||
      state.betId !== bet.id ||
      state.amount !== bet.amount ||
      state.cashedOutMultiplier === undefined ||
      state.payout === undefined
    ) {
      return false;
    }
    const round = this.round;
    if (round === undefined || round.roundId !== bet.roundId) {
      return false;
    }
    const adopted = await this.persistSettlement(
      bet.roundId,
      bet,
      state.cashedOutMultiplier,
      state.payout,
      { confirmed: true }
    );
    this.logger.warn(
      { betId: bet.id, multiplier: state.cashedOutMultiplier, payout: String(state.payout) },
      "Adopted a settlement that had already landed on chain"
    );
    this.publish({ type: "bet", bet: toLiveBet(adopted.bet) });
    return true;
  }

  private retainAutoCashout(bet: BetRecord, autoCashout: number): void {
    if (
      !Number.isSafeInteger(autoCashout) ||
      autoCashout < 100 ||
      autoCashout > MAX_MULTIPLIER
    ) {
      throw new EngineError("INVALID_AUTO_CASHOUT", "Auto cashout multiplier is invalid");
    }
    const round = this.round;
    if (
      round === undefined ||
      round.roundId !== bet.roundId ||
      (round.status !== "countdown" && round.status !== "active") ||
      bet.cashedOutMultiplier !== undefined
    ) {
      return;
    }
    const key = this.settlementKey(bet.roundId, bet.player);
    if (this.autoCashoutAttempted.has(key) || this.settlementInFlight.has(key)) {
      return;
    }
    const queue = this.autoCashoutQueues.get(bet.roundId) ?? new Map<string, AutoCashoutTarget>();
    const existing = queue.get(bet.id);
    if (existing !== undefined && existing.autoCashout !== autoCashout) {
      throw new EngineError("AUTO_CASHOUT_CONFLICT", "Bet auto cashout changed");
    }
    queue.set(bet.id, { bet, autoCashout });
    this.autoCashoutQueues.set(bet.roundId, queue);
  }

  private async triggerAutoCashouts(tick: TickState): Promise<void> {
    if (this.phase !== "active" || tick.elapsedMs <= 0) {
      return;
    }
    const queue = this.autoCashoutQueues.get(tick.roundId);
    if (queue === undefined) {
      return;
    }
    for (const target of [...queue.values()]) {
      if (target.autoCashout > tick.multiplier || target.bet.cashedOutMultiplier !== undefined) {
        continue;
      }
      const key = this.settlementKey(target.bet.roundId, target.bet.player);
      const retryAt = this.autoCashoutRetryAt.get(key);
      if (
        this.autoCashoutAttempted.has(key) ||
        this.settlementInFlight.has(key) ||
        (retryAt !== undefined && this.clock.now() < retryAt)
      ) {
        continue;
      }
      const chainElapsedMs = await this.tickElapsedMs(target.bet.roundId, tick.elapsedMs);
      if (chainElapsedMs <= 0) {
        continue;
      }
      // before spending a retry, check whether an earlier attempt already landed
      if (this.autoCashoutAttempts.get(key) !== undefined) {
        const adopted = await this.reconcileSettlement(
          target.bet.roundId,
          target.bet,
          target.autoCashout,
          payoutLamports(target.bet.amount, target.autoCashout)
        );
        if (adopted !== undefined) {
          queue.delete(target.bet.id);
          continue;
        }
      }
      this.autoCashoutAttempted.add(key);
      this.settlementInFlight.add(key);
      const task = this.trackSettlementTask(
        () => this.settleAutoCashout(target, chainElapsedMs)
      ).then(() => {
        this.autoCashoutAttempted.delete(key);
        this.autoCashoutRetryAt.delete(key);
        this.autoCashoutAttempts.delete(key);
        queue.delete(target.bet.id);
      }).catch((error: unknown) => {
        this.autoCashoutAttempted.delete(key);
        const attempts = (this.autoCashoutAttempts.get(key) ?? 0) + 1;
        this.autoCashoutAttempts.set(key, attempts);
        const delay = Math.min(
          AUTO_CASHOUT_RETRY_MAX_MS,
          AUTO_CASHOUT_RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 16)
        );
        this.autoCashoutRetryAt.set(key, this.clock.now() + delay);
        this.logger.error({ error: safeError(error), betId: target.bet.id }, "Automatic cashout failed");
      });
      this.autoCashoutTasks.add(task);
      this.track(task);
      void task.finally(() => {
        this.settlementInFlight.delete(key);
        this.autoCashoutTasks.delete(task);
      });
    }
  }

  private async settleAutoCashout(
    target: AutoCashoutTarget,
    chainElapsedMs: number
  ): Promise<void> {
    const round = this.round;
    if (round === undefined || round.status !== "active" || round.roundId !== target.bet.roundId) {
      return;
    }
    const payout = payoutLamports(target.bet.amount, target.autoCashout);
    // The program requires multiplier <= curve(elapsed) for the elapsed in the proof.
    // If the elapsed we would send is still too small, the proof is certain to be
    // rejected, so wait for more chain time instead of spending an attempt on it.
    if (tickMultiplierUpperBound(chainElapsedMs) < target.autoCashout) {
      return;
    }
    try {
      const confirmation = await this.gateway.settleCashout({
        roundId: target.bet.roundId,
        player: target.bet.player,
        betId: target.bet.id,
        multiplier: target.autoCashout,
        elapsedMs: chainElapsedMs,
        amount: target.bet.amount,
        payout
      });
      await this.persistSettlement(
        target.bet.roundId,
        target.bet,
        target.autoCashout,
        payout,
        confirmation
      );
    } catch (error) {
      const reconciled = await this.reconcileSettlement(
        target.bet.roundId,
        target.bet,
        target.autoCashout,
        payout
      );
      if (reconciled === undefined) {
        throw error;
      }
    }
  }

  private async reconcileSettlement(
    roundId: number,
    bet: BetRecord,
    multiplier: number,
    payout: bigint
  ): Promise<BetRecord | undefined> {
    if (this.gateway.getBetState === undefined) {
      return undefined;
    }
    let state: ChainBetState | undefined;
    try {
      state = await this.gateway.getBetState(roundId, bet.player);
    } catch {
      return undefined;
    }
    if (
      state === undefined ||
      !state.claimed ||
      state.betId !== bet.id ||
      state.amount !== bet.amount ||
      state.payout === undefined ||
      state.payout !== payout
    ) {
      // silently returning here is how a paid-out bet ends up reported as unpaid
      this.logger.debug(
        {
          roundId,
          betId: bet.id,
          expectedPayout: payout.toString(),
          chainState: state === undefined
            ? "absent"
            : {
                claimed: state.claimed,
                betIdMatches: state.betId === bet.id,
                amountMatches: state.amount === bet.amount,
                payout: state.payout?.toString() ?? "null"
              }
        },
        "settlement reconciliation found no matching chain payout"
      );
      return undefined;
    }
    try {
      const result = await this.persistSettlement(
        roundId,
        bet,
        multiplier,
        payout,
        { confirmed: true }
      );
      return result.bet;
    } catch {
      return undefined;
    }
  }

  private async persistSettlement(
    roundId: number,
    bet: BetRecord,
    multiplier: number,
    payout: bigint,
    confirmation: ChainConfirmation
  ): Promise<SettlementPersistenceResult> {
    const round = this.requireRound();
    if (
      round.roundId !== roundId ||
      (round.status !== "active" && round.status !== "crashed")
    ) {
      throw new EngineError("ROUND_CHANGED", "Round changed before settlement completed");
    }
    const settledAt = this.clock.now();
    // A bet that failed before the crash is recorded as unpaid while the engine retries
    // it, and the post crash sweep is what finally pays it. Leaving the earlier entry
    // behind would report a player who has been paid as still owed, which is the one thing
    // that report is not allowed to do.
    this.unpaidAutoCashouts.delete(bet.id);
    const updatedBet: BetRecord = {
      ...bet,
      cashedOutMultiplier: multiplier,
      payout,
      claimed: true,
      updatedAt: settledAt
    };
    const updatedRound: RoundRecord = {
      ...round,
      totalPayout: round.totalPayout + payout,
      updatedAt: settledAt
    };
    const result = await this.persistence.settleBet({
      settlement: {
        id: this.uuid(),
        betId: bet.id,
        roundId,
        player: bet.player,
        multiplier,
        amount: bet.amount,
        payout,
        ...(confirmation.transactionId === undefined
          ? {}
          : { transactionId: confirmation.transactionId }),
        createdAt: settledAt
      },
      bet: updatedBet,
      round: updatedRound
    });
    if (!result.applied) {
      this.removeAutoCashout(roundId, bet.player);
      return result;
    }
    await this.enqueueStateOperation(async () => {
      const latest = this.requireRound();
      if (latest.roundId !== roundId) {
        throw new EngineError("ROUND_CHANGED", "Round changed before local settlement commit");
      }
      this.markKnownBet(updatedBet.id, roundId);
      this.removeAutoCashout(roundId, bet.player);
      this.round = {
        ...latest,
        totalPayout: latest.totalPayout + payout,
        updatedAt: settledAt
      };
      await this.recordProcessedEvent(`bet:${bet.id}:settled`);
      this.publish({ type: "bet", bet: toLiveBet(updatedBet) });
    });
    void this.refreshBankroll(true);
    return { bet: updatedBet, applied: true };
  }

  private removeAutoCashout(roundId: number, player: string): void {
    const queue = this.autoCashoutQueues.get(roundId);
    if (queue === undefined) {
      return;
    }
    for (const [betId, target] of queue) {
      if (target.bet.player === player) {
        queue.delete(betId);
      }
    }
    if (queue.size === 0) {
      this.autoCashoutQueues.delete(roundId);
    }
  }

  private clearAutoCashoutQueue(roundId: number): void {
    this.autoCashoutQueues.delete(roundId);
    const prefix = `${roundId}:`;
    for (const key of this.autoCashoutAttempted) {
      if (key.startsWith(prefix)) {
        this.autoCashoutAttempted.delete(key);
      }
    }
    for (const key of this.autoCashoutRetryAt.keys()) {
      if (key.startsWith(prefix)) {
        this.autoCashoutRetryAt.delete(key);
      }
    }
    for (const key of this.autoCashoutAttempts.keys()) {
      if (key.startsWith(prefix)) {
        this.autoCashoutAttempts.delete(key);
      }
    }
    this.knownBetIds.delete(roundId);
  }

  private settlementKey(roundId: number, player: string): string {
    return `${roundId}:${player}`;
  }

  private markKnownBet(betId: string, roundId: number): void {
    const ids = this.knownBetIds.get(roundId) ?? new Set<string>();
    ids.add(betId);
    this.knownBetIds.set(roundId, ids);
  }

  private hasKnownBet(betId: string, roundId: number): boolean {
    return this.knownBetIds.get(roundId)?.has(betId) === true;
  }

  private async findOpenBet(
    roundId: number,
    player: string
  ): Promise<BetRecord | undefined> {
    // Asked by the pair rather than by scanning the round. The round's bet list comes back
    // newest first, so a player who bet early in a busy round was invisible to a scan, and
    // the result was BET_NOT_FOUND for a bet that was on chain and owed. The mock gateway
    // has no chain lookup to fall back on, which is how the engine tests would have caught
    // it; the anchor gateway would have re-imported the bet with a fresh createdAt, so the
    // same request would have behaved differently on each chain.
    let local = await this.persistence.getOpenBet(roundId, player);
    if (local !== undefined) {
      const pending = this.pendingBetIntakes.get(local.id);
      if (pending !== undefined && pending.size > 0) {
        await Promise.all(pending);
        local = await this.persistence.getOpenBet(roundId, player);
      }
      if (local !== undefined) {
        return local;
      }
    }
    const chainBet = await this.gateway.getOpenBet?.(roundId, player);
    if (chainBet === undefined) {
      return undefined;
    }
    if (this.round?.status !== "active" || this.crashReached(this.round)) {
      return undefined;
    }
    const createdAt = this.clock.now();
    const bet: BetRecord = {
      id: chainBet.betId,
      roundId,
      player,
      playerLabel: playerLabel(player),
      amount: chainBet.amount,
      ...(chainBet.autoCashout === undefined ? {} : { autoCashout: chainBet.autoCashout }),
      ...(chainBet.reservedProfit === undefined ? {} : { reservedProfit: chainBet.reservedProfit }),
      claimed: false,
      createdAt,
      updatedAt: createdAt
    };
    await this.persistence.createBet(bet);
    await this.enqueueStateOperation(async () => {
      const currentRound = this.requireRound();
      if (currentRound.roundId !== roundId || currentRound.status !== "active") {
        throw new EngineError("ROUND_CHANGED", "Round changed before bet import completed");
      }
      if (!this.hasKnownBet(bet.id, bet.roundId)) {
        this.markKnownBet(bet.id, bet.roundId);
        const updatedRound: RoundRecord = {
          ...currentRound,
          totalWagered: currentRound.totalWagered + bet.amount,
          totalBets: currentRound.totalBets + 1,
          updatedAt: createdAt
        };
        await this.persistence.updateRound(updatedRound);
        this.round = updatedRound;
      }
    });
    if (bet.autoCashout !== undefined) {
      this.retainAutoCashout(bet, bet.autoCashout);
    }
    return bet;
  }

  private enqueueStateOperation<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.stateQueue.then(operation, operation);
    this.stateQueue = task.then(() => undefined, () => undefined);
    const tracked = task.then(() => undefined, () => undefined);
    this.track(tracked);
    return task;
  }

  private enqueueManualCashout<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.manualCashoutQueue.then(operation, operation);
    this.manualCashoutQueue = task.then(() => undefined, () => undefined);
    const tracked = task.then(() => undefined, () => undefined);
    this.manualCashoutTasks.add(tracked);
    this.pendingTasks.add(tracked);
    void tracked.then(() => {
      this.manualCashoutTasks.delete(tracked);
      this.pendingTasks.delete(tracked);
    });
    return task;
  }

  private trackSettlementTask<T>(operation: () => Promise<T>): Promise<T> {
    const task = operation();
    const tracked = task.then(() => undefined, () => undefined);
    this.settlementTasks.add(tracked);
    void tracked.then(() => this.settlementTasks.delete(tracked));
    return task;
  }

  private async waitForBetIntakes(): Promise<void> {
    for (let round = 0; round < 16 && this.pendingBetIntakes.size > 0; round += 1) {
      const pending = [...this.pendingBetIntakes.values()].flatMap((set) => [...set]);
      if (pending.length === 0) {
        return;
      }
      await Promise.allSettled(pending);
    }
  }

  private async waitForSettlementTasks(): Promise<void> {
    while (this.settlementTasks.size > 0) {
      await Promise.allSettled([...this.settlementTasks]);
    }
  }

  private enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.stateQueue.then(operation, operation);
    this.stateQueue = task.then(() => undefined, () => undefined);
    const tracked = task.then(() => undefined, () => undefined);
    this.pendingTasks.add(tracked);
    void tracked.then(() => this.pendingTasks.delete(tracked));
    return task;
  }

  private schedule(delayMs: number, callback: () => void): void {
    const handle: TimerHandle = this.scheduler.setTimeout(() => {
      this.timers.delete(handle);
      callback();
    }, Math.max(0, delayMs));
    this.timers.add(handle);
  }

  // Cancels everything, which is what stopping and a lifecycle failure mean. Rescheduling
  // a single timer deliberately is the thing that used to lose the other one.
  private clearTimer(): void {
    for (const handle of this.timers) {
      this.scheduler.clearTimeout(handle);
    }
    this.timers.clear();
  }

  private queueStateTask(task: () => Promise<void>): void {
    const next = this.stateQueue.then(task, task);
    this.stateQueue = next.then(() => undefined, (error: unknown) => {
      this.handleLifecycleError(error);
    });
    this.track(next);
  }

  private track(task: Promise<void>): void {
    this.pendingTasks.add(task);
    void task.then(
      () => this.pendingTasks.delete(task),
      () => this.pendingTasks.delete(task)
    );
  }

  private async recordGatewayEvent(event: ChainLifecycleEvent): Promise<void> {
    const transaction = event.transactionId === undefined ? "none" : event.transactionId;
    await this.recordProcessedEvent(`chain:${event.kind}:${event.roundId}:${transaction}`);
  }

  private async recordProcessedEvent(eventId: string): Promise<void> {
    if (await this.persistence.hasProcessedEvent(eventId)) {
      return;
    }
    await this.persistence.recordProcessedEvent(eventId);
  }

  private assertChainRoundCursor(
    state: ChainBankrollState,
    persistedNextRoundId: number,
    current: RoundRecord | undefined
  ): void {
    if (state.hasActiveRound && (current === undefined || current.status === "settled")) {
      const inFlight = state.activeRoundId;
      throw new EngineError(
        "CHAIN_ROUND_UNADOPTABLE",
        `Round ${inFlight} is still in flight on chain but this instance has no committed server ` +
          "seed for it. Settlement is impossible without that seed, so the engine refuses to " +
          `start rather than orphan round ${inFlight}. Restore the database backup that committed ` +
          "it, or void the round on chain before restarting."
      );
    }
    if (state.nextRoundId !== persistedNextRoundId) {
      const relation = state.nextRoundId > persistedNextRoundId ? "ahead of" : "behind";
      throw new EngineError(
        "CHAIN_ROUND_DIVERGENCE",
        `On-chain next round ${state.nextRoundId} is ${relation} this instance's next round ` +
          `${persistedNextRoundId}. This engine only drives the pool it was started against: ` +
          "restore the matching database backup or point SOLANA_* at the correct pool."
      );
    }
  }

  private async readBankrollState(): Promise<ChainBankrollState> {
    const state = await this.gateway.getBankrollState();
    this.bankroll = state.bankroll;
    await this.persistence.snapshotBankroll({
      id: this.uuid(),
      totalSolStaked: state.bankroll.totalSolStaked,
      lpSupply: state.bankroll.lpSupply,
      exchangeRate: state.bankroll.exchangeRate,
      activeProfitReserve: state.bankroll.activeProfitReserve,
      queuedWithdrawals: state.bankroll.queuedWithdrawals,
      paused: state.bankroll.paused,
      createdAt: this.clock.now()
    });
    return state;
  }

  private async refreshBankroll(publish: boolean): Promise<void> {
    try {
      const state = await this.readBankrollState();
      if (publish) {
        this.publish({ type: "bankroll", bankroll: state.bankroll });
      }
    } catch (error) {
      this.logger.warn({ error: safeError(error) }, "Bankroll refresh failed");
    }
  }

  private async persistEphemeralRound(): Promise<void> {
    if (this.round === undefined || this.replay.setRoundState === undefined) {
      return;
    }
    await this.replay.setRoundState(
      this.round.roundId,
      toRoundState(this.round),
      this.config.MAX_ROUND_DURATION_MS
    );
  }

  private publishRound(): void {
    if (this.round !== undefined) {
      this.publish({ type: "round", round: toRoundState(this.round) });
    }
  }

  private publish(message: ServerMessage): void {
    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch (error) {
        this.logger.warn({ error: safeError(error) }, "Engine message listener failed");
      }
    }
  }

  private handleLifecycleError(error: unknown): void {
    this.logger.error({ error: safeError(error) }, "Round lifecycle failed");
    if (this.phase !== "stopping" && this.phase !== "stopped") {
      this.phase = "error";
      this.clearTimer();
      this.publish({
        type: "error",
        code: "ROUND_LIFECYCLE_FAILED",
        message: "Round lifecycle could not be completed"
      });
    }
  }

  private crashReached(round: RoundRecord): boolean {
    if (round.crashAt === undefined) {
      return false;
    }
    if (round.status !== "active" || round.startAt === undefined) {
      return this.clock.now() >= round.crashAt;
    }
    return round.startAt + this.elapsedMs() >= round.crashAt;
  }

  private assertRoundDuration(durationMs: number, roundId: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > this.config.MAX_ROUND_DURATION_MS) {
      throw new EngineError(
        "ROUND_DURATION_EXCEEDED",
        `Round ${roundId} crash duration exceeds MAX_ROUND_DURATION_MS`
      );
    }
  }

  private requireRound(): RoundRecord {
    if (this.round === undefined) {
      throw new EngineError("ROUND_UNAVAILABLE", "No round is available");
    }
    return this.round;
  }

  private requireRoundState(): PublicRoundState {
    return toRoundState(this.requireRound());
  }
}

export function createSystemClock(): Clock {
  return {
    now: () => Date.now(),
    monotonicNow: () => performance.now()
  };
}

export function createSystemScheduler(): Scheduler {
  return {
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (handle) => {
      clearTimeout(handle as NodeJS.Timeout);
    }
  };
}

function nextSafeRoundId(value: number): number {
  if (!Number.isSafeInteger(value) || value >= Number.MAX_SAFE_INTEGER) {
    throw new EngineError("SEED_CHAIN_EXHAUSTED", "Round id exceeds the safe integer range");
  }
  return value + 1;
}

function playerLabel(player: string): string {
  return player.length <= 6 ? player : `${player.slice(0, 4)}…${player.slice(-4)}`;
}

function defaultUuid(): string {
  return randomUUID();
}

function safeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { name: "UnknownError", message: "Unknown error" };
}

const silentLogger: LoggerLike = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};
