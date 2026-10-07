import {
  equalBytes,
  randomSeed,
  seedCommitment,
  type BankrollState
} from "@crash/shared";

import { newId } from "./persistence.js";
import { encodeBase58 } from "./protocol.js";
import type {
  ChainBankrollState,
  ChainBetPlacedEvent,
  ChainBetState,
  ChainCashoutInput,
  ChainConfirmation,
  ChainGateway,
  ChainLifecycleEvent,
  ChainRoundCommitment,
  ChainRoundCrash,
  ChainRoundFinalize,
  ChainRoundStart,
  ChainRoundState
} from "./types.js";

export interface MockGatewayOptions {
  readonly initialBalance?: bigint;
  readonly initialLpSupply?: bigint;
  readonly houseEdgeBps?: number;
  readonly paused?: boolean;
  readonly now?: () => number;
  readonly id?: () => string;
  readonly clientSeedFactory?: (roundId: number) => Uint8Array | Promise<Uint8Array>;
}

export interface MockBetPlacedInput {
  readonly roundId: number;
  readonly player: string;
  readonly amount: bigint;
  readonly autoCashout: number;
  readonly reservedProfit?: bigint;
  readonly betId?: string;
  readonly signature?: string;
  readonly slot?: number;
}

type RoundPhase = "new" | "committed" | "started" | "crashed" | "finalized";

interface MockBetState {
  readonly betId: string;
  readonly roundId: number;
  readonly player: string;
  readonly amount: bigint;
  readonly autoCashout: number;
  claimed: boolean;
  payout?: bigint;
  // The multiplier the payout was made at, recorded rather than recovered. A payout is a
  // truncated division, so the multiplier cannot be read back out of it: a bet of 7 lamports
  // settled at 1.50x pays 10, and 1000/7 is 1.42x. Anything that reconstructed the multiplier
  // from the payout would report a settlement the chain never made.
  settledMultiplier?: number;
  // Kept so getBetPlacedEvents can hand back a bet the way the chain would. The backfill
  // re-reads the round's bets after a bet event is missed, which is how a stake placed on
  // chain still reaches the engine, so a mock that cannot answer that read is a mock in
  // which that recovery path cannot be tested.
  readonly reservedProfit: bigint;
  readonly signature: string;
  readonly slot: number;
  readonly createdAt: number;
}

interface MockCommitments {
  readonly server: Uint8Array;
  readonly client: Uint8Array;
  readonly clientSeed: Uint8Array;
}

export class MockGateway implements ChainGateway {
  public readonly mode = "mock" as const;
  public readonly cashoutInputs: ChainCashoutInput[] = [];
  private readonly listeners = new Set<(event: ChainLifecycleEvent) => void>();
  // Set while a bet is being placed without notifying, so emitBetPlaced can be reused for
  // a bet that is on chain but whose event never reaches a subscriber.
  private suppressNotifications = false;
  // Makes the chain re-read come back empty, which is what a gateway that cannot answer it
  // looks like to the engine: the recovery path is then the only thing keeping a missed bet
  // from being lost, and a test can take it away to see whether anything else covers it.
  public hideBetPlacedEvents = false;
  public betPlacedEventReads = 0;
  private readonly phases = new Map<number, RoundPhase>();
  private readonly commitments = new Map<number, MockCommitments>();
  private readonly revealedSeeds = new Map<number, Uint8Array>();
  private readonly crashMultipliers = new Map<number, number>();
  private readonly bets = new Map<string, MockBetState>();
  private readonly roundTotals = new Map<number, { wagered: bigint; payout: bigint }>();
  private readonly autoCashouts = new Map<string, number>();
  private readonly now: () => number;
  private readonly id: () => string;
  private readonly clientSeedFactory: ((roundId: number) => Uint8Array | Promise<Uint8Array>) | undefined;
  private readonly houseEdgeBps: number;
  private readonly lpSupply: bigint;
  private totalSolStaked: bigint;
  private balance: bigint;
  private paused: boolean;

  public constructor(options: MockGatewayOptions = {}) {
    this.balance = options.initialBalance ?? 1_000_000_000_000n;
    this.totalSolStaked = this.balance;
    this.lpSupply = options.initialLpSupply ?? this.balance;
    this.houseEdgeBps = options.houseEdgeBps ?? 200;
    this.paused = options.paused ?? false;
    this.now = options.now ?? Date.now;
    this.id = options.id ?? newId;
    this.clientSeedFactory = options.clientSeedFactory;
  }

  public async initialize(): Promise<void> {
    if (this.paused) {
      throw new Error("Mock bankroll is paused");
    }
    return Promise.resolve();
  }

  // A pause is an operator action the engine has to live with, so a test needs to be able
  // to lift it again the way an authority would, without building a second gateway.
  public setPaused(paused: boolean): void {
    this.paused = paused;
  }

  public async close(): Promise<void> {
    this.listeners.clear();
  }

  public async getClientSeed(roundId: number): Promise<Uint8Array> {
    if (this.clientSeedFactory !== undefined) {
      return Uint8Array.from(await this.clientSeedFactory(roundId));
    }
    return randomSeed(32);
  }

  public async commitSeed(input: ChainRoundCommitment): Promise<ChainConfirmation> {
    // the program refuses a round while the pool is paused, and a mock that allowed one
    // would hide exactly the engine behaviour that pause has to be tested against
    if (this.paused) {
      throw new Error("Pool is paused");
    }
    assertBytes(input.commitment, "commitment");
    assertBytes(input.clientCommitment, "clientCommitment");
    assertBytes(input.clientSeed, "clientSeed");
    const expectedClientCommitment = await seedCommitment(input.clientSeed);
    if (!equalBytes(input.clientCommitment, expectedClientCommitment)) {
      throw new Error("Client commitment does not match client seed");
    }
    this.assertPhase(input.roundId, "new");
    this.commitments.set(input.roundId, {
      server: Uint8Array.from(input.commitment),
      client: Uint8Array.from(input.clientCommitment),
      clientSeed: Uint8Array.from(input.clientSeed)
    });
    this.phases.set(input.roundId, "committed");
    return this.confirm("seed_committed", input.roundId);
  }

  public async startRound(input: ChainRoundStart): Promise<ChainConfirmation> {
    // The program refuses to start a round while the pool is paused, and this mock let it through.
    // The pause deferral is the behaviour most likely to be wrong at exactly the moment it starts a
    // round, so a mock that allows it there hides the fault in development and lets it reach a
    // cluster. commitSeed has always guarded this, which is why the gap was easy to miss: the
    // reasoning was written down once and then applied to only one of the two instructions.
    if (this.paused) {
      throw new Error("Pool is paused");
    }
    assertBytes(input.clientSeed, "clientSeed");
    const commitments = this.commitments.get(input.roundId);
    if (commitments === undefined || !equalBytes(commitments.clientSeed, input.clientSeed)) {
      throw new Error("Client seed does not match the committed seed");
    }
    this.assertPhase(input.roundId, "committed");
    this.phases.set(input.roundId, "started");
    return this.confirm("round_started", input.roundId);
  }

  public async markCrashed(input: ChainRoundCrash): Promise<ChainConfirmation> {
    assertBytes(input.outcomeDigest, "outcomeDigest");
    this.assertPhase(input.roundId, "started");
    this.phases.set(input.roundId, "crashed");
    return this.confirm("round_crashed", input.roundId);
  }

  public async finalizeRound(input: ChainRoundFinalize): Promise<ChainConfirmation> {
    assertBytes(input.revealedSeed, "revealedSeed");
    assertBytes(input.commitment, "commitment");
    assertBytes(input.outcomeDigest, "outcomeDigest");
    const commitments = this.commitments.get(input.roundId);
    if (commitments === undefined || !equalBytes(commitments.server, input.commitment)) {
      throw new Error("Server commitment does not match the committed seed");
    }
    const expected = await seedCommitment(input.revealedSeed);
    if (!equalBytes(input.commitment, expected)) {
      throw new Error("Seed commitment does not match revealed seed");
    }
    this.assertPhase(input.roundId, "crashed");
    this.revealedSeeds.set(input.roundId, Uint8Array.from(input.revealedSeed));
    this.crashMultipliers.set(input.roundId, input.crashMultiplier);

    this.phases.set(input.roundId, "finalized");
    return this.confirm("round_finalized", input.roundId);
  }

  public async settleCashout(input: ChainCashoutInput): Promise<ChainConfirmation> {
    this.cashoutInputs.push({ ...input });
    const bet = this.bets.get(`${input.roundId}:${input.player}`);
    if (bet?.claimed === true) {
      throw new Error("Bet already claimed");
    }
    if (input.payout > this.balance) {
      throw new Error("Mock house balance is insufficient");
    }
    const profit = input.payout > input.amount ? input.payout - input.amount : 0n;
    if (profit > this.totalSolStaked) {
      throw new Error("Mock bankroll profit reserve is insufficient");
    }
    this.balance -= input.payout;
    this.totalSolStaked -= profit;
    const totals = this.roundTotals.get(input.roundId) ?? { wagered: 0n, payout: 0n };
    this.roundTotals.set(input.roundId, {
      wagered: totals.wagered,
      payout: totals.payout + input.payout
    });
    if (bet !== undefined) {
      bet.claimed = true;
      bet.payout = input.payout;
      bet.settledMultiplier = input.multiplier;
    }
    return this.confirm("cashout_settled", input.roundId);
  }

  public async getAutoCashout(
    roundId: number,
    player: string
  ): Promise<number | undefined> {
    return this.autoCashouts.get(`${roundId}:${player}`);
  }

  // The chain can always be re-read for a round's bets, and the engine relies on that: the
  // post crash sweep and the pre crash drain both re-read the round so a bet whose event
  // was missed is still ingested before the round is closed over it. Answering this from
  // the mock is what lets that recovery be tested without a validator, and without it a bug
  // in it would only ever be found by the chain suite.
  // Places a bet on chain without telling any subscriber. A dropped subscription message
  // leaves exactly this state: the bet is real, and the engine has heard nothing, so the
  // only recovery is re-reading the round from the chain.
  public betPlacedWithoutNotifying(input: MockBetPlacedInput): void {
    this.suppressNotifications = true;
    try {
      this.emitBetPlaced(input);
    } finally {
      this.suppressNotifications = false;
    }
  }

  public async getBetPlacedEvents(roundId: number): Promise<readonly ChainBetPlacedEvent[]> {
    if (this.hideBetPlacedEvents) {
      return [];
    }
    this.betPlacedEventReads += 1;
    return [...this.bets.values()]
      .filter((bet) => bet.roundId === roundId)
      .map((bet) => ({
        kind: "bet_placed" as const,
        roundId: bet.roundId,
        betId: bet.betId,
        player: bet.player,
        amount: bet.amount,
        autoCashout: bet.autoCashout,
        reservedProfit: bet.reservedProfit,
        signature: bet.signature,
        slot: bet.slot,
        transactionId: bet.signature,
        confirmed: true,
        createdAt: bet.createdAt
      }));
  }

  public async getBetState(
    roundId: number,
    player: string
  ): Promise<ChainBetState | undefined> {
    const bet = this.bets.get(`${roundId}:${player}`);
    if (bet === undefined) {
      return undefined;
    }
    const settledMultiplier = bet.settledMultiplier;
    return {
      betId: bet.betId,
      amount: bet.amount,
      autoCashout: bet.autoCashout,
      claimed: bet.claimed,
      ...(bet.payout === undefined ? {} : { payout: bet.payout }),
      ...(bet.claimed && settledMultiplier !== undefined && settledMultiplier >= 100
        ? { cashedOutMultiplier: settledMultiplier }
        : {})
    };
  }

  public async getBankrollState(): Promise<ChainBankrollState> {
    const exchangeRate = computeExchangeRate(this.totalSolStaked, this.lpSupply);
    const bankroll: BankrollState = {
      totalSolStaked: this.totalSolStaked,
      lpSupply: this.lpSupply,
      exchangeRate,
      activeProfitReserve: 0n,
      activeWagerReserve: 0n,
      queuedWithdrawals: 0n,
      paused: this.paused,
      maxPayoutRatioBps: 10_000,
      unbondingSeconds: 86_400
    };
    const roundIds = [...this.phases.keys()];
    const nextRoundId = roundIds.length === 0 ? 0 : Math.max(...roundIds) + 1;
    const activeRoundId = roundIds.find((roundId) => {
      const phase = this.phases.get(roundId);
      return phase === "committed" || phase === "started" || phase === "crashed";
    });
    const hasActiveRound = activeRoundId !== undefined;
    return {
      bankroll,
      houseEdgeBps: this.houseEdgeBps,
      authority: "mock-authority",
      vaultBalanceLamports: this.balance,
      nextRoundId,
      hasActiveRound,
      activeRoundId: activeRoundId ?? 0
    };
  }

  public chainNowMs: number | undefined;

  public async getChainNowMs(): Promise<number> {
    return this.chainNowMs ?? this.now();
  }

  public async getBalance(): Promise<bigint> {
    return this.balance;
  }

  public async getRoundState(roundId: number): Promise<ChainRoundState | undefined> {
    const phase = this.phases.get(roundId);
    const commitments = this.commitments.get(roundId);
    if (phase === undefined || commitments === undefined || phase === "new") {
      return undefined;
    }
    const status = phase === "committed"
      ? "waiting"
      : phase === "started"
        ? "active"
        : phase === "crashed"
          ? "crashed"
          : "settled";
    const revealedSeed = this.revealedSeeds.get(roundId);
    const crashMultiplier = this.crashMultipliers.get(roundId);
    const totals = this.roundTotals.get(roundId) ?? { wagered: 0n, payout: 0n };
    return {
      totalWagered: totals.wagered,
      totalPayout: totals.payout,
      roundId,
      status,
      serverHashCommit: Uint8Array.from(commitments.server),
      clientSeedCommit: Uint8Array.from(commitments.client),
      clientSeed: Uint8Array.from(commitments.clientSeed),
      ...(revealedSeed === undefined ? {} : { revealedSeed: Uint8Array.from(revealedSeed) }),
      ...(crashMultiplier === undefined ? {} : { crashMultiplier })
    };
  }

  public subscribe(listener: (event: ChainLifecycleEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public emitBetPlaced(input: MockBetPlacedInput): void {
    const betId = input.betId ?? `mock-bet-${input.roundId}-${input.player}`;
    const signatureBytes = new Uint8Array(64);
    signatureBytes.set(new TextEncoder().encode(`mock-bet:${betId}`).slice(0, 64));
    const transactionId = input.signature ?? encodeBase58(signatureBytes);
    const betKey = `${input.roundId}:${input.player}`;
    if (!this.bets.has(betKey)) {
      const totals = this.roundTotals.get(input.roundId) ?? { wagered: 0n, payout: 0n };
      this.roundTotals.set(input.roundId, {
        wagered: totals.wagered + input.amount,
        payout: totals.payout
      });
      this.bets.set(betKey, {
        betId,
        roundId: input.roundId,
        player: input.player,
        amount: input.amount,
        autoCashout: input.autoCashout,
        claimed: false,
        reservedProfit: input.reservedProfit ?? 0n,
        signature: transactionId,
        slot: input.slot ?? 0,
        createdAt: this.now()
      });
    }
    const event: ChainBetPlacedEvent = {
      kind: "bet_placed",
      roundId: input.roundId,
      betId,
      player: input.player,
      amount: input.amount,
      autoCashout: input.autoCashout,
      reservedProfit: input.reservedProfit ?? 0n,
      signature: transactionId,
      slot: input.slot ?? 0,
      transactionId,
      confirmed: true,
      createdAt: this.now()
    };
    if (this.suppressNotifications) {
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        continue;
      }
    }
  }

  public setAutoCashout(roundId: number, player: string, multiplier: number): void {
    if (!Number.isSafeInteger(multiplier) || multiplier < 100) {
      throw new RangeError("Auto cashout multiplier must be at least 100");
    }
    this.autoCashouts.set(`${roundId}:${player}`, multiplier);
  }

  private assertPhase(roundId: number, expected: RoundPhase): void {
    const actual = this.phases.get(roundId) ?? "new";
    if (actual !== expected) {
      throw new Error(`Round ${roundId} is ${actual}; expected ${expected}`);
    }
  }

  private async confirm(
    kind: Exclude<ChainLifecycleEvent["kind"], "bet_placed">,
    roundId: number
  ): Promise<ChainConfirmation> {
    const transactionId = `mock-${this.id()}`;
    const event: ChainLifecycleEvent = {
      kind,
      roundId,
      transactionId,
      confirmed: true,
      balance: this.balance,
      createdAt: this.now()
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        continue;
      }
    }
    return {
      transactionId,
      confirmed: true,
      blockTime: Math.floor(this.now() / 1_000)
    };
  }
}

function assertBytes(value: Uint8Array, name: string): void {
  if (value.length !== 32) {
    throw new Error(`${name} must contain 32 bytes`);
  }
}

function computeExchangeRate(total: bigint, supply: bigint): number {
  if (supply < 0n || total < 0n) {
    throw new Error("Bankroll values cannot be negative");
  }
  if (supply === 0n) {
    return total === 0n ? 1 : 0;
  }
  const scaled = (total * 1_000_000n) / supply;
  const value = Number(scaled) / 1_000_000;
  if (!Number.isFinite(value)) {
    throw new Error("Exchange rate is not finite");
  }
  return value;
}
