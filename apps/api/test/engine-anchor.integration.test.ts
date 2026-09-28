import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSmallSeedChain } from "../src/seed-chain.js";
import { confirmSignature } from "./support/confirmation.js";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction
} from "@solana/web3.js";
import { AnchorProvider, BN, Program, Wallet, type Idl } from "@coral-xyz/anchor";
import { describe, expect, it } from "vitest";

import { deriveCrash } from "@crash/shared";

import { loadConfig } from "../src/config.js";
import { CrashEngine } from "../src/engine.js";
import { MemoryPersistence } from "../src/persistence.js";
import { MemoryReplayProtection } from "../src/replay.js";
import { SolanaGateway } from "../src/solana-gateway.js";
import type { Clock, Scheduler, TimerHandle } from "../src/types.js";

const enabled = process.env.CHAIN_E2E === "1";
const describeChain = enabled ? describe : describe.skip;

const required = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is required when CHAIN_E2E=1`);
  }
  return value;
};

const readKeypairPublicKey = (path: string): PublicKey => {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new Error("keypair file is not a byte array");
  }
  const bytes = parsed.filter((value): value is number => typeof value === "number");
  return Keypair.fromSecretKey(Uint8Array.from(bytes)).publicKey;
};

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
    for (let guard = 0; guard < 5_000; guard += 1) {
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
      await drain();
    }
    this.clock.advance(Math.max(0, target - this.clock.monotonic));
    await drain();
  }
}

const drain = async (): Promise<void> => {
  for (let index = 0; index < 64; index += 1) {
    await Promise.resolve();
  }
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
};

const engineErrors: string[] = [];

const silentLogger = {
  debug: (payload: unknown, message?: string): void => {
    if (process.env.E2E_VERBOSE === "1") {
      console.log("engine debug", message ?? "", payload);
    }
  },
  info: (payload: unknown, message?: string): void => {
    if (process.env.E2E_VERBOSE === "1") {
      console.log("engine info", message ?? "", payload);
    }
  },
  warn: (payload: unknown, message?: string): void => {
    if (process.env.E2E_VERBOSE === "1") {
      console.log("engine warn", message ?? "", payload);
    }
  },
  error: (payload: unknown, message?: string): void => {
    engineErrors.push(`${message ?? ""} ${safeErrorText(payload)}`);
    if (process.env.E2E_VERBOSE === "1") {
      console.log("engine error", message ?? "", payload);
    }
  }
};

const describeUnknown = (value: unknown): string => {
  if (value instanceof Error) {
    const nested = value.cause === undefined ? "" : ` <- ${describeUnknown(value.cause)}`;
    return `${value.name}: ${value.message}${nested}`;
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "object" && value !== null) {
    const record = value as { message?: unknown; name?: unknown; code?: unknown };
    if (typeof record.message === "string") {
      return record.message;
    }
    if (typeof record.name === "string") {
      return record.name;
    }
    if (record.code !== undefined) {
      return `code=${describeUnknown(record.code)}`;
    }
    return Object.prototype.toString.call(value);
  }
  return "unknown";
};

const safeErrorText = (payload: unknown): string => {
  if (typeof payload === "object" && payload !== null) {
    const record = payload as { error?: unknown; message?: unknown };
    if (record.error !== undefined) {
      return `error=${describeUnknown(record.error)}`;
    }
    if (record.message !== undefined) {
      return `message=${describeUnknown(record.message)}`;
    }
  }
  return "";
};

describeChain("engine against a local validator", () => {
  it("drives a whole round through the real gateway and program", async () => {
    const terminalDir = mkdtempSync(join(tmpdir(), "crash-engine-seed-"));
    const terminalPath = join(terminalDir, "terminal.json");
    writeFileSync(terminalPath, JSON.stringify([...new Uint8Array(32).fill(3)]));

    const config = loadConfig({
      CHAIN_MODE: "anchor",
      NODE_ENV: "test",
      SOLANA_RPC_URLS: required("CHAIN_E2E_RPC"),
      SOLANA_IDL_PATH: "programs/crash-bankroll/idl/crash_bankroll.json",
      SOLANA_PROGRAM_ID: required("CHAIN_E2E_PROGRAM_ID"),
      SOLANA_HOUSE_POOL: required("CHAIN_E2E_HOUSE_POOL"),
      SOLANA_LP_MINT: required("CHAIN_E2E_LP_MINT"),
      RELAYER_KEYPAIR_PATH: required("CHAIN_E2E_RELAYER_KEYPAIR"),
      ...(process.env.CHAIN_E2E_TICK_SIGNER_KEYPAIR === undefined
        ? {}
        : { TICK_SIGNER_KEYPAIR_PATH: process.env.CHAIN_E2E_TICK_SIGNER_KEYPAIR }),
      SEED_TERMINAL_PATH: terminalPath,
      SEED_CHAIN_DEPTH: "24",
      HOUSE_EDGE_BPS: "500",
      COUNTDOWN_MS: "0",
      ROUND_TICK_MS: "50",
      SETTLEMENT_MS: "0",
      CHAIN_RETRY_ATTEMPTS: "4"
    });

    const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
    const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
    const idl = JSON.parse(
      readFileSync(
        new URL(
          "../../../programs/crash-bankroll/idl/crash_bankroll.json",
          import.meta.url
        ),
        "utf8"
      )
    ) as Idl;
    const startRoundId = Number(process.env.CHAIN_E2E_START_ROUND_ID ?? 0);
    const firstRound = startRoundId;
    const claimRound = startRoundId + 1;
    // the program caps a single payout at max_payout_ratio_bps of the staked total,
    // so the bet has to be sized for the pool it runs against
    const betAmount = Number(process.env.CHAIN_E2E_BET_AMOUNT ?? 10_000_000);
    const claimAmount = Math.floor(betAmount / 2);
    const playerFunding = Number(process.env.CHAIN_E2E_PLAYER_FUNDING_LAMPORTS ?? 2_000_000_000);
    const AUTO_CASHOUT_MULTIPLIER = 200;
    const clock = new ManualClock();
    const scheduler = new ManualScheduler(clock);
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    const persistence = new MemoryPersistence();

    // Fail before anything is written on chain: the program caps a single payout at
    // max_payout_ratio_bps of the staked total, and discovering that only once a round
    // is started leaves a stranded round behind that needs the void grace to clear.
    {
      const readOnly = new Program<Idl>(
        { ...idl, address: required("CHAIN_E2E_PROGRAM_ID") },
        new AnchorProvider(
          new Connection(required("CHAIN_E2E_RPC"), "confirmed"),
          new Wallet(Keypair.generate()),
          { commitment: "confirmed" }
        )
      );
      const accounts = readOnly.account as unknown as {
        housePool: {
          fetch(address: PublicKey): Promise<{
            totalSolStaked: bigint | { toString(): string };
            maxPayoutRatioBps: number | { toString(): string };
          }>;
        };
      };
      const pool = await accounts.housePool.fetch(
        new PublicKey(required("CHAIN_E2E_HOUSE_POOL"))
      );
      const staked = BigInt(pool.totalSolStaked.toString());
      const grossCeiling = (staked * BigInt(pool.maxPayoutRatioBps.toString())) / 10_000n;
      const requiredGross = (BigInt(betAmount) * BigInt(AUTO_CASHOUT_MULTIPLIER)) / 100n;
      expect({
        betAmount,
        requiredGross: requiredGross.toString(),
        grossCeiling: grossCeiling.toString(),
        staked: staked.toString()
      }).toEqual({
        betAmount: Number(requiredGross) <= Number(grossCeiling) ? betAmount : -1,
        requiredGross: requiredGross.toString(),
        grossCeiling: grossCeiling.toString(),
        staked: staked.toString()
      });
    }

    const seedChain = await createSmallSeedChain(
      24,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    // The client seed is otherwise drawn on chain, which makes the crash point random and
    // leaves this test asserting a lost bet on some runs and a paid one on others. The bet
    // below asks for 2x and the assertions that follow are about a bet the round never
    // reached, so the crash point is pinned below that.
    const losingClientSeed = await findClientSeedCrashingBelow(
      seedChain.get(firstRound),
      firstRound,
      config.HOUSE_EDGE_BPS,
      150
    );
    let id = 0;
    const engine = new CrashEngine({
      config,
      gateway,
      logger: silentLogger,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain,
      clock,
      scheduler,
      randomClientSeed: () => losingClientSeed,
      uuid: () => `chain-engine-${id++}`
    });

    try {
      // joining a pool that already has settled history: the engine must adopt the chain cursor
      for (let roundId = 0; roundId < startRoundId; roundId += 1) {
        await persistence.createRound(
          {
            roundId,
            commitment: "00".repeat(32),
            clientCommitment: "00".repeat(32),
            clientSeed: "00".repeat(32),
            revealedSeed: "11".repeat(32),
            houseEdgeBps: config.HOUSE_EDGE_BPS,
            crashMultiplier: 100,
            status: "settled",
            startAt: clock.now(),
            crashAt: clock.now(),
            createdAt: clock.now(),
            updatedAt: clock.now(),
            totalWagered: 0n,
            totalPayout: 0n,
            totalBets: 0
          },
          `seeded-settled-${roundId}`
        );
      }
      const observed: string[] = [];
      engine.subscribe((message) => {
        if (message.type === "round") {
          const status = message.round.status;
          if (observed.at(-1) !== status) {
            observed.push(status);
          }
        }
        if (message.type === "error" && process.env.E2E_VERBOSE === "1") {
          console.log("engine published error", message.code, message.message);
        }
      });
      await engine.start();
      const bankroll = await gateway.getBankrollState();
      expect(bankroll.authority).toBe(
        readKeypairPublicKey(required("CHAIN_E2E_RELAYER_KEYPAIR")).toBase58()
      );
      expect(engine.currentPhase).toBe("countdown");
      expect(engine.currentRound?.roundId).toBe(firstRound);

      await advanceUntil(scheduler, () => engine.currentRoundState?.status === "active", 0);

      const activeState = await gateway.getRoundState(firstRound);
      expect(activeState?.status).toBe("active");
      expect(activeState?.clientSeed).toHaveLength(32);
      const timing = await gateway.getRoundTiming(firstRound);
      expect(timing?.startTimestamp).toBeGreaterThan(0);

      const beforeBet = await gateway.getBankrollState();
      const authority = Keypair.fromSecretKey(
        Uint8Array.from(
          JSON.parse(readFileSync(required("CHAIN_E2E_RELAYER_KEYPAIR"), "utf8")) as number[]
        )
      );
      const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
      const player = Keypair.generate();
      await fundPlayer(connection, authority, player.publicKey, playerFunding);
      await placeRealBet({
        connection,
        idl,
        programId,
        housePool,
        roundId: firstRound,
        player,
        amountLamports: betAmount,
        autoCashout: 200
      });

      await waitUntil(() => (engine.currentRound?.totalBets ?? 0) === 1);
      expect(engine.currentRound?.totalWagered).toBe(BigInt(betAmount));

      const duration = (engine.currentRound?.crashAt ?? 0) - (engine.currentRound?.startAt ?? 0);
      await advanceUntil(scheduler, () => engine.currentRound?.status === "settled", duration + 10);

      const activeIndex = observed.indexOf("active");
      const crashedIndex = observed.indexOf("crashed");
      const settledIndex = observed.indexOf("settled");
      expect(activeIndex).toBeGreaterThanOrEqual(0);
      expect(crashedIndex).toBeGreaterThan(activeIndex);
      expect(settledIndex).toBeGreaterThan(crashedIndex);

      const settledState = await gateway.getRoundState(firstRound);
      expect(settledState?.status).toBe("settled");
      expect(settledState?.crashMultiplier).toBe(engine.currentRound?.crashMultiplier);
      expect(settledState?.revealedSeed).toBeDefined();

      const settledRound = await persistence.getRound(0);
      expect(settledRound?.status).toBe("settled");
      expect(settledRound?.totalBets).toBe(1);
      expect(settledRound?.totalWagered).toBe(BigInt(betAmount));
      expect(settledState?.totalWagered).toBe(BigInt(betAmount));
      expect(settledState?.totalPayout).toBe(0n);

      const afterSettlement = await gateway.getBankrollState();
      expect(afterSettlement.bankroll.activeProfitReserve).toBe(0n);
      expect(afterSettlement.bankroll.activeWagerReserve).toBe(0n);
      expect(afterSettlement.bankroll.totalSolStaked).toBe(
        beforeBet.bankroll.totalSolStaked + BigInt(betAmount)
      );
      expect(afterSettlement.vaultBalanceLamports).toBe(
        beforeBet.vaultBalanceLamports + BigInt(betAmount)
      );

      const operational = await engine.getOperationalStatus();
      expect(operational.queuedWithdrawals).toBe(0n);
      expect(operational.unbondingSeconds).toBeGreaterThan(0);
      expect({ unpaid: operational.unpaidCashouts, errors: engineErrors }).toEqual({
        unpaid: [],
        errors: []
      });
      expect(operational.dueCashouts).toBe(0);
      expect(operational.problems).toEqual([]);

      const stored = await persistence.getRound(firstRound);
      expect(stored?.status).toBe("settled");
      expect(stored?.revealedSeed).toBe(
        Buffer.from(settledState!.revealedSeed!).toString("hex")
      );

      await advanceUntil(
        scheduler,
        () =>
          engine.currentRound?.roundId === claimRound &&
          engine.currentRoundState?.status === "active",
        1_000
      );
      const beforeClaimRound = await gateway.getBankrollState();
      const claimPlayer = Keypair.generate();
      await fundPlayer(connection, authority, claimPlayer.publicKey, playerFunding);
      const claimBalanceBefore = await connection.getBalance(claimPlayer.publicKey, "confirmed");
      await placeRealBet({
        connection,
        idl,
        programId,
        housePool,
        roundId: claimRound,
        player: claimPlayer,
        amountLamports: claimAmount,
        autoCashout: 100
      });
      await waitUntil(
        () => engine.currentRound?.roundId === claimRound && engine.currentRound?.totalBets === 1
      );
      const claimBalanceAfterBet = await connection.getBalance(claimPlayer.publicKey, "confirmed");
      let claimSettled = false;
      const claimDeadline = Date.now() + 120_000;
      while (!claimSettled && Date.now() < claimDeadline) {
        const storedClaimRound = await persistence.getRound(claimRound);
        claimSettled = (storedClaimRound?.totalPayout ?? 0n) === BigInt(claimAmount);
        if (!claimSettled) {
          await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 250));
          await scheduler.advance(250);
        }
      }
      expect(claimSettled).toBe(true);
      const claimBalanceAfter = await connection.getBalance(claimPlayer.publicKey, "confirmed");
      expect(claimBalanceBefore - claimBalanceAfterBet).toBeGreaterThan(0n);
      expect(claimBalanceAfter - claimBalanceAfterBet).toBe(claimAmount);
      const claimedRound = await gateway.getRoundState(claimRound);
      expect(claimedRound?.totalWagered).toBe(BigInt(claimAmount));
      expect(claimedRound?.totalPayout).toBe(BigInt(claimAmount));
      const claimedBet = await gateway.getBetState?.(claimRound, claimPlayer.publicKey.toBase58());
      expect(claimedBet?.claimed).toBe(true);
      expect(claimedBet?.cashedOutMultiplier).toBe(100);
      expect(claimedBet?.payout).toBe(BigInt(claimAmount));
      const afterClaim = await gateway.getBankrollState();
      expect(afterClaim.vaultBalanceLamports).toBe(
        beforeClaimRound.vaultBalanceLamports
      );
      expect(afterClaim.bankroll.totalSolStaked).toBe(
        beforeClaimRound.bankroll.totalSolStaked
      );

      await engine.stop();

      const orphanEngine = new CrashEngine({
        config,
        gateway,
        logger: silentLogger,
        persistence: new MemoryPersistence(),
        replay: new MemoryReplayProtection(),
        seedChain: await createSmallSeedChain(
          24,
          Uint8Array.from({ length: 32 }, (_, index) => index + 9)
        ),
        clock: new ManualClock(),
        scheduler,
        uuid: () => `chain-orphan-${id++}`
      });
      try {
        await expect(orphanEngine.start()).rejects.toThrow(
          new RegExp(
            `round ${claimRound} is still in flight on chain but this instance has no committed server seed`,
            "i"
          )
        );
        expect(orphanEngine.currentPhase).toBe("stopped");
        const afterRefusal = await gateway.getBankrollState();
        expect(afterRefusal.nextRoundId).toBe(claimRound + 1);
        expect(afterRefusal.hasActiveRound).toBe(true);
        expect(afterRefusal.activeRoundId).toBe(claimRound);
        expect((await gateway.getRoundState(firstRound))?.status).toBe("settled");
        const inFlight = await gateway.getRoundState(claimRound);
        expect(inFlight?.status).toBeDefined();
        expect(inFlight?.status).not.toBe("settled");
      } finally {
        await orphanEngine.close();
      }
    } finally {
      await engine.close();
      await gateway.close();
    }
  }, 300_000);
});

interface PlaceBetMethods {
  placeBet: (
    roundId: BN,
    amount: BN,
    autoCashout: BN
  ) => {
    accountsStrict: (accounts: Readonly<Record<string, PublicKey>>) => {
      signers: (signers: readonly Keypair[]) => {
        transaction: () => Promise<Transaction>;
      };
    };
  };
}

const fundPlayer = async (
  connection: Connection,
  authority: Keypair,
  player: PublicKey,
  lamports: number
): Promise<void> => {
  const signature = await connection.sendTransaction(
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: authority.publicKey,
        toPubkey: player,
        lamports
      })
    ),
    [authority]
  );
  await confirmSignature(connection, signature);
};

const placeRealBet = async (input: {
  readonly connection: Connection;
  readonly idl: Idl;
  readonly programId: PublicKey;
  readonly housePool: PublicKey;
  readonly roundId: number;
  readonly player: Keypair;
  readonly amountLamports: number;
  readonly autoCashout: number;
}): Promise<void> => {
  const provider = new AnchorProvider(input.connection, new Wallet(input.player), {
    commitment: "confirmed"
  });
  const program = new Program({ ...input.idl, address: input.programId.toBase58() }, provider);
  // Anchor's rpc() confirms through web3's 30 second default, which is not enough
  // for a hosted devnet rpc and says nothing about whether the bet landed
  const transaction = await (program.methods as unknown as PlaceBetMethods)
    .placeBet(new BN(input.roundId), new BN(input.amountLamports), new BN(input.autoCashout))
    .accountsStrict({
      housePool: input.housePool,
      round: roundPublicKey(input.programId, input.roundId),
      player: input.player.publicKey,
      userBet: betPublicKey(input.programId, input.roundId, input.player.publicKey),
      bankrollVault: bankrollVaultPublicKey(input.housePool, input.programId),
      systemProgram: SystemProgram.programId
    })
    .signers([input.player])
    .transaction();
  transaction.feePayer = input.player.publicKey;
  transaction.recentBlockhash = (await input.connection.getLatestBlockhash("confirmed")).blockhash;
  transaction.sign(input.player);
  const signature = await input.connection.sendRawTransaction(transaction.serialize(), {
    preflightCommitment: "confirmed"
  });
  await confirmSignature(input.connection, signature);
};

const roundPublicKey = (programId: PublicKey, roundId: number): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("round"), new BN(roundId).toArrayLike(Buffer, "le", 8)],
    programId
  )[0];

const bankrollVaultPublicKey = (housePool: PublicKey, programId: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("house-vault"), housePool.toBuffer()],
    programId
  )[0];

const betPublicKey = (programId: PublicKey, roundId: number, player: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [
      Buffer.from("bet"),
      new BN(roundId).toArrayLike(Buffer, "le", 8),
      player.toBuffer()
    ],
    programId
  )[0];

// a public cluster has real slot latency and rate limits, so the waits that poll for
// on chain state are configurable rather than tuned for a local validator
const stateWaitMs = Number(process.env.CHAIN_E2E_STATE_WAIT_MS ?? 60_000);

// A client seed is 32 bytes and the crash point is a hash of it, so searching a few
// thousand candidates lands in the wanted band without any cleverness.
const findClientSeedCrashingBelow = async (
  serverSeed: Uint8Array,
  roundId: number,
  houseEdgeBps: number,
  ceiling: number
): Promise<Uint8Array> => {
  for (let attempt = 0; attempt < 20_000; attempt += 1) {
    const clientSeed = Uint8Array.from({ length: 32 }, (_, index) => (index + attempt) % 251);
    const { crashMultiplier } = await deriveCrash({
      serverSeed,
      clientSeed,
      roundId,
      houseEdgeBps
    });
    if (crashMultiplier <= ceiling) {
      return clientSeed;
    }
  }
  throw new Error(`could not find a client seed that crashes at or below ${ceiling}`);
};

const waitUntil = async (predicate: () => boolean, timeoutMs = stateWaitMs): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  if (!predicate()) {
    throw new Error("Timed out waiting for the expected chain state");
  }
};

const advanceUntil = async (
  scheduler: ManualScheduler,
  predicate: () => boolean,
  stepMs = 1_000,
  timeoutMs = 90_000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await scheduler.advance(stepMs);
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  if (!predicate()) {
    throw new Error("Timed out advancing the engine to the expected state");
  }
};
