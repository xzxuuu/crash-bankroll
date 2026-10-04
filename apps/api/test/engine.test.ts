import { randomBytes } from "node:crypto";

import { ed25519 } from "@noble/curves/ed25519.js";
import {
  bytesToHex,
  cashoutRequestSigningMessage,
  crashTimeMs,
  curveMultiplier,
  deriveCrash,
  hexToBytes,
  payoutLamports,
  seedCommitment,
  type CashoutRequest,
  type ServerMessage
} from "@crash/shared";
import { describe, expect, it } from "vitest";

import { loadConfig, type AppConfig } from "../src/config.js";
import { CrashEngine } from "../src/engine.js";
import { MockGateway } from "../src/mock-gateway.js";
import { createRoundRecord, MemoryPersistence } from "../src/persistence.js";
import { MemoryReplayProtection } from "../src/replay.js";
import { createSmallSeedChain } from "../src/seed-chain.js";
import { encodeBase58 } from "../src/protocol.js";
import type { RoundRecord } from "../src/types.js";
import { serializeJson } from "../src/serialization.js";
import type {
  ChainCashoutInput,
  ChainConfirmation,
  ChainRoundCommitment,
  ChainRoundFinalize,
  ChainRoundStart,
  ChainRoundState,
  Clock,
  Scheduler,
  TimerHandle
} from "../src/types.js";

class ManualClock implements Clock {
  public wall = 1_700_000_000_000;
  public monotonic = 0;

  public now(): number {
    return this.wall;
  }

  public monotonicNow(): number {
    return this.monotonic;
  }

  public advance(milliseconds: number): void {
    this.wall += milliseconds;
    this.monotonic += milliseconds;
  }
}

class SlowCommitGateway extends MockGateway {
  public constructor(private readonly clock: ManualClock) {
    super({ now: () => clock.now() });
  }

  public override async commitSeed(input: ChainRoundCommitment): Promise<ChainConfirmation> {
    this.clock.advance(100);
    await Promise.resolve();
    return super.commitSeed(input);
  }
}

class AmbiguousAfterCommitGateway extends MockGateway {
  public override async commitSeed(input: ChainRoundCommitment): Promise<ChainConfirmation> {
    await super.commitSeed(input);
    throw new Error("simulated confirmation timeout");
  }
}

class AmbiguousCashoutGateway extends MockGateway {
  public attempts = 0;
  public constructor(
    private readonly failureMode: "before" | "after",
    now?: () => number
  ) {
    super({ now });
  }

  public override async settleCashout(input: ChainCashoutInput): Promise<ChainConfirmation> {
    this.attempts += 1;
    if (this.failureMode === "before" && this.attempts === 1) {
      throw new Error("simulated pre-submit failure");
    }
    const confirmation = await super.settleCashout(input);
    if (this.failureMode === "after" && this.attempts === 1) {
      throw new Error("simulated post-submit timeout");
    }
    return confirmation;
  }
}

class MismatchedCrashMultiplierGateway extends MockGateway {
  public finalizations = 0;
  public settledStateReads = 0;

  public constructor(
    private readonly chainMultiplier: number,
    now?: () => number
  ) {
    super({ now });
  }

  public override async finalizeRound(input: ChainRoundFinalize): Promise<ChainConfirmation> {
    this.finalizations += 1;
    return super.finalizeRound(input);
  }

  public override async getRoundState(
    roundId: number
  ): Promise<ChainRoundState | undefined> {
    const state = await super.getRoundState(roundId);
    if (state === undefined || state.status !== "settled") {
      return state;
    }
    this.settledStateReads += 1;
    return { ...state, crashMultiplier: this.chainMultiplier };
  }
}

class DelayedManualGateway extends MockGateway {
  private releaseSettlement: (() => void) | undefined;
  private resolveStarted: (() => void) | undefined;
  private readonly startedPromise: Promise<void>;
  public manualStarted = false;

  public constructor(now?: () => number) {
    super({ now });
    this.startedPromise = new Promise<void>((resolvePromise) => {
      this.resolveStarted = resolvePromise;
    });
  }

  public waitForManualStart(): Promise<void> {
    return this.startedPromise;
  }

  public release(): void {
    this.releaseSettlement?.();
    this.releaseSettlement = undefined;
  }

  public override async settleCashout(input: ChainCashoutInput): Promise<ChainConfirmation> {
    this.manualStarted = true;
    this.resolveStarted?.();
    this.resolveStarted = undefined;
    await new Promise<void>((resolvePromise) => {
      this.releaseSettlement = resolvePromise;
    });
    return super.settleCashout(input);
  }
}

class RecordingMockGateway extends MockGateway {
  public readonly clientSeeds = new Map<number, Uint8Array>();

  public override async getClientSeed(roundId: number): Promise<Uint8Array> {
    const seed = await super.getClientSeed(roundId);
    this.clientSeeds.set(roundId, Uint8Array.from(seed));
    return seed;
  }
}

class ManualScheduler implements Scheduler {
  private nextId = 1;
  private readonly tasks = new Map<number, { at: number; callback: () => void }>();

  public constructor(private readonly clock: ManualClock) {}

  public setTimeout(callback: () => void, delayMs: number): TimerHandle {
    const id = this.nextId;
    this.nextId += 1;
    this.tasks.set(id, { at: this.clock.monotonic + Math.max(0, delayMs), callback });
    return id;
  }

  public clearTimeout(handle: TimerHandle): void {
    if (typeof handle === "number") {
      this.tasks.delete(handle);
    }
  }

  public async advance(milliseconds: number): Promise<void> {
    const target = this.clock.monotonic + milliseconds;
    while (true) {
      const next = [...this.tasks.entries()]
        .filter(([, task]) => task.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (next === undefined) {
        break;
      }
      const [id, task] = next;
      this.tasks.delete(id);
      this.clock.advance(Math.max(0, task.at - this.clock.monotonic));
      task.callback();
      await flush();
    }
    this.clock.advance(Math.max(0, target - this.clock.monotonic));
    await flush();
  }
}

function config(): AppConfig {
  return loadConfig({
    CHAIN_MODE: "mock",
    NODE_ENV: "test",
    SEED_CHAIN_DEPTH: "4",
    COUNTDOWN_MS: "0",
    ROUND_TICK_MS: "10",
    SETTLEMENT_MS: "100000",
    CASH_OUT_REQUEST_MAX_AGE_MS: "30000",
    CASH_OUT_REQUEST_CLOCK_SKEW_MS: "0"
  });
}

async function findNonInstantClientSeed(
  serverSeed: Uint8Array,
  houseEdgeBps: number,
  minimumDurationMs = 100
): Promise<Uint8Array> {
  for (let value = 0; value < 1000; value += 1) {
    const clientSeed = new Uint8Array(32);
    clientSeed[31] = value;
    const derivation = await deriveCrash({
      serverSeed,
      clientSeed,
      roundId: 0,
      houseEdgeBps
    });
    if (!derivation.instantCrash && crashTimeMs(derivation.crashMultiplier) > minimumDurationMs) {
      return clientSeed;
    }
  }
  throw new Error("No non-instant client seed found");
}

async function harness(): Promise<{
  engine: CrashEngine;
  scheduler: ManualScheduler;
  clock: ManualClock;
  gateway: MockGateway;
  persistence: MemoryPersistence;
}> {
  const appConfig = config();
  const clock = new ManualClock();
  const scheduler = new ManualScheduler(clock);
  const chain = await createSmallSeedChain(
    4,
    Uint8Array.from({ length: 32 }, (_, index) => index + 1)
  );
  const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS);
  const gateway = new MockGateway({ now: () => clock.now() });
  let id = 0;
  const persistence = new MemoryPersistence();
  const engine = new CrashEngine({
    config: appConfig,
    gateway,
    persistence,
    replay: new MemoryReplayProtection(),
    seedChain: chain,
    clock,
    scheduler,
    randomClientSeed: () => clientSeed,
    uuid: () => `id-${id++}`
  });
  await engine.start();
  return { engine, scheduler, clock, gateway, persistence };
}

function signedCashout(
  roundId: number,
  issuedAt: number,
  player: string,
  secret: Uint8Array,
  nonce: string
): CashoutRequest {
  const fields = {
    roundId,
    player,
    multiplier: 100,
    issuedAt,
    nonce
  };
  const signature = ed25519.sign(
    new TextEncoder().encode(cashoutRequestSigningMessage(fields)),
    secret
  );
  return { type: "cashout_request", requestId: `request-${nonce}`, ...fields, signature: encodeBase58(signature) };
}

async function waitFor(predicate: () => boolean, attempts = 400): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) {
      return;
    }
    await flush();
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 0));
  }
  if (!predicate()) {
    throw new Error("Timed out waiting for the expected engine state");
  }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 32; index += 1) {
    await Promise.resolve();
  }
}

const seedActiveRoundOnChain = async (
  gateway: MockGateway,
  round: RoundRecord & { readonly startAt: number; readonly crashAt: number }
): Promise<void> => {
  await gateway.commitSeed({
    roundId: round.roundId,
    commitment: hexToBytes(round.commitment),
    clientCommitment: hexToBytes(round.clientCommitment),
    clientSeed: hexToBytes(round.clientSeed),
    crashMultiplier: round.crashMultiplier ?? 100,
    houseEdgeBps: round.houseEdgeBps
  });
  await gateway.startRound({
    roundId: round.roundId,
    clientSeed: hexToBytes(round.clientSeed),
    startAt: round.startAt,
    crashAt: round.crashAt
  });
};

const seedSettledRoundOnChain = async (
  gateway: MockGateway,
  round: RoundRecord & { readonly startAt: number; readonly crashAt: number }
): Promise<void> => {
  await seedActiveRoundOnChain(gateway, round);
  const outcomeDigest = Uint8Array.from({ length: 32 }, (_, index) => index + 3);
  await gateway.markCrashed({
    roundId: round.roundId,
    crashAt: round.crashAt,
    crashMultiplier: round.crashMultiplier ?? 100,
    outcomeDigest
  });
  await gateway.finalizeRound({
    roundId: round.roundId,
    revealedSeed: hexToBytes(round.revealedSeed ?? round.commitment),
    commitment: hexToBytes(round.commitment),
    outcomeDigest,
    crashMultiplier: round.crashMultiplier ?? 100
  });
};

class VoidedChainGateway extends MockGateway {
  public override async getRoundState(
    roundId: number
  ): Promise<ChainRoundState | undefined> {
    const state = await super.getRoundState(roundId);
    if (state === undefined) {
      return state;
    }
    return {
      ...state,
      status: "voided",
      revealedSeed: new Uint8Array(32).fill(7),
      crashMultiplier: undefined
    };
  }
}

// Drops every bet_placed delivery and keeps the bet on chain, which is what a missed
// subscription message looks like. The chain re-read the mock now answers is the only
// remaining way the engine can learn about the bet, so this class is only the delivery side
// of the failure.
class SilentEventGateway extends MockGateway {
  public eventDeliveries = 0;

  public override subscribe(
    listener: Parameters<MockGateway["subscribe"]>[0]
  ): () => void {
    const wrapped = (event: Parameters<typeof listener>[0]): void => {
      if (event.kind === "bet_placed") {
        this.eventDeliveries += 1;
        return;
      }
      listener(event);
    };
    return super.subscribe(wrapped);
  }
}

class ChainClockGateway extends MockGateway {
  public startTimestamp = 1_700_000_000;

  public async getRoundTiming(
    _roundId: number
  ): Promise<{ readonly startTimestamp: number } | undefined> {
    return { startTimestamp: this.startTimestamp };
  }
}

class LateBetGateway extends ChainClockGateway {
  public lateBetId: string | undefined;
  public lateTarget = 0;
  public lateAmount = 0n;

  public override async settleCashout(
    input: Parameters<MockGateway["settleCashout"]>[0]
  ): Promise<ChainConfirmation> {
    if (this.lateBetId !== undefined && input.betId !== this.lateBetId) {
      const betId = this.lateBetId;
      this.lateBetId = undefined;
      this.emitBetPlaced({
        roundId: input.roundId,
        player: encodeBase58(new Uint8Array(32).fill(31)),
        amount: this.lateAmount,
        autoCashout: this.lateTarget,
        reservedProfit: 0n,
        betId,
        signature: encodeBase58(new Uint8Array(64).fill(31)),
        slot: 9
      });
    }
    return super.settleCashout(input);
  }
}

class UnspendableGateway extends ChainClockGateway {
  public attempts = 0;

  public override async settleCashout(
    input: Parameters<MockGateway["settleCashout"]>[0]
  ): Promise<ChainConfirmation> {
    this.attempts += 1;
    throw new Error(`simulated settlement failure for ${input.betId}`);
  }
}

class MissingTimingGateway extends MockGateway {
  public repairCalls = 0;
  public loseRace = false;
  private readonly timings = new Map<number, { readonly startTimestamp: number }>();

  public constructor(now: () => number) {
    super({ now });
  }

  public chainStartTimestamp = 1_699_999_999;
  public repairedTimestamp = 1_700_000_000;

  public override async startRound(input: ChainRoundStart): Promise<ChainConfirmation> {
    const confirmation = await super.startRound(input);
    this.timings.set(input.roundId, { startTimestamp: this.chainStartTimestamp });
    return confirmation;
  }

  public forgetTiming(roundId: number): void {
    this.timings.delete(roundId);
  }

  public async getRoundTiming(
    roundId: number
  ): Promise<{ readonly startTimestamp: number } | undefined> {
    return this.timings.get(roundId);
  }

  public async initializeRoundTiming(roundId: number): Promise<ChainConfirmation> {
    this.repairCalls += 1;
    if (this.loseRace) {
      this.timings.set(roundId, { startTimestamp: this.repairedTimestamp + 1 });
      throw new Error("AccountAlreadyInitialized");
    }
    this.timings.set(roundId, { startTimestamp: this.repairedTimestamp });
    return { transactionId: `repair-${roundId}-${this.repairCalls}`, confirmed: true };
  }
}

async function recoveryHarness(mode: "before" | "after"): Promise<{
  engine: CrashEngine;
  scheduler: ManualScheduler;
  clock: ManualClock;
  gateway: AmbiguousCashoutGateway;
  persistence: MemoryPersistence;
}> {
  const appConfig = config();
  const clock = new ManualClock();
  const scheduler = new ManualScheduler(clock);
  const chain = await createSmallSeedChain(
    4,
    Uint8Array.from({ length: 32 }, (_, index) => index + 1)
  );
  const clientSeed = await findNonInstantClientSeed(
    chain.get(0),
    appConfig.HOUSE_EDGE_BPS,
    5_000
  );
  const gateway = new AmbiguousCashoutGateway(mode, () => clock.now());
  let id = 0;
  const persistence = new MemoryPersistence();
  const engine = new CrashEngine({
    config: appConfig,
    gateway,
    persistence,
    replay: new MemoryReplayProtection(),
    seedChain: chain,
    clock,
    scheduler,
    randomClientSeed: () => clientSeed,
    uuid: () => `recovery-id-${id++}`
  });
  await engine.start();
  return { engine, scheduler, clock, gateway, persistence };
}

describe("crash engine", () => {
  it("reports a settlement at the multiplier it was actually paid, not one recovered from the payout", async () => {
    // A payout is a truncated division, so the multiplier it was made at cannot be read back
    // out of it: a bet of 7 lamports settled at 1.50x pays 10, and 1000/7 is 1.42x. The mock
    // used to recover it that way, so it could tell the engine that a bet settled at a
    // multiplier the chain never paid. The engine decides what to do with a settlement partly
    // from this, so a wrong answer here hides a real bug or invents one.
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS, 1_500);
    const gateway = new MockGateway();
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `mult-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      // small enough that the truncated payout does not divide back to the multiplier
      const cases = [
        { amount: 7n, multiplier: 150 },
        { amount: 999n, multiplier: 101 },
        { amount: 3n, multiplier: 101 }
      ];
      let index = 0;
      for (const testCase of cases) {
        const player = encodeBase58(new Uint8Array(32).fill(90 + index));
        gateway.emitBetPlaced({
          roundId: 0,
          player,
          amount: testCase.amount,
          autoCashout: testCase.multiplier,
          reservedProfit: 0n,
          betId: `mult-bet-${index}`,
          signature: encodeBase58(new Uint8Array(64).fill(90 + index)),
          slot: 1 + index
        });
        index += 1;
      }
      await flush();
      for (const [position, testCase] of cases.entries()) {
        const player = encodeBase58(new Uint8Array(32).fill(90 + position));
        await gateway.settleCashout({
          roundId: 0,
          player,
          amount: testCase.amount,
          multiplier: testCase.multiplier,
          payout: (testCase.amount * BigInt(testCase.multiplier)) / 100n,
          betId: `mult-bet-${position}`,
          autoCashout: testCase.multiplier,
          reservedProfit: 0n
        } as never);
        const state = await gateway.getBetState(0, player);
        expect(state?.cashedOutMultiplier).toBe(testCase.multiplier);
        expect(state?.payout).toBe((testCase.amount * BigInt(testCase.multiplier)) / 100n);
      }
    } finally {
      await engine.close();
    }
  });

  it("moves from countdown to active and crashes at the derived boundary", async () => {
    const { engine, scheduler } = await harness();
    try {
      expect(engine.currentPhase).toBe("countdown");
      const messages: ServerMessage[] = [];
      engine.subscribe((message) => messages.push(message));
      await scheduler.advance(0);
      expect(engine.currentPhase).toBe("active");
      const round = engine.currentRoundState;
      expect(round?.status).toBe("active");
      const activeRoundMessage = messages.find(
        (message): message is Extract<ServerMessage, { type: "round" }> =>
          message.type === "round" && message.round.status === "active"
      );
      expect(activeRoundMessage).toBeDefined();
      const serializedRound = serializeJson(activeRoundMessage);
      expect(serializedRound).not.toContain('"crashAt"');
      expect(serializedRound).not.toContain('"crashMultiplier"');
      expect(serializedRound).not.toContain('"revealedSeed"');
      const internalRound = engine.currentRound;
      const duration = (internalRound?.crashAt ?? 0) - (internalRound?.startAt ?? 0);
      await scheduler.advance(Math.max(0, duration - 1));
      expect(engine.currentRoundState?.status).toBe("active");
      await scheduler.advance(2);
      expect(engine.currentRoundState?.status).toBe("crashed");
      const ticks = messages.filter((message) => message.type === "tick");
      expect(ticks.every((message) => (message.tick?.elapsedMs ?? 0) < duration)).toBe(true);
    } finally {
      await engine.close();
    }
  });

  it("reconciles a lifecycle write that committed before the RPC error", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(4, Uint8Array.from({ length: 32 }, (_, index) => index + 1));
    const gateway = new AmbiguousAfterCommitGateway({ now: () => clock.now() });
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: (() => {
        let id = 0;
        return () => `reconcile-id-${id++}`;
      })()
    });
    try {
      await engine.start();
      expect(engine.currentPhase).toBe("countdown");
      expect(engine.currentRound?.roundId).toBe(0);
    } finally {
      await engine.close();
    }
  });

  it("repairs a missing round timing account when an active round is restored", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const serverSeed = chain.get(0);
    const clientSeed = await findNonInstantClientSeed(
      serverSeed,
      appConfig.HOUSE_EDGE_BPS,
      5_000
    );
    const persistence = new MemoryPersistence();
    const startAt = clock.now();
    const round = createRoundRecord({
      roundId: 0,
      commitment: bytesToHex(await seedCommitment(serverSeed)),
      clientCommitment: bytesToHex(await seedCommitment(clientSeed)),
      clientSeed: bytesToHex(clientSeed),
      houseEdgeBps: appConfig.HOUSE_EDGE_BPS,
      createdAt: startAt
    });
    const activeRound = {
      ...round,
      status: "active" as const,
      startAt,
      crashAt: startAt + 60_000,
      updatedAt: startAt
    };
    await persistence.createRound(activeRound, "seeded-active-round");
    const gateway = new MissingTimingGateway(() => clock.now());
    await seedActiveRoundOnChain(gateway, activeRound);
    gateway.forgetTiming(activeRound.roundId);
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: () => `timing-id-${id++}`
    });
    try {
      await engine.start();
      expect(engine.currentRound?.status).toBe("active");
      expect(gateway.repairCalls).toBe(1);
      expect(await gateway.getRoundTiming(0)).toEqual({
        startTimestamp: gateway.repairedTimestamp
      });
    } finally {
      await engine.close();
    }
  });

  it("tolerates losing the timing repair race to another instance", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const serverSeed = chain.get(0);
    const clientSeed = await findNonInstantClientSeed(
      serverSeed,
      appConfig.HOUSE_EDGE_BPS,
      5_000
    );
    const persistence = new MemoryPersistence();
    const startAt = clock.now();
    const round = createRoundRecord({
      roundId: 0,
      commitment: bytesToHex(await seedCommitment(serverSeed)),
      clientCommitment: bytesToHex(await seedCommitment(clientSeed)),
      clientSeed: bytesToHex(clientSeed),
      houseEdgeBps: appConfig.HOUSE_EDGE_BPS,
      createdAt: startAt
    });
    const activeRound = {
      ...round,
      status: "active" as const,
      startAt,
      crashAt: startAt + 60_000,
      updatedAt: startAt
    };
    await persistence.createRound(activeRound, "seeded-race-round");
    const gateway = new MissingTimingGateway(() => clock.now());
    await seedActiveRoundOnChain(gateway, activeRound);
    gateway.forgetTiming(activeRound.roundId);
    gateway.loseRace = true;
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: () => `timing-race-${id++}`
    });
    try {
      await engine.start();
      expect(engine.currentRound?.status).toBe("active");
      expect(gateway.repairCalls).toBe(1);
    } finally {
      await engine.close();
    }
  });

  it("refuses to start when the chain has an in-flight round it cannot adopt", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      5_000
    );
    const gateway = new MockGateway({ now: () => clock.now() });
    const orphan: RoundRecord & { readonly startAt: number; readonly crashAt: number } = {
      ...createRoundRecord({
        roundId: 0,
        commitment: bytesToHex(await seedCommitment(chain.get(0))),
        clientCommitment: bytesToHex(await seedCommitment(clientSeed)),
        clientSeed: bytesToHex(clientSeed),
        houseEdgeBps: appConfig.HOUSE_EDGE_BPS,
        createdAt: clock.now()
      }),
      status: "active",
      startAt: clock.now(),
      crashAt: clock.now() + 60_000
    };
    await seedActiveRoundOnChain(gateway, orphan);
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: () => `unadoptable-${id++}`
    });
    try {
      await expect(engine.start()).rejects.toThrow(/no committed server seed/i);
      expect(engine.currentPhase).toBe("stopped");
      const state = await gateway.getRoundState(0);
      expect(state?.status).toBe("active");
    } finally {
      await engine.close();
    }
  });

  it("reports chain sync and flags a round this instance does not own", async () => {
    const { engine, scheduler, gateway } = await harness();
    try {
      await scheduler.advance(0);
      const healthy = await engine.getChainSync();
      expect(healthy.inSync).toBe(true);
      expect(healthy.localRoundId).toBe(0);
      expect(healthy.activeRoundId).toBe(0);
      expect(healthy.hasActiveRound).toBe(true);

      const hijacked = gateway as MockGateway & { hijackActiveRound?: () => void };
      hijacked.hijackActiveRound = (): void => {
        const original = gateway.getBankrollState.bind(gateway);
        gateway.getBankrollState = async () => ({
          ...(await original()),
          activeRoundId: 7
        });
      };
      hijacked.hijackActiveRound();

      const diverged = await engine.getChainSync();
      expect(diverged.inSync).toBe(false);
      expect(diverged.activeRoundId).toBe(7);
      expect(diverged.localRoundId).toBe(0);
      // a round nobody owns is still reported, because that is the case where the void
      // tooling is the right answer
      expect(diverged.recoverable).toBe(true);
      const status = await engine.getOperationalStatus();
      expect(status.problems).toContain("chain_round_diverged");
      expect(status.chain.recoverable).toBe(true);
    } finally {
      await engine.close();
    }
  });

  it("calls a starting engine starting rather than a round it does not own", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const gateway = new MockGateway({ now: () => clock.now() });
    // This is what a restart into a live round looks like: the chain is holding a round
    // with player funds in it that this instance has not adopted yet.
    const live = gateway.getBankrollState.bind(gateway);
    gateway.getBankrollState = async () => ({
      ...(await live()),
      hasActiveRound: true,
      activeRoundId: 7
    });
    const persistence = new MemoryPersistence();
    let releaseStartup: (() => void) | undefined;
    const held = new Promise<void>((resolveStartup) => {
      releaseStartup = resolveStartup;
    });
    const originalInitialize = persistence.initialize.bind(persistence);
    persistence.initialize = async () => {
      await held;
      await originalInitialize();
    };
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => Uint8Array.from({ length: 32 }, () => 3),
      uuid: () => `startup-${id++}`
    });
    const started = engine.start();
    try {
      const status = await engine.getOperationalStatus();
      // the chain genuinely holds a round this instance has not adopted, and saying so
      // points an operator at the void tooling for what is only a routine restart
      expect(status.chain.inSync).toBe(false);
      expect(status.chain.recoverable).toBe(true);
      expect(status.problems).toContain("engine_starting");
      expect(status.problems).not.toContain("chain_round_diverged");
    } finally {
      releaseStartup?.();
      await started.catch(() => undefined);
      await engine.close();
    }
  });

  it("reads the bankroll once for the whole operational status", async () => {
    const { engine, scheduler, gateway } = await harness();
    try {
      await scheduler.advance(0);
      const original = gateway.getBankrollState.bind(gateway);
      let reads = 0;
      gateway.getBankrollState = async () => {
        reads += 1;
        return original();
      };
      const status = await engine.getOperationalStatus();
      // The sync view and the solvency checks are halves of one report about one moment.
      // Reading the pool twice let them describe different moments, so an operator reading
      // both could see a pool that disagreed with itself.
      expect(reads).toBe(1);
      expect(status.problems).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("fails readiness when the database lease is gone", async () => {
    // The lease is held on a database session, so a session that is replaced takes the
    // claim with it while the engine keeps running. If another instance has taken the
    // lease it may be settling the same rounds, and two engines paying one bet is the
    // failure this is here to prevent, so it belongs in the readiness set.
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS);
    const gateway = new MockGateway({ now: () => clock.now() });
    let held = true;
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      isLeaseHeld: async () => held,
      uuid: () => `lease-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      expect((await engine.getOperationalStatus()).problems).not.toContain("engine_lease_lost");

      held = false;
      const lost = await engine.getOperationalStatus();
      expect(lost.problems).toContain("engine_lease_lost");
      // a lost lease is not by itself a broken engine, so the phase must stay put and an
      // operator should see the lease rather than a crash
      expect(engine.currentPhase).not.toBe("error");
    } finally {
      await engine.close();
    }
  });

  it("settles the round that was already live, waits the pause out, and resumes on its own", async () => {
    // A pause stops new risk, not new work: the round that is already live still has to
    // settle, and its players still have to be paid. What a pause must not do is let the
    // engine fall over by trying to start the next round into a program that refuses it.
    const appConfig = loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SEED_CHAIN_DEPTH: "4",
      COUNTDOWN_MS: "0",
      ROUND_TICK_MS: "10",
      SETTLEMENT_MS: "0",
      CASH_OUT_REQUEST_MAX_AGE_MS: "30000",
      CASH_OUT_REQUEST_CLOCK_SKEW_MS: "0"
    });
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS);
    const gateway = new MockGateway({ now: () => clock.now() });
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `paused-round-${id++}`
    });
    const settled = async (): Promise<boolean> => {
      for (let step = 0; step < 200; step += 1) {
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (engine.currentRoundState?.status === "settled") {
          return true;
        }
      }
      return false;
    };
    try {
      await engine.start();
      await scheduler.advance(0);
      const live = engine.currentRound;
      expect(live?.roundId).toBe(0);

      // the pause lands while round 0 is still running
      gateway.setPaused(true);
      await scheduler.advance(Math.max(0, (live?.crashAt ?? 0) - (live?.startAt ?? 0)) + 20);
      await flush();

      // the round that was already live still settles
      expect(await settled()).toBe(true);
      expect(engine.currentPhase).toBe("running");
      expect(engine.currentPhase).not.toBe("error");

      // and no new round is started into a program that refuses the write
      expect(engine.currentRound?.roundId ?? 0).toBe(0);
      await flush();
      expect(engine.currentRound?.roundId ?? 0).toBe(0);
      expect((await engine.getOperationalStatus()).problems).toContain("pool_paused");

      // lifting the pause brings the next round up with no restart and no operator action
      gateway.setPaused(false);
      let resumed = false;
      for (let step = 0; step < 20 && !resumed; step += 1) {
        await scheduler.advance(1_000);
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 5));
        resumed = (engine.currentRound?.roundId ?? 0) === 1;
      }
      expect(resumed).toBe(true);
      expect((await engine.getOperationalStatus()).problems).not.toContain("pool_paused");
    } finally {
      await engine.close();
    }
  });

  it("says so when it cannot read the pool pause state, rather than looking unpaused", async () => {
    // Failing open is right: the program refuses to commit a round on a paused pool, so the cost
    // is a rejected transaction and not a round played while paused. Failing open is only
    // defensible if it is visible, because a paused pool that cannot be read looks exactly like
    // one that is not paused, and the symptom is an engine that keeps trying to start rounds
    // which cannot start, with nothing to explain it.
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS);
    const gateway = new MockGateway({ now: () => clock.now() });
    gateway.getBankrollState = async (): Promise<never> => {
      throw new Error("rpc is unreachable");
    };
    const warnings: string[] = [];
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      logger: {
        debug: (): void => undefined,
        info: (): void => undefined,
        warn: (_payload: unknown, message?: string): void => {
          warnings.push(message ?? "");
        },
        error: (): void => undefined
      },
      randomClientSeed: () => clientSeed,
      uuid: () => "pause-unreadable"
    });
    // Called directly rather than through start, because the bankroll refresh happens first and
    // surfaces the same failure on its own terms. The point under test is what this specific
    // catch does, not the order the two reads happen in.
    const deferring = await (
      engine as unknown as { deferWhilePaused(): Promise<boolean> }
    ).deferWhilePaused();
    expect(deferring).toBe(false);
    expect(warnings.some((message) => /pause state/i.test(message))).toBe(true);
  });

  it("reports a paused pool as not serving, and stops saying so when it is lifted", async () => {
    // A pause is an operator action, not a fault. The pool takes no bets, no deposits and no
    // new rounds while paused, so an engine that reported itself healthy would be sending
    // players somewhere that cannot serve them. Settlement and cashouts keep running, which
    // is deliberate: a pause stops new risk rather than freezing players who are owed.
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS);
    const gateway = new MockGateway({ now: () => clock.now() });
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `paused-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      expect((await engine.getOperationalStatus()).problems).not.toContain("pool_paused");

      gateway.setPaused(true);
      const paused = await engine.getOperationalStatus();
      expect(paused.problems).toContain("pool_paused");
      // the pause is the reason, not a symptom of the engine having broken
      expect(paused.problems).not.toContain("engine_phase_error");
      expect(engine.currentPhase).not.toBe("error");

      gateway.setPaused(false);
      const resumed = await engine.getOperationalStatus();
      expect(resumed.problems).not.toContain("pool_paused");
    } finally {
      await engine.close();
    }
  });

  it("flags solvency and reserve problems in the operational status", async () => {
    const { engine, scheduler, gateway } = await harness();
    try {
      await scheduler.advance(0);
      const healthy = await engine.getOperationalStatus();
      expect(healthy.problems).toEqual([]);
      expect(healthy.chain.inSync).toBe(true);
      expect(healthy.dueCashouts).toBe(0);
      expect(healthy.vaultBalanceLamports).toBeGreaterThan(0n);

      const original = gateway.getBankrollState.bind(gateway);
      gateway.getBankrollState = async () => {
        const state = await original();
        return {
          ...state,
          vaultBalanceLamports: 0n,
          bankroll: { ...state.bankroll, activeProfitReserve: 1_000n }
        };
      };
      const degraded = await engine.getOperationalStatus();
      expect(degraded.problems).toContain("vault_below_profit_reserve");
    } finally {
      await engine.close();
    }
  });

  it("pays a cashout that missed the open round, once the crash allows it", async () => {
    // A cashout that cannot land while the round is live is the case the post crash sweep
    // exists for. This gateway refuses every payout until the round has crashed, which is
    // the same thing the program did before it accepted a cashout after a crash.
    class OpenRoundOnlyGateway extends MockGateway {
      public refusals = 0;

      public override async settleCashout(
        input: Parameters<MockGateway["settleCashout"]>[0]
      ): Promise<ChainConfirmation> {
        const state = await this.getRoundState(input.roundId);
        if (state?.status === "active") {
          this.refusals += 1;
          throw new Error("the round is still open");
        }
        return super.settleCashout(input);
      }
    }
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      60_000
    );
    const gateway = new OpenRoundOnlyGateway();
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `post-crash-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      const bet = "missed-the-window";
      gateway.emitBetPlaced({
        roundId: 0,
        player: encodeBase58(new Uint8Array(32).fill(41)),
        amount: 1_000_000n,
        autoCashout: 100,
        reservedProfit: 0n,
        betId: bet,
        signature: encodeBase58(new Uint8Array(64).fill(41)),
        slot: 2
      });
      await flush();
      await scheduler.advance(500);

      const live = engine.currentRound;
      await scheduler.advance(Math.max(0, (live?.crashAt ?? 0) - (live?.startAt ?? 0)) + 1);
      await flush();
      // the crash is held while the payout is owed, then proceeds once the hold expires
      expect(engine.currentRoundState?.status).toBe("active");
      await scheduler.advance(appConfig.CRASH_DRAIN_MAX_HOLD_MS + appConfig.CRASH_DRAIN_RETRY_MS + 50);
      await flush();
      expect(engine.currentRoundState?.status).toBe("crashed");
      // the round really was open when the engine tried to pay, so this is the missed
      // window and not a case that would have been paid anyway
      expect(gateway.refusals).toBeGreaterThan(0);
      expect((await persistence.getBet(bet))?.cashedOutMultiplier).toBeUndefined();

      await scheduler.advance(appConfig.SETTLEMENT_MS + 1_000);
      for (let step = 0; step < 20; step += 1) {
        await scheduler.advance(1_000);
        await flush();
        if ((await persistence.getBet(bet))?.cashedOutMultiplier !== undefined) {
          break;
        }
      }

      // the sweep pays it after the crash rather than writing it off
      const paid = await persistence.getBet(bet);
      expect(paid?.cashedOutMultiplier).toBe(100);
      expect(paid?.payout).toBe(1_000_000n);
      const status = await engine.getOperationalStatus();
      expect(status.unpaidCashouts).toEqual([]);
      expect(status.writtenOffCashouts).toBe(0);
    } finally {
      await engine.close();
    }
  });

  it("keeps an unpaid auto cashout visible because settlement will not pay it", async () => {
    class RejectingCashoutGateway extends MockGateway {
      public override async settleCashout(): Promise<never> {
        throw new Error("chain rejected the cashout");
      }
    }
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      60_000
    );
    const gateway = new RejectingCashoutGateway();
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `stuck-status-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      const bet = "stuck-bet";
      gateway.emitBetPlaced({
        roundId: 0,
        player: encodeBase58(new Uint8Array(32).fill(71)),
        amount: 1_000_000n,
        autoCashout: 100,
        reservedProfit: 0n,
        betId: bet,
        signature: encodeBase58(new Uint8Array(64).fill(71)),
        slot: 2
      });
      await flush();
      await scheduler.advance(500);

      const live = engine.currentRound;
      await scheduler.advance(Math.max(0, (live?.crashAt ?? 0) - (live?.startAt ?? 0)) + 1);
      await flush();
      // the crash is held while the payout is owed, then proceeds once the hold expires
      expect(engine.currentRoundState?.status).toBe("active");
      await scheduler.advance(appConfig.CRASH_DRAIN_MAX_HOLD_MS + appConfig.CRASH_DRAIN_RETRY_MS + 50);
      await flush();
      expect(engine.currentRoundState?.status).toBe("crashed");

      for (let retry = 0; retry < 10; retry += 1) {
        await scheduler.advance(1_000);
        await flush();
        if ((await engine.getOperationalStatus()).unpaidCashouts.length > 0) {
          break;
        }
      }

      // finalize_round pays nothing back, so an unpaid target is a real loss and has
      // to be visible rather than folded into the settlement
      const unpaid = await engine.getOperationalStatus();
      expect(unpaid.unpaidCashouts).toHaveLength(1);
      expect(unpaid.unpaidCashouts[0]).toMatchObject({ roundId: 0, betId: bet });
      expect(unpaid.unpaidCashouts[0]?.lastError).toBeDefined();
      expect(unpaid.problems).toContain("unpaid_cashouts");
      expect((await persistence.getBet(bet))?.claimed).toBe(false);

      // finalization is what writes the entry off, and the mock gateway cannot
      // finalize here, so the flag is set directly to pin the contract: an
      // irreversible loss stays reported but never keeps the service unready
      const recorded = (
        engine as unknown as {
          unpaidAutoCashouts: Map<string, { writtenOff: boolean }>;
        }
      ).unpaidAutoCashouts;
      for (const entry of recorded.values()) {
        entry.writtenOff = true;
      }
      const writtenOff = await engine.getOperationalStatus();
      expect(writtenOff.writtenOffCashouts).toBe(1);
      expect(writtenOff.unpaidCashouts).toHaveLength(1);
      expect(writtenOff.unpaidCashouts[0]?.writtenOff).toBe(true);
      expect(writtenOff.problems).not.toContain("unpaid_cashouts");
      expect(writtenOff.problems).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("counts only auto cashouts that are actually payable in the operational status", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      60_000
    );
    const gateway = new ChainClockGateway({ now: () => clock.now() });
    const chainStartSeconds = 1_700_000_000;
    gateway.startTimestamp = chainStartSeconds;
    // the chain clock never leaves the start second, so settlements stay deferred
    gateway.chainNowMs = chainStartSeconds * 1_000;
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `due-status-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);

      const farBet = "far-target-bet";
      gateway.emitBetPlaced({
        roundId: 0,
        player: encodeBase58(new Uint8Array(32).fill(61)),
        amount: 1_000_000n,
        autoCashout: 1_000_000,
        reservedProfit: 0n,
        betId: farBet,
        signature: encodeBase58(new Uint8Array(64).fill(61)),
        slot: 1
      });
      await flush();
      await scheduler.advance(500);

      const waiting = await engine.getOperationalStatus();
      expect(waiting.dueCashouts).toBe(0);
      expect(waiting.problems).not.toContain("due_cashouts_pending");
      expect((await persistence.getBet(farBet))?.claimed).toBe(false);

      const payableBet = "payable-bet";
      gateway.emitBetPlaced({
        roundId: 0,
        player: encodeBase58(new Uint8Array(32).fill(62)),
        amount: 1_000_000n,
        autoCashout: 100,
        reservedProfit: 0n,
        betId: payableBet,
        signature: encodeBase58(new Uint8Array(64).fill(62)),
        slot: 2
      });
      await flush();
      await scheduler.advance(500);

      // while the round is still live the payout is simply waiting for the crash,
      // so it must not take the service out of rotation
      const waitingForCrash = await engine.getOperationalStatus();
      expect(waitingForCrash.dueCashouts).toBe(1);
      expect(waitingForCrash.problems).not.toContain("due_cashouts_pending");
      expect(waitingForCrash.problems).toEqual([]);
      expect((await persistence.getBet(payableBet))?.claimed).toBe(false);
      expect(gateway.cashoutInputs).toHaveLength(0);

      const dueRound = engine.currentRound;
      const dueDuration = (dueRound?.crashAt ?? 0) - (dueRound?.startAt ?? 0);
      await scheduler.advance(Math.max(0, dueDuration) + 1);
      await flush();
      await scheduler.advance(500);
      expect(engine.currentRoundState?.status).toBe("crashed");

      // after the crash an unpaid cashout is a genuine fault
      // the pre-crash drain pays it as soon as the round crashes
      const drained = await engine.getOperationalStatus();
      expect({
        dueCashouts: drained.dueCashouts,
        claimed: (await persistence.getBet(payableBet))?.claimed,
        problems: drained.problems
      }).toEqual({ dueCashouts: 0, claimed: true, problems: [] });
    } finally {
      await engine.close();
    }
  });

  it("adopts a settlement that landed on chain while this instance was down", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const serverSeed = chain.get(0);
    const clientSeed = await findNonInstantClientSeed(
      serverSeed,
      appConfig.HOUSE_EDGE_BPS,
      60_000
    );
    const startAt = clock.now();
    const round = createRoundRecord({
      roundId: 0,
      commitment: bytesToHex(await seedCommitment(serverSeed)),
      clientCommitment: bytesToHex(await seedCommitment(clientSeed)),
      clientSeed: bytesToHex(clientSeed),
      houseEdgeBps: appConfig.HOUSE_EDGE_BPS,
      createdAt: startAt
    });
    const activeRound = {
      ...round,
      status: "active" as const,
      startAt,
      crashAt: startAt + 60_000,
      updatedAt: startAt
    };
    const persistence = new MemoryPersistence();
    await persistence.createRound(activeRound, "seeded-restart-round");
    const player = encodeBase58(new Uint8Array(32).fill(71));
    const betId = "landed-bet";
    await persistence.createBet({
      id: betId,
      roundId: 0,
      player,
      playerLabel: "restarter",
      amount: 1_000_000n,
      autoCashout: 250,
      createdAt: startAt,
      updatedAt: startAt,
      claimed: false
    });

    const chainGateway = new MockGateway({ now: () => clock.now() });
    await seedActiveRoundOnChain(chainGateway, activeRound);
    chainGateway.emitBetPlaced({
      roundId: 0,
      player,
      amount: 1_000_000n,
      autoCashout: 250,
      reservedProfit: 0n,
      betId,
      signature: encodeBase58(new Uint8Array(64).fill(71)),
      slot: 1
    });
    await chainGateway.settleCashout({
      roundId: 0,
      player,
      betId,
      multiplier: 250,
      elapsedMs: 1_000,
      amount: 1_000_000n,
      payout: 2_500_000n
    });

    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway: chainGateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: () => `adopt-${id++}`
    });
    try {
      await engine.start();
      const adopted = await persistence.getBet(betId);
      expect(adopted?.claimed).toBe(true);
      expect(adopted?.cashedOutMultiplier).toBe(250);
      const restored = await persistence.getRound(0);
      expect(restored?.totalPayout).toBe(2_500_000n);
      expect(chainGateway.cashoutInputs).toHaveLength(1);
    } finally {
      await engine.close();
    }
  });

  it("still ingests bets when the event stream never delivers them", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      60_000
    );
    const gateway = new SilentEventGateway({ now: () => clock.now() });
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `silent-ws-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      expect(engine.currentRoundState?.status).toBe("active");
      expect(gateway.eventDeliveries).toBe(0);

      // placed on chain, but the subscriber never hears about it
      const player = encodeBase58(new Uint8Array(32).fill(81));
      gateway.betPlacedWithoutNotifying({
        roundId: 0,
        player,
        amount: 2_000_000n,
        autoCashout: 500,
        reservedProfit: 0n,
        betId: "polled-bet",
        signature: encodeBase58(new Uint8Array(64).fill(81)),
        slot: 4
      });

      await scheduler.advance(appConfig.CHAIN_BET_POLL_MS + 100);
      await flush();
      const bet = await persistence.getBet("polled-bet");
      expect(bet).toBeDefined();
      expect(bet?.amount).toBe(2_000_000n);
      expect(engine.currentRound?.totalBets).toBe(1);
      expect(engine.currentRound?.totalWagered).toBe(2_000_000n);
    } finally {
      await engine.close();
    }
  });

  it("adopts a round the authority voided on chain and moves on", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const serverSeed = chain.get(0);
    const clientSeed = await findNonInstantClientSeed(
      serverSeed,
      appConfig.HOUSE_EDGE_BPS,
      5_000
    );
    const startAt = clock.now();
    const round = createRoundRecord({
      roundId: 0,
      commitment: bytesToHex(await seedCommitment(serverSeed)),
      clientCommitment: bytesToHex(await seedCommitment(clientSeed)),
      clientSeed: bytesToHex(clientSeed),
      houseEdgeBps: appConfig.HOUSE_EDGE_BPS,
      createdAt: startAt
    });
    const activeRound = {
      ...round,
      status: "active" as const,
      startAt,
      crashAt: startAt + 60_000,
      updatedAt: startAt
    };
    const persistence = new MemoryPersistence();
    await persistence.createRound(activeRound, "seeded-voidable-round");
    const gateway = new VoidedChainGateway({ now: () => clock.now() });
    await seedActiveRoundOnChain(gateway, activeRound);
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: () => `voided-${id++}`
    });
    try {
      await engine.start();
      const adopted = await persistence.getRound(0);
      expect(adopted?.status).toBe("settled");
      expect(adopted?.totalPayout).toBe(0n);
      expect(adopted?.revealedSeed).toBe(bytesToHex(new Uint8Array(32).fill(7)));
      expect(engine.currentRound?.roundId).toBe(1);
      expect(engine.currentRoundState?.status).toBe("countdown");
    } finally {
      await engine.close();
    }
  });

  it("reports the void window for a stranded round this instance does not own", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const serverSeed = chain.get(0);
    const clientSeed = await findNonInstantClientSeed(
      serverSeed,
      appConfig.HOUSE_EDGE_BPS,
      5_000
    );
    const startAt = clock.now();
    const round = createRoundRecord({
      roundId: 0,
      commitment: bytesToHex(await seedCommitment(serverSeed)),
      clientCommitment: bytesToHex(await seedCommitment(clientSeed)),
      clientSeed: bytesToHex(clientSeed),
      houseEdgeBps: appConfig.HOUSE_EDGE_BPS,
      createdAt: startAt
    });
    const activeRound = {
      ...round,
      status: "active" as const,
      startAt,
      crashAt: startAt + 60_000,
      updatedAt: startAt
    };
    const persistence = new MemoryPersistence();
    await persistence.createRound(activeRound, "seeded-stranded-round");
    const gateway = new ChainClockGateway({ now: () => clock.now() });
    await seedActiveRoundOnChain(gateway, activeRound);
    // a round that started well over an hour ago is already past the void grace
    gateway.startTimestamp = Math.floor(clock.now() / 1_000) - 7_200;
    gateway.chainNowMs = clock.now();
    let id = 0;

    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: () => `voidable-${id++}`
    });
    try {
      const status = await engine.getOperationalStatus();
      expect(status.chain.recoverable).toBe(true);
      expect(status.chain.inSync).toBe(false);
      expect(status.chain.voidableAt).toBe(
        gateway.startTimestamp + Math.ceil(3_600_000 / 1_000)
      );
      expect(status.problems).toContain("chain_round_diverged");
    } finally {
      await engine.close();
    }
  });

  it("reports a stranded round with no wagers as reclaimable now", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const serverSeed = chain.get(0);
    const clientSeed = await findNonInstantClientSeed(
      serverSeed,
      appConfig.HOUSE_EDGE_BPS,
      5_000
    );
    const startAt = clock.now();
    const round = createRoundRecord({
      roundId: 0,
      commitment: bytesToHex(await seedCommitment(serverSeed)),
      clientCommitment: bytesToHex(await seedCommitment(clientSeed)),
      clientSeed: bytesToHex(clientSeed),
      houseEdgeBps: appConfig.HOUSE_EDGE_BPS,
      createdAt: startAt
    });
    const crashed = {
      ...round,
      status: "crashed" as const,
      startAt,
      crashAt: startAt + 60_000,
      updatedAt: startAt
    };
    const gateway = new ChainClockGateway({ now: () => clock.now() });
    await seedActiveRoundOnChain(gateway, crashed);
    // crashed but never settled, and nobody bet on it
    await gateway.markCrashed({
      roundId: 0,
      crashAt: crashed.crashAt,
      crashMultiplier: crashed.crashMultiplier ?? 100,
      outcomeDigest: Uint8Array.from({ length: 32 }, (_, index) => index + 3)
    });
    // started a minute ago, so the void grace period has not elapsed
    gateway.startTimestamp = Math.floor(clock.now() / 1_000) - 60;
    gateway.chainNowMs = clock.now();
    expect((await gateway.getRoundState(0))?.status).toBe("crashed");
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: () => `crashed-stranded-${id++}`
    });
    try {
      const status = await engine.getOperationalStatus();
      expect(status.chain.recoverable).toBe(true);
      // a crashed round is closed to further bets and holds no funds, so the program
      // voids it now. Reporting an hour here would leave every later round blocked.
      expect(status.chain.voidableAt).toBe(0);
      expect(status.problems).toContain("chain_round_diverged");
    } finally {
      await engine.close();
    }
  });

  it("refuses to start when the chain is ahead of local persistence", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const gateway = new MockGateway({ now: () => clock.now() });
    for (const roundId of [0, 1]) {
      const clientSeed = await findNonInstantClientSeed(
        chain.get(roundId),
        appConfig.HOUSE_EDGE_BPS,
        5_000
      );
      const record: RoundRecord & { readonly startAt: number; readonly crashAt: number } = {
        ...createRoundRecord({
          roundId,
          commitment: bytesToHex(await seedCommitment(chain.get(roundId))),
          clientCommitment: bytesToHex(await seedCommitment(clientSeed)),
          clientSeed: bytesToHex(clientSeed),
          houseEdgeBps: appConfig.HOUSE_EDGE_BPS,
          createdAt: clock.now()
        }),
        status: "settled",
        revealedSeed: bytesToHex(chain.get(roundId)),
        startAt: clock.now(),
        crashAt: clock.now() + 60_000
      };
      await seedSettledRoundOnChain(gateway, record);
    }
    const persistence = new MemoryPersistence();
    await persistence.createRound(
      {
        ...createRoundRecord({
          roundId: 0,
          commitment: bytesToHex(await seedCommitment(chain.get(0))),
          clientCommitment: bytesToHex(await seedCommitment(Uint8Array.from({ length: 32 }, () => 7))),
          clientSeed: bytesToHex(Uint8Array.from({ length: 32 }, () => 7)),
          houseEdgeBps: appConfig.HOUSE_EDGE_BPS,
          createdAt: clock.now()
        }),
        status: "settled"
      },
      "settled-round-0"
    );
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: () => `diverged-${id++}`
    });
    try {
      await expect(engine.start()).rejects.toThrow(/is ahead of this instance's next round 1/i);
      expect(engine.currentPhase).toBe("stopped");
    } finally {
      await engine.close();
    }
  });

  it("refuses to start when the chain is behind local persistence", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      6,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const persistence = new MemoryPersistence();
    const clientSeed = await findNonInstantClientSeed(
      chain.get(5),
      appConfig.HOUSE_EDGE_BPS,
      5_000
    );
    await persistence.createRound(
      {
        ...createRoundRecord({
          roundId: 5,
          commitment: bytesToHex(await seedCommitment(chain.get(5))),
          clientCommitment: bytesToHex(await seedCommitment(clientSeed)),
          clientSeed: bytesToHex(clientSeed),
          houseEdgeBps: appConfig.HOUSE_EDGE_BPS,
          createdAt: clock.now()
        }),
        status: "settled"
      },
      "settled-round-5"
    );
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway: new MockGateway({ now: () => clock.now() }),
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: () => `stale-chain-${id++}`
    });
    try {
      await expect(engine.start()).rejects.toThrow(/is behind this instance's next round 6/i);
      expect(engine.currentPhase).toBe("stopped");
    } finally {
      await engine.close();
    }
  });

  it("does not repair timing when a freshly started round already has it", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      5_000
    );
    const gateway = new MissingTimingGateway(() => clock.now());
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `timing-fresh-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(appConfig.COUNTDOWN_MS);
      await flush();
      expect(engine.currentRound?.status).toBe("active");
      expect(gateway.repairCalls).toBe(0);
    } finally {
      await engine.close();
    }
  });

  it("reconciles an auto-cashout that landed before the RPC error", async () => {
    const { engine, scheduler, gateway, persistence } = await recoveryHarness("after");
    try {
      await scheduler.advance(0);
      await scheduler.advance(1_000);
      const player = encodeBase58(new Uint8Array(32).fill(5));
      const betId = "reconcile-bet";
      gateway.emitBetPlaced({
        roundId: 0,
        player,
        amount: 1_000_000n,
        autoCashout: 110,
        reservedProfit: 100_000n,
        betId,
        signature: encodeBase58(new Uint8Array(64).fill(5)),
        slot: 1
      });
      await flush();
      await scheduler.advance(2_500);
      const bet = await persistence.getBet(betId);
      expect(gateway.attempts).toBe(1);
      expect(bet?.cashedOutMultiplier).toBe(110);
      expect(bet?.claimed).toBe(true);
    } finally {
      await engine.close();
    }
  });

  it("retries an auto-cashout that failed before submission", async () => {
    const { engine, scheduler, gateway, persistence } = await recoveryHarness("before");
    try {
      await scheduler.advance(0);
      const player = encodeBase58(new Uint8Array(32).fill(6));
      const betId = "retry-bet";
      gateway.emitBetPlaced({
        roundId: 0,
        player,
        amount: 1_000_000n,
        autoCashout: 110,
        reservedProfit: 100_000n,
        betId,
        signature: encodeBase58(new Uint8Array(64).fill(6)),
        slot: 1
      });
      await flush();
      await scheduler.advance(2_500);
      expect(gateway.attempts).toBeGreaterThanOrEqual(2);
      const bet = await persistence.getBet(betId);
      expect(bet?.cashedOutMultiplier).toBe(110);
      expect(bet?.claimed).toBe(true);
    } finally {
      await engine.close();
    }
  });

  it("reconciles a manual cashout that landed before the RPC error", async () => {
    const { engine, scheduler, clock, gateway, persistence } = await recoveryHarness("after");
    try {
      await scheduler.advance(0);
      await scheduler.advance(1_000);
      const secret = randomBytes(32);
      const player = encodeBase58(ed25519.getPublicKey(secret));
      const betId = "manual-reconcile-bet";
      gateway.emitBetPlaced({
        roundId: 0,
        player,
        amount: 1_000_000n,
        autoCashout: 1_000_000,
        reservedProfit: 0n,
        betId,
        signature: encodeBase58(new Uint8Array(64).fill(7)),
        slot: 1
      });
      await flush();
      const result = await engine.processCashout(signedCashout(0, clock.now(), player, secret, "manual-reconcile-nonce"));
      expect(result).toMatchObject({ ok: true });
      expect(gateway.attempts).toBe(1);
      expect((await persistence.getBet(betId))?.claimed).toBe(true);
    } finally {
      await engine.close();
    }
  });

  it("ingests countdown bets once and settles due auto-cashouts before crash", async () => {
    const { engine, scheduler, gateway, persistence } = await harness();
    try {
      const player = encodeBase58(new Uint8Array(32).fill(3));
      const highTargetPlayer = encodeBase58(new Uint8Array(32).fill(4));
      const betId = "event-bet-1";
      const messages: ServerMessage[] = [];
      engine.subscribe((message) => messages.push(message));
      const event = {
        roundId: 0,
        player,
        amount: 1_000_000n,
        autoCashout: 110,
        reservedProfit: 100_000n,
        betId,
        signature: encodeBase58(new Uint8Array(64).fill(1)),
        slot: 1
      };
      gateway.emitBetPlaced(event);
      gateway.emitBetPlaced(event);
      gateway.emitBetPlaced({
        roundId: 0,
        player: highTargetPlayer,
        amount: 1_000_000n,
        autoCashout: 1_000_000,
        reservedProfit: 0n,
        betId: "event-bet-2",
        signature: encodeBase58(new Uint8Array(64).fill(2)),
        slot: 2
      });
      await flush();
      await flush();
      expect(engine.currentRound?.totalWagered).toBe(2_000_000n);
      expect(engine.currentRound?.totalBets).toBe(2);
      expect(messages.filter((message) => message.type === "bet")).toHaveLength(2);
      await scheduler.advance(0);
      await scheduler.advance(2_500);
      const settled = await persistence.getBet(betId);
      expect(settled?.cashedOutMultiplier).toBe(110);
      expect(engine.currentRoundState?.status).toBe("active");
      expect(gateway.cashoutInputs.some((input) => input.betId === betId && input.multiplier === 110)).toBe(true);
      expect(gateway.cashoutInputs.some((input) => input.betId === "event-bet-2")).toBe(false);
      const round = engine.currentRound;
      const duration = (round?.crashAt ?? 0) - (round?.startAt ?? 0);
      await scheduler.advance(duration + 20);
      expect(engine.currentRoundState?.status).toBe("crashed");
      expect(gateway.cashoutInputs.some((input) => input.betId === "event-bet-2")).toBe(false);
      expect((await persistence.getBet(betId))?.cashedOutMultiplier).toBe(110);
    } finally {
      await engine.close();
    }
  });

  it("keeps lifecycle ticks and crash scheduling live during delayed manual settlement", async () => {
    const appConfig = loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SEED_CHAIN_DEPTH: "4",
      COUNTDOWN_MS: "0",
      ROUND_TICK_MS: "50",
      SETTLEMENT_MS: "0",
      CASH_OUT_REQUEST_MAX_AGE_MS: "30000",
      CASH_OUT_REQUEST_CLOCK_SKEW_MS: "0"
    });
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(4, Uint8Array.from({ length: 32 }, (_, index) => index + 1));
    const clientSeed = new Uint8Array(32);
    clientSeed[31] = 1;
    const gateway = new DelayedManualGateway(() => clock.now());
    const persistence = new MemoryPersistence();
    const messages: ServerMessage[] = [];
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `delayed-id-${id++}`
    });
    let cashoutPromise: Promise<unknown> | undefined;
    try {
      await engine.start();
      engine.subscribe((message) => messages.push(message));
      await scheduler.advance(0);
      await scheduler.advance(1_000);
      const secret = randomBytes(32);
      const player = encodeBase58(ed25519.getPublicKey(secret));
      const placedBet = await engine.placeMockBet({ player, amountLamports: 1_000_000n });
      cashoutPromise = engine.processCashout(signedCashout(0, clock.now(), player, secret, "delayed-nonce"));
      await gateway.waitForManualStart();
      const round = engine.currentRound;
      const duration = (round?.crashAt ?? 0) - (round?.startAt ?? 0);
      await scheduler.advance(duration + 20);
      expect(engine.currentPhase).toBe("settling");
      expect(engine.currentRoundState?.status).toBe("crashed");
      expect(messages.filter((message) => message.type === "tick").length).toBeGreaterThan(10);
      expect(gateway.cashoutInputs).toHaveLength(0);
      gateway.release();
      const result = await cashoutPromise;
      expect(result).toMatchObject({ ok: true });
      expect((await persistence.getBet(placedBet.id))?.cashedOutMultiplier).toBe(100);
      let settledStatus: string | undefined;
      await waitFor(() => {
        void persistence.getRound(0).then((record) => {
          settledStatus = record?.status;
        });
        return settledStatus === "settled";
      });
      expect(settledStatus).toBe("settled");
    } finally {
      gateway.release();
      await cashoutPromise?.catch(() => undefined);
      await engine.close();
    }
  });

  it("defers an auto cashout until the chain clock passes the round start", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      5_000
    );
    const gateway = new ChainClockGateway({ now: () => clock.now() });
    const chainStartSeconds = 1_700_000_000;
    gateway.startTimestamp = chainStartSeconds;
    gateway.chainNowMs = chainStartSeconds * 1_000;
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `chain-defer-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      expect(engine.currentRoundState?.status).toBe("active");

      const player = encodeBase58(new Uint8Array(32).fill(11));
      gateway.emitBetPlaced({
        roundId: 0,
        player,
        amount: 1_000_000n,
        autoCashout: 100,
        reservedProfit: 0n,
        betId: "deferred-bet",
        signature: encodeBase58(new Uint8Array(64).fill(9)),
        slot: 1
      });
      await flush();
      await scheduler.advance(2_500);

      expect(
        gateway.cashoutInputs.some((input) => input.betId === "deferred-bet")
      ).toBe(false);
      const pending = await persistence.getBet("deferred-bet");
      expect(pending?.claimed).toBe(false);

      gateway.chainNowMs = (chainStartSeconds + 1) * 1_000;
      await scheduler.advance(2_500);
      await flush();

      const submitted = gateway.cashoutInputs.find((input) => input.betId === "deferred-bet");
      expect(submitted).toBeDefined();
      expect(submitted?.elapsedMs).toBe(1_000);
      expect((await persistence.getBet("deferred-bet"))?.claimed).toBe(true);
    } finally {
      await engine.close();
    }
  });

  it("anchors the tick proof to the chain clock instead of the local clock", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      120_000
    );
    const gateway = new ChainClockGateway({ now: () => clock.now() });
    const chainStartSeconds = 1_700_000_000;
    gateway.startTimestamp = chainStartSeconds;
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `chain-clock-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      expect(engine.currentRoundState?.status).toBe("active");

      // the host clock runs a full round ahead of the validator
      await scheduler.advance(30_000);
      const localElapsed = engine.elapsedMs();
      const chainElapsedSeconds = 3;
      gateway.chainNowMs = (chainStartSeconds + chainElapsedSeconds) * 1_000;

      const player = "11111111111111111111111111111112";
      gateway.emitBetPlaced({
        roundId: 0,
        player,
        amount: 1_000_000n,
        autoCashout: 110,
        reservedProfit: 100_000n,
        betId: "chain-clock-bet",
        signature: encodeBase58(new Uint8Array(64).fill(3)),
        slot: 3
      });
      await flush();
      await scheduler.advance(500);

      const submitted = gateway.cashoutInputs.find(
        (input) => input.betId === "chain-clock-bet"
      );
      expect(submitted).toBeDefined();
      expect(submitted?.elapsedMs).toBe(chainElapsedSeconds * 1_000);
      expect(submitted?.elapsedMs).not.toBe(Math.floor(localElapsed));
    } finally {
      await engine.close();
    }
  });

  it("settles a signed cashout once and rejects a replay", async () => {
    const { engine, scheduler, clock } = await harness();
    try {
      await scheduler.advance(0);
      await scheduler.advance(1_000);
      const secret = randomBytes(32);
      const player = encodeBase58(ed25519.getPublicKey(secret));
      await engine.placeMockBet({ player, amountLamports: 1_000_000n });
      const request = signedCashout(0, clock.now(), player, secret, "nonce-123456");
      const first = await engine.processCashout(request);
      expect(first.ok).toBe(true);
      const second = await engine.processCashout(request);
      expect(second).toEqual({
        ok: false,
        code: "BET_NOT_FOUND",
        message: "No open bet was found for this player"
      });
    } finally {
      await engine.close();
    }
  });

  it("settles a due auto cashout that is still pending when the round crashes", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      1_500
    );
    const gateway = new ChainClockGateway({ now: () => clock.now() });
    const chainStartSeconds = 1_700_000_000;
    gateway.startTimestamp = chainStartSeconds;
    gateway.chainNowMs = (chainStartSeconds + 3_600) * 1_000;
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `pre-crash-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      expect(engine.currentRoundState?.status).toBe("active");

      const crashMultiplier = engine.currentRound?.crashMultiplier ?? 100;
      const player = encodeBase58(new Uint8Array(32).fill(21));
      const betId = "pre-crash-bet";
      gateway.emitBetPlaced({
        roundId: 0,
        player,
        amount: 1_000_000n,
        autoCashout: crashMultiplier,
        reservedProfit: 0n,
        betId,
        signature: encodeBase58(new Uint8Array(64).fill(21)),
        slot: 1
      });
      await flush();

      // the target is only reachable at the crash point, so no earlier tick can pay it
      const duration = (engine.currentRound?.crashAt ?? 0) - (engine.currentRound?.startAt ?? 0);
      await scheduler.advance(duration - 100);
      await flush();
      expect(
        gateway.cashoutInputs.some((input) => input.betId === betId)
      ).toBe(false);

      await scheduler.advance(200);
      await flush();

      expect(engine.currentRoundState?.status).toBe("crashed");
      const submitted = gateway.cashoutInputs.find((input) => input.betId === betId);
      expect(submitted).toBeDefined();
      expect(submitted?.multiplier).toBe(crashMultiplier);
      const settled = await persistence.getBet(betId);
      expect(settled?.claimed).toBe(true);
      expect(settled?.cashedOutMultiplier).toBe(crashMultiplier);
      const expectedPayout = payoutLamports(1_000_000n, crashMultiplier);
      const chainRound = await gateway.getRoundState(0);
      expect(chainRound?.totalPayout).toBe(expectedPayout);
    } finally {
      await engine.close();
    }
  });

  it("pays a bet that lands while the pre-crash drain is running", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      1_500
    );
    const gateway = new LateBetGateway({ now: () => clock.now() });
    const chainStartSeconds = 1_700_000_000;
    gateway.startTimestamp = chainStartSeconds;
    gateway.chainNowMs = (chainStartSeconds + 30) * 1_000;
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `late-bet-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      const crashMultiplier = engine.currentRound?.crashMultiplier ?? 100;
      const firstPlayer = encodeBase58(new Uint8Array(32).fill(41));
      gateway.emitBetPlaced({
        roundId: 0,
        player: firstPlayer,
        amount: 1_000_000n,
        autoCashout: crashMultiplier,
        reservedProfit: 0n,
        betId: "first-bet",
        signature: encodeBase58(new Uint8Array(64).fill(41)),
        slot: 1
      });
      await flush();
      gateway.lateBetId = "late-bet";
      gateway.lateTarget = crashMultiplier;
      gateway.lateAmount = 2_000_000n;

      const duration = (engine.currentRound?.crashAt ?? 0) - (engine.currentRound?.startAt ?? 0);
      await scheduler.advance(duration + 20);
      await flush();

      expect(engine.currentRoundState?.status).toBe("crashed");
      expect((await persistence.getBet("first-bet"))?.claimed).toBe(true);
      expect((await persistence.getBet("late-bet"))?.claimed).toBe(true);
    } finally {
      await engine.close();
    }
  });

  it("pays a due auto cashout that only becomes possible after the crash is held", async () => {
    // the chain refuses the first attempts, which is the case the hold exists for:
    // the payout becomes possible again once more chain time has passed
    class FlakyCashoutGateway extends MockGateway {
      public attempts = 0;

      public override async settleCashout(input: Parameters<MockGateway["settleCashout"]>[0]) {
        this.attempts += 1;
        if (this.attempts <= 2) {
          throw new Error("chain temporarily unavailable");
        }
        return super.settleCashout(input);
      }
    }
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS, 1_500);
    const gateway = new FlakyCashoutGateway();
    // the chain clock has to be past the crash time, otherwise the payout bound is
    // genuinely not met yet and the engine is right to wait
    const chainStartSeconds = 1_700_000_000;
    (gateway as unknown as { startTimestamp: number }).startTimestamp = chainStartSeconds;
    gateway.chainNowMs = (chainStartSeconds + 30) * 1_000;
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `flaky-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      const crashMultiplier = engine.currentRound?.crashMultiplier ?? 100;
      gateway.emitBetPlaced({
        roundId: 0,
        player: encodeBase58(new Uint8Array(32).fill(52)),
        amount: 1_000_000n,
        autoCashout: crashMultiplier,
        reservedProfit: 0n,
        betId: "flaky-bet",
        signature: encodeBase58(new Uint8Array(64).fill(52)),
        slot: 1
      });
      await flush();

      const duration = (engine.currentRound?.crashAt ?? 0) - (engine.currentRound?.startAt ?? 0);
      await scheduler.advance(duration + 20);
      await flush();

      // the crash waited for the payout, and a retry inside the hold succeeded
      expect(engine.currentRoundState?.status).toBe("crashed");
      expect(gateway.attempts).toBeGreaterThan(2);
      expect((await persistence.getBet("flaky-bet"))?.claimed).toBe(true);
      expect(engine.currentRoundState?.status).toBe("crashed");
      expect((await engine.getOperationalStatus()).unpaidCashouts).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("holds the crash for a due auto cashout, then resolves the round anyway", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      1_500
    );
    const gateway = new UnspendableGateway({ now: () => clock.now() });
    const chainStartSeconds = 1_700_000_000;
    gateway.startTimestamp = chainStartSeconds;
    gateway.chainNowMs = (chainStartSeconds + 30) * 1_000;
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `unspendable-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      const crashMultiplier = engine.currentRound?.crashMultiplier ?? 100;
      gateway.emitBetPlaced({
        roundId: 0,
        player: encodeBase58(new Uint8Array(32).fill(51)),
        amount: 1_000_000n,
        autoCashout: crashMultiplier,
        reservedProfit: 0n,
        betId: "stuck-bet",
        signature: encodeBase58(new Uint8Array(64).fill(51)),
        slot: 1
      });
      await flush();

      const duration = (engine.currentRound?.crashAt ?? 0) - (engine.currentRound?.startAt ?? 0);
      await scheduler.advance(duration + 20);
      await flush();

      // the round is still live because a player is owed a payout, and the hold is
      // bounded so a stuck payout can never block the chain
      expect(gateway.attempts).toBeGreaterThan(0);
      expect(engine.currentRoundState?.status).toBe("active");
      expect((await persistence.getBet("stuck-bet"))?.claimed).toBe(false);

      await scheduler.advance(appConfig.CRASH_DRAIN_MAX_HOLD_MS + appConfig.CRASH_DRAIN_RETRY_MS + 50);
      await flush();
      expect(engine.currentRoundState?.status).toBe("crashed");
      expect((await persistence.getBet("stuck-bet"))?.claimed).toBe(false);
    } finally {
      await engine.close();
    }
  });

  it("refuses to settle when the chain crash multiplier disagrees", async () => {
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(
      chain.get(0),
      appConfig.HOUSE_EDGE_BPS,
      5_000
    );
    const gateway = new MismatchedCrashMultiplierGateway(4321, () => clock.now());
    let id = 0;
    const persistence = new MemoryPersistence();
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `multiplier-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      expect(engine.currentRoundState?.status).toBe("active");
      const duration =
        (engine.currentRound?.crashAt ?? 0) - (engine.currentRound?.startAt ?? 0);
      await scheduler.advance(duration + 2);
      expect(engine.currentRoundState?.status).toBe("crashed");
      await scheduler.advance(appConfig.SETTLEMENT_MS);
      await waitFor(() => gateway.settledStateReads === 1);
      expect(gateway.finalizations).toBe(1);
      expect(gateway.settledStateReads).toBe(1);
      expect(engine.currentPhase).toBe("error");
      expect(engine.currentRound?.status).toBe("crashed");
      expect((await persistence.getRound(0))?.status).toBe("crashed");
    } finally {
      await engine.close();
    }
  });

  it("does not accept a cashout at the crash boundary", async () => {
    const { engine, scheduler, clock } = await harness();
    try {
      await scheduler.advance(0);
      await scheduler.advance(1_000);
      const secret = randomBytes(32);
      const player = encodeBase58(ed25519.getPublicKey(secret));
      await engine.placeMockBet({ player, amountLamports: 1_000_000n });
      const round = engine.currentRound;
      const duration = (round?.crashAt ?? 0) - (round?.startAt ?? 0);
      await scheduler.advance(duration);
       const request = signedCashout(0, Math.floor(clock.now()), player, secret, "nonce-boundary");

      const result = await engine.processCashout(request);
      expect(result.ok).toBe(false);
    } finally {
      await engine.close();
    }
  });

  it("finds a bet whose event never arrived, by re-reading the chain", async () => {
    // A bet is on chain whether or not the engine saw the event, and a missed subscription
    // message is an ordinary kind of loss rather than a fault. The pre crash drain and the
    // post crash sweep both re-read the round from the chain for exactly this case. If that
    // read is broken the stake is never ingested at all, so the player cannot be paid by any
    // path, and nothing logs it. The mock answering that read is what makes this testable
    // here rather than only in the chain suite.
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS, 1_500);
    const gateway = new MockGateway();
    const chainStartSeconds = 1_700_000_000;
    (gateway as unknown as { startTimestamp: number }).startTimestamp = chainStartSeconds;
    gateway.chainNowMs = (chainStartSeconds + 60) * 1_000;
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `lost-${id++}`
    });
    const player = encodeBase58(new Uint8Array(32).fill(88));
    try {
      await engine.start();
      await scheduler.advance(0);
      const crashMultiplier = engine.currentRound?.crashMultiplier ?? 100;

      // the bet lands on chain and the event is never delivered, which is what a dropped
      // subscription message looks like to the engine
      gateway.betPlacedWithoutNotifying({
        roundId: 0,
        player,
        amount: 1_000_000n,
        autoCashout: crashMultiplier,
        reservedProfit: 0n,
        betId: "lost-event-bet",
        signature: encodeBase58(new Uint8Array(64).fill(88)),
        slot: 1
      });
      expect(await persistence.getBet("lost-event-bet")).toBeUndefined();

      // with the chain re-read unavailable the engine has no way to learn about it
      gateway.hideBetPlacedEvents = true;
      await scheduler.advance(appConfig.CHAIN_BET_POLL_MS + 10);
      await flush();
      expect(await persistence.getBet("lost-event-bet")).toBeUndefined();

      // and the re-read is the only thing that changes that
      gateway.hideBetPlacedEvents = false;
      await scheduler.advance(appConfig.CHAIN_BET_POLL_MS + 10);
      await flush();
      const recovered = await persistence.getBet("lost-event-bet");
      expect(recovered?.id).toBe("lost-event-bet");
      expect(recovered?.autoCashout).toBe(crashMultiplier);

      // so the stake is on record and can be paid when the round crashes
      const duration = (engine.currentRound?.crashAt ?? 0) - (engine.currentRound?.startAt ?? 0);
      await scheduler.advance(duration + 20);
      for (let step = 0; step < 60; step += 1) {
        await scheduler.advance(appConfig.CRASH_DRAIN_RETRY_MS + 10);
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 10));
        if ((await persistence.getBet("lost-event-bet"))?.claimed === true) {
          break;
        }
      }
      expect((await persistence.getBet("lost-event-bet"))?.claimed).toBe(true);
    } finally {
      await engine.close();
    }
  });

  it("logs rather than discards a bet it has no room to hold", async () => {
    // A bet event for a round the engine has not adopted is held, not ingested, so the bound
    // on that backlog is the point where a bet the player placed on chain stops being seen
    // by this engine. The backfill that normally recovers a missed bet only covers the round
    // the engine is working on, so a bet held for another round is not covered by it. A drop
    // that is silent is the worst kind here: the player's stake is on chain, nothing says
    // otherwise, and the round settles without them.
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS, 1_500);
    const gateway = new MockGateway();
    const errors: { readonly text: string }[] = [];
    const logger = {
      debug: (): void => undefined,
      info: (): void => undefined,
      warn: (): void => undefined,
      error: (payload: unknown, message?: string): void => {
        errors.push({ text: `${message ?? ""} ${JSON.stringify(payload)}` });
      }
    };
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      logger,
      randomClientSeed: () => clientSeed,
      uuid: () => `backlog-${id++}`
    });
    try {
      // an engine that has adopted nothing, so every event is held rather than ingested
      const held = (
        engine as unknown as { pendingBetEvents: readonly unknown[] }
      ).pendingBetEvents;
      const emit = (index: number): void => {
        const playerBytes = new Uint8Array(32);
        playerBytes[0] = 6;
        playerBytes.set(new TextEncoder().encode(`b-${index}`).slice(0, 31), 1);
        const signatureBytes = new Uint8Array(64);
        signatureBytes.set(new TextEncoder().encode(`bs-${index}`).slice(0, 64), 0);
        (
          engine as unknown as {
            enqueueBetEvent: (event: unknown) => void;
          }
        ).enqueueBetEvent({
          roundId: 0,
          player: encodeBase58(playerBytes),
          amount: 1_000n,
          reservedProfit: 0n,
          betId: `backlog-${index}`,
          signature: encodeBase58(signatureBytes),
          slot: index
        });
      };
      for (let index = 0; index < 10_001; index += 1) {
        emit(index);
      }

      expect(held).toHaveLength(10_000);
      // the one past the bound is reported, with the bet it refers to
      expect(errors).toHaveLength(1);
      // the message names the bet, so an operator can go and look for it on chain
      expect(errors[0]?.text).toContain("backlog-10000");
      expect(errors[0]?.text).toContain("not be ingested");
    } finally {
      await engine.close();
    }
  });

  it("cashes out a player who bet early in a busy round", async () => {
    // A cashout request is answered by finding that player's bet in the round. Asking by
    // scanning the round fails for anyone who bet early, because the round's bets come back
    // newest first, so a bet placed before 200 others is not in the page the scan looks at.
    // The player is then told no bet was found for a bet that is on chain and owed, and on
    // the anchor gateway the same request would instead re-import the bet with a fresh
    // createdAt, so the same player gets a different answer depending on the chain.
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS, 1_500);
    const gateway = new MockGateway();
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `busy-${id++}`
    });
    const secret = randomBytes(32);
    const earlyPlayer = encodeBase58(ed25519.getPublicKey(secret));
    try {
      await engine.start();
      await scheduler.advance(0);
      // the player who will ask to cash out bets first
      gateway.emitBetPlaced({
        roundId: 0,
        player: earlyPlayer,
        amount: 1_000_000n,
        // a target above anything this round reaches, so the crash never triggers it and
        // this is only about a manual cashout finding the bet
        autoCashout: 10_000,
        reservedProfit: 0n,
        betId: "early-bet",
        signature: encodeBase58(new Uint8Array(64).fill(61)),
        slot: 1
      });
      await flush();
      // then a crowd of later bets, enough to push theirs out of a page
      for (let index = 0; index < 250; index += 1) {
        const playerBytes = new Uint8Array(32);
        playerBytes[0] = 4;
        playerBytes.set(new TextEncoder().encode(`crowd-${index}`).slice(0, 31), 1);
        const signatureBytes = new Uint8Array(64);
        signatureBytes.set(new TextEncoder().encode(`c-${index}`).slice(0, 64), 0);
        gateway.emitBetPlaced({
          roundId: 0,
          player: encodeBase58(playerBytes),
          amount: 1_000n,
          autoCashout: 10_000,
          reservedProfit: 0n,
          betId: `crowd-${index}`,
          signature: encodeBase58(signatureBytes),
          slot: 2 + index
        });
      }
      await flush();
      await scheduler.advance(1_000);

      // a scan of the newest page genuinely cannot see this player's bet
      const page = await persistence.listBets(0, 200, 0);
      expect(page.some((bet) => bet.id === "early-bet")).toBe(false);
      // asking by the pair does
      expect((await persistence.getOpenBet(0, earlyPlayer))?.id).toBe("early-bet");

      const result = await engine.processCashout(
        signedCashout(0, clock.now(), earlyPlayer, secret, "early-nonce-0001")
      );
      expect(result.ok).toBe(true);
      expect((await persistence.getBet("early-bet"))?.cashedOutMultiplier).toBe(100);
    } finally {
      await engine.close();
    }
  });

  it("keeps the state queue moving while a large post crash sweep is paying players", async () => {
    // The post crash sweep is deliberately not on the state queue, because paying a bet
    // persists its settlement and that re-enters the queue. The reason that matters is a
    // payout that cannot be made: a sweep that runs a few hundred retries with a real
    // deadline between them must not stop the engine answering anything else. A request for
    // a new round, a status read or an incoming bet has to be serviced while the sweep is
    // still working through its list, or the pool stops responding at the exact moment it
    // owes the most people.
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS, 1_500);
    const gateway = new MockGateway();
    const chainStartSeconds = 1_700_000_000;
    (gateway as unknown as { startTimestamp: number }).startTimestamp = chainStartSeconds;
    gateway.chainNowMs = (chainStartSeconds + 60) * 1_000;
    const persistence = new MemoryPersistence();
    let id = 0;
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => clientSeed,
      uuid: () => `busysweep-${id++}`
    });
    try {
      await engine.start();
      await scheduler.advance(0);
      const crashMultiplier = engine.currentRound?.crashMultiplier ?? 100;

      // a round full of players owed, so the sweep has real work to do
      // placed on chain, not written straight into storage: a payout the chain does not
      // know about cannot be made, and this is about the sweep doing real work
      const owedCount = 120;
      for (let index = 0; index < owedCount; index += 1) {
        const playerBytes = new Uint8Array(32);
        playerBytes[0] = 5;
        playerBytes.set(new TextEncoder().encode(`o-${index}`).slice(0, 31), 1);
        const signatureBytes = new Uint8Array(64);
        signatureBytes.set(new TextEncoder().encode(`os-${index}`).slice(0, 64), 0);
        gateway.emitBetPlaced({
          roundId: 0,
          player: encodeBase58(playerBytes),
          amount: 1_000_000n,
          autoCashout: crashMultiplier,
          reservedProfit: 0n,
          betId: `owed-${index}`,
          signature: encodeBase58(signatureBytes),
          slot: 1 + index
        });
      }
      await flush();

      const duration = (engine.currentRound?.crashAt ?? 0) - (engine.currentRound?.startAt ?? 0);
      await scheduler.advance(duration + 20);

      // while the sweep runs, the engine must still answer an unrelated state operation.
      // The status read is not on the queue, so the queue is exercised by a bet arriving,
      // which does go through it, and by the finalize that has to wait behind the sweep.
      let serviced = false;
      const deadlineSteps = 40;
      for (let step = 0; step < deadlineSteps; step += 1) {
        await scheduler.advance(appConfig.CRASH_DRAIN_RETRY_MS + 10);
        await flush();
        // something that needs the state queue, while the sweep is still paying
        await engine.getOperationalStatus();
        // the sweep waits on the chain clock in real time, so this has to hand out real
        // milliseconds too or the sweep is still waiting when the loop gives up
        await new Promise((resolve) => setTimeout(resolve, 120));
        const paid = (await persistence.getRound(0))?.totalPayout ?? 0n;
        if (paid > 0n) {
          serviced = true;
          break;
        }
      }
      // the sweep made progress, which is the point: it did not wedge
      expect(serviced).toBe(true);

      // and it finished the whole list rather than timing out part way
      for (let step = 0; step < 400; step += 1) {
        await scheduler.advance(appConfig.CRASH_DRAIN_RETRY_MS + 10);
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 25));
        if ((await persistence.getRound(0))?.status === "settled") {
          break;
        }
      }
      const settledRound = await persistence.getRound(0);
      expect(settledRound?.status).toBe("settled");
      // every player the round reached was paid
      expect(settledRound?.totalBets).toBe(owedCount);
      expect(settledRound?.totalPayout).toBe(
        BigInt(owedCount) * (1_000_000n * BigInt(crashMultiplier)) / 100n
      );
      expect((await engine.getOperationalStatus()).unpaidCashouts).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("reads a whole round of bets rather than a window of them", async () => {
    // The engine rebuilds who is owed from stored bets, and that read is looking for the bet
    // that was placed first and is still unpaid. A read that returns only the newest page
    // leaves that one out, so the engine carries on knowing nothing about a player it owes.
    // A recording persistence layer makes the read observable, which a plain mock cannot:
    // the point is how many pages the engine asks for, not what it is handed.
    const appConfig = config();
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(
      4,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clientSeed = await findNonInstantClientSeed(chain.get(0), appConfig.HOUSE_EDGE_BPS, 1_500);
    const gateway = new MockGateway();
    const reads: { readonly limit: number; readonly offset: number | undefined }[] = [];
    const recording = new (class extends MemoryPersistence {
      public override async listBets(
        roundId: number | undefined,
        limit: number,
        offset?: number
      ) {
        if (roundId !== undefined) {
          reads.push({ limit, offset });
        }
        return super.listBets(roundId, limit, offset);
      }
    })();
    let id = 0;
    const build = (suffix: string): CrashEngine =>
      new CrashEngine({
        config: appConfig,
        gateway,
        persistence: recording,
        replay: new MemoryReplayProtection(),
        seedChain: chain,
        clock,
        scheduler,
        randomClientSeed: () => clientSeed,
        uuid: () => `paged-${suffix}-${id++}`
      });
    const first = build("1");
    try {
      await first.start();
      await scheduler.advance(0);
      const crashMultiplier = first.currentRound?.crashMultiplier ?? 100;
      // enough bets that a single page cannot hold them all
      for (let index = 0; index < 600; index += 1) {
        const playerBytes = new Uint8Array(32);
        playerBytes[0] = 9;
        playerBytes.set(new TextEncoder().encode(`p-${index}`).slice(0, 31), 1);
        const signatureBytes = new Uint8Array(64);
        signatureBytes.set(new TextEncoder().encode(`q-${index}`).slice(0, 64), 0);
        gateway.emitBetPlaced({
          roundId: 0,
          player: encodeBase58(playerBytes),
          amount: 1_000n,
          // only the last one set an auto cashout the round reaches, so the read has
          // something owed in it to find
          autoCashout: index === 0 ? crashMultiplier : 10_000,
          reservedProfit: 0n,
          betId: `bet-${index}`,
          signature: encodeBase58(signatureBytes),
          slot: 1 + index
        });
      }
      await flush();
      const duration = (first.currentRound?.crashAt ?? 0) - (first.currentRound?.startAt ?? 0);
      await scheduler.advance(duration + 20);
      for (let step = 0; step < 40; step += 1) {
        await scheduler.advance(appConfig.CRASH_DRAIN_RETRY_MS + 10);
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    } finally {
      await first.close();
    }

    reads.length = 0;
    const second = build("2");
    try {
      await second.start();
      for (let step = 0; step < 30; step += 1) {
        await scheduler.advance(1_000);
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      // the read is paged, so it asks for a second page rather than accepting one window
      const offsets = reads.map((read) => read.offset);
      expect(offsets.length).toBeGreaterThan(0);
      expect(new Set(offsets).size).toBeGreaterThan(1);
      expect(reads.every((read) => read.limit === 512)).toBe(true);
      // and the oldest bet, the one only a second page reaches, was paid
      expect((await recording.getBet("bet-0"))?.claimed).toBe(true);
    } finally {
      await second.close();
    }
  });

  it("uses the gateway client seed and on-chain bankroll state", async () => {
    const appConfig = loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SEED_CHAIN_DEPTH: "4",
      COUNTDOWN_MS: "0",
      ROUND_TICK_MS: "10",
      SETTLEMENT_MS: "100000",
      CASH_OUT_REQUEST_MAX_AGE_MS: "30000",
      CASH_OUT_REQUEST_CLOCK_SKEW_MS: "0"
    });
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(4, Uint8Array.from({ length: 32 }, (_, index) => index + 1));
    const gateway = new RecordingMockGateway({
      houseEdgeBps: 333,
      initialBalance: 5_000n,
      initialLpSupply: 10_000n,
      now: () => clock.now()
    });
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      uuid: (() => {
        let id = 0;
        return () => `bankroll-id-${id++}`;
      })()
    });
    try {
      await engine.start();
      const round = engine.currentRound;
      const clientSeed = gateway.clientSeeds.get(0);
      expect(clientSeed).toBeDefined();
      expect(round?.clientSeed).toBe(bytesToHex(clientSeed!));
      expect(round?.clientCommitment).toBe(bytesToHex(await seedCommitment(clientSeed!)));
      expect(round?.houseEdgeBps).toBe(333);
      const bankroll = await engine.getBankrollState();
      expect(bankroll.totalSolStaked).toBe(5_000n);
      expect(bankroll.lpSupply).toBe(10_000n);
      expect(bankroll.exchangeRate).toBe(0.5);
    } finally {
      await engine.close();
    }
  });

  it("separates the mock vault balance from staked bankroll", async () => {
    const gateway = new MockGateway({ initialBalance: 1_000n, initialLpSupply: 1_000n });
    await gateway.initialize();
    await gateway.settleCashout({
      roundId: 0,
      player: "11111111111111111111111111111111",
      betId: "bet-1",
      multiplier: 200,
      elapsedMs: 1,
      amount: 100n,
      payout: 200n
    });
    const state = await gateway.getBankrollState();
    expect(state.bankroll.totalSolStaked).toBe(900n);
    expect(state.vaultBalanceLamports).toBe(800n);
  });

  it("serializes concurrent mock bets exactly once", async () => {
    const { engine, scheduler } = await harness();
    try {
      await scheduler.advance(0);
      const firstPlayer = encodeBase58(new Uint8Array(32).fill(1));
      const secondPlayer = encodeBase58(new Uint8Array(32).fill(2));
      await Promise.all([
        engine.placeMockBet({ player: firstPlayer, amountLamports: 1_000_000n }),
        engine.placeMockBet({ player: secondPlayer, amountLamports: 2_000_000n })
      ]);
      expect(engine.currentRound?.totalWagered).toBe(3_000_000n);
      expect(engine.currentRound?.totalBets).toBe(2);
      await expect(engine.placeMockBet({
        player: firstPlayer,
        amountLamports: 1_000_000n
      })).rejects.toThrow("Bet already exists");
      expect(engine.currentRound?.totalWagered).toBe(3_000_000n);
      expect(engine.currentRound?.totalBets).toBe(2);
    } finally {
      await engine.close();
    }
  });

  it("starts the countdown deadline after commit confirmation", async () => {
    const appConfig = loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SEED_CHAIN_DEPTH: "4",
      COUNTDOWN_MS: "5000",
      ROUND_TICK_MS: "10",
      SETTLEMENT_MS: "100000",
      CASH_OUT_REQUEST_MAX_AGE_MS: "30000",
      CASH_OUT_REQUEST_CLOCK_SKEW_MS: "0"
    });
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const chain = await createSmallSeedChain(4, Uint8Array.from({ length: 32 }, (_, index) => index + 1));
    const gateway = new SlowCommitGateway(clock);
    const engine = new CrashEngine({
      config: appConfig,
      gateway,
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      seedChain: chain,
      clock,
      scheduler,
      randomClientSeed: () => new Uint8Array(32).fill(7),
      uuid: (() => {
        let id = 0;
        return () => `slow-id-${id++}`;
      })()
    });
    try {
      await engine.start();
      const round = engine.currentRound;
      expect(round?.createdAt).toBe(clock.now());
      expect(round?.startAt).toBe(clock.now() + 5000);
    } finally {
      await engine.close();
    }
  });

  it("keeps the curve integer and bounded before broadcasting ticks", async () => {
    const { engine, scheduler } = await harness();
    try {
      await scheduler.advance(0);
      await scheduler.advance(100);
      const tick = engine.getTickState();
      expect(tick.multiplier).toBe(Math.floor(curveMultiplier(tick.elapsedMs)));
      expect(tick.multiplier).toBeGreaterThanOrEqual(100);
    } finally {
      await engine.close();
    }
  });
});
