import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { crashTimeMs, deriveCrash, seedCommitment, tickMultiplierUpperBound } from "@crash/shared";
import {
  Connection,
  Keypair,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  Transaction
} from "@solana/web3.js";
import { AnchorProvider, BN, Program, Wallet, type Idl } from "@coral-xyz/anchor";
import { createHash } from "node:crypto";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { createSmallSeedChain } from "../src/seed-chain.js";
import { SolanaGateway } from "../src/solana-gateway.js";
import { confirmSignature } from "./support/confirmation.js";

const enabled = process.env.CHAIN_E2E === "1";
interface RatioProgram {
  readonly setRatio: (bps: number) => Promise<string>;
  readonly readRatio: () => Promise<number>;
}

const describeChain = enabled ? describe : describe.skip;

const required = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is required when CHAIN_E2E=1`);
  }
  return value;
};

const bytes = (value: number): Uint8Array => {
  const output = new Uint8Array(32);
  output[31] = value;
  return output;
};

// Every test here commits its round from the same deterministic seed chain, so the server
// seed for a round can be derived rather than threaded through the test, which keeps the
// cleanup below independent of what each test happens to have in scope.
//
// The chain is indexed by the absolute round id, so a chain sized for a pool that starts at
// round zero runs out on a pool that has already been through some rounds. That is fine on a
// throwaway validator and is exactly what made this suite unusable against devnet, where the
// pool keeps the round ids it has already used. The chain is therefore sized from where the
// pool actually is.
let chainDepthCache: number | undefined;

// Read once per run, and that is load bearing rather than lazy. The seed for a round is the
// terminal hashed a fixed number of times, so the depth decides which seed a given round id
// commits to. Recomputing it mid run moves the mapping, and every round already committed is
// then unfinalisable, which strands an active round and makes the next test fail on
// RoundAlreadyActive for what looks like a program problem. One depth per run keeps every round
// consistent; the slack is what stops the chain running out, not the staleness.
const chainDepth = async (): Promise<number> => {
  if (chainDepthCache !== undefined) {
    return chainDepthCache;
  }
  const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
  const authority = authorityKeypair();
  const program = new Program<Idl>(
    { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: required("CHAIN_E2E_PROGRAM_ID") },
    new AnchorProvider(connection, new Wallet(authority), { commitment: "confirmed" })
  );
  const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
  const pool = await housePoolOf(program).fetch(housePool, "confirmed");
  chainDepthCache = Number(pool.nextRoundId) + 32;
  return chainDepthCache;
};

// One funding path for the whole suite, and it tops up to the amount asked for rather than
// sending it every time. Three copies of this lived inside individual tests and each one
// transferred blindly, so funding the same account twice in a run cost twice, and a devnet run
// spent more SOL handing out test money than the pool ever held. The counter is here so the
// cost of a run is a measurement rather than something inferred from a drained balance.
let fundingSpent = 0;
// Printed at the end of the run, because a counter nothing reads is not a measurement. The
// point is that the cost of a suite run is something you can see, rather than something you
// infer later from a devnet wallet that came back empty and a guess about where it went.
export const fundingSpentLamports = (): number => fundingSpent;
const fund = async (
  connection: Connection,
  authority: Keypair,
  target: PublicKey,
  lamports: number
): Promise<void> => {
  const existing = await connection.getBalance(target, "confirmed");
  if (existing >= lamports) {
    return;
  }
  const topUp = lamports - existing;
  const signature = await connection.sendTransaction(
    new Transaction().add(
      SystemProgram.transfer({ fromPubkey: authority.publicKey, toPubkey: target, lamports: topUp })
    ),
    [authority]
  );
  await confirmSignature(connection, signature);
  fundingSpent += topUp;
};

afterAll(() => {
  if (fundingSpent > 0) {
    console.log(`[chain e2e] funded test accounts with ${fundingSpent / 1e9} SOL`);
  }
});

const testServerSeed = (roundId: number, depth: number): Uint8Array => {
  let seed: Uint8Array = seedChainTerminal();
  for (let index = 0; index < depth - 1 - roundId; index += 1) {
    seed = Uint8Array.from(createHash("sha256").update(seed).digest());
  }
  return seed;
};

// A test that commits a round and then fails leaves that round live. On a disposable local
// validator that costs nothing, because the next run starts from an empty pool. Against a
// durable cluster it is permanent: the round holds the pool's only active round slot, and
// voiding it needs the committed server seed, which nothing else has. So every test gives
// the pool back whatever it left behind, passed or failed.
//
// Only a round that took no wagers can be given back, because the program refuses to void
// one that holds bets. A round with wagers in it is left alone and reported, because
// quietly doing something drastic to it would be worse than leaving it alone.
const reclaimStrandedRound = async (): Promise<void> => {
  const gateway = new SolanaGateway({
    config: loadConfig({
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
      // required in anchor mode; nothing here reads it, the seed is derived above
      SEED_TERMINAL_PATH: terminalFile(),
      SEED_CHAIN_DEPTH: String(await chainDepth()),
      // the pool's edge is fixed at creation, so the config has to agree with the chain
      HOUSE_EDGE_BPS: "500"
    }),
    logger: silentLogger
  });
  try {
    await gateway.initialize();
    await reclaimWith(gateway);
  } finally {
    await gateway.close();
  }
};

const reclaimWith = async (gateway: SolanaGateway): Promise<void> => {
  const state = await gateway.getBankrollState();
  if (!state.hasActiveRound) {
    return;
  }
  const roundId = Number(state.activeRoundId);
  const round = await gateway.getRoundState(roundId).catch(() => undefined);
  if (round === undefined || round.status === "settled" || round.status === "voided") {
    return;
  }
  if (round.totalWagered !== 0n) {
    // A crashed round takes the no grace path, which the program gates on total wagered being
    // zero outright, so a crashed round that took wagers cannot be voided however much of it
    // has been paid out. That gate is not about money at risk, it is about the accounting: a
    // void returns wagered less cashed, so voiding a round whose payouts already went out
    // would be a second settlement. Left alone it is recoverable by finalizing, which is the
    // only thing that closes a crashed round holding wagers.
    console.warn(`round ${roundId} holds ${round.totalWagered} wagered and was left alone`);
    return;
  }
  // reclaiming without waiting out the grace needs the round crashed first, and a round
  // holding no wagers exposes no player funds, so the crash point only has to be well formed
  if (round.status !== "crashed") {
    await gateway
      .markCrashed({
        roundId,
        crashAt: 0,
        crashMultiplier: 100,
        outcomeDigest: new Uint8Array(32)
      })
      .catch(() => undefined);
  }
  const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
  const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
  const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
  const authority = authorityKeypair();
  const program = new Program<Idl>(
    { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
    new AnchorProvider(connection, new Wallet(authority), { commitment: "confirmed" })
  );
  await methodsOf(program)
    .voidRound(new BN(roundId), [...testServerSeed(roundId, await chainDepth())])
    .accountsStrict({
      authority: authority.publicKey,
      housePool,
      round: roundPublicKey(programId, roundId),
      roundTiming: roundTimingPublicKey(programId, roundId),
      clock: SYSVAR_CLOCK_PUBKEY
    })
    .rpc();
  console.log(`gave round ${roundId} back`);
};

const readKeypairPublicKey = (path: string): PublicKey => {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new Error("keypair file is not a byte array");
  }
  const bytes = parsed.filter((value): value is number => typeof value === "number");
  return Keypair.fromSecretKey(Uint8Array.from(bytes)).publicKey;
};

const silentLogger = {
  debug: () => undefined,
  warn: () => undefined
};

const authorityKeypair = (): Keypair =>
  Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(readFileSync(required("CHAIN_E2E_RELAYER_KEYPAIR"), "utf8")) as number[]
    )
  );

const roundPublicKey = (programId: PublicKey, roundId: number): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("round"), new BN(roundId).toArrayLike(Buffer, "le", 8)],
    programId
  )[0];

const roundTimingPublicKey = (programId: PublicKey, roundId: number): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("round-timing"), new BN(roundId).toArrayLike(Buffer, "le", 8)],
    programId
  )[0];

interface ChainMethods {
  readonly depositBankroll: (amount: BN) => ChainMethod;
  readonly withdrawBankroll: (lpAmount: BN) => ChainMethod;
  readonly claimWithdrawal: () => ChainMethod;
  readonly setUnbondingPeriod: (seconds: BN) => ChainMethod;
  readonly voidRound: (roundId: BN, revealedSeed: number[]) => ChainMethod;
  readonly placeBet: (roundId: BN, amount: BN, autoCashout: BN) => ChainMethod;
}

interface ChainMethod {
  accountsStrict: (accounts: Readonly<Record<string, PublicKey>>) => {
    rpc: () => Promise<string>;
  };
}

const methodsOf = (program: Program<Idl>): ChainMethods =>
  program.methods as unknown as ChainMethods;

const housePoolOf = (program: Program<Idl>) =>
  (
    program.account as unknown as {
      housePool: {
        fetch: (address: PublicKey, commitment: string) => Promise<Record<string, unknown>>;
      };
    }
  ).housePool;

const toBigIntValue = (value: unknown): bigint =>
  typeof value === "bigint"
    ? value
    : typeof value === "number"
      ? BigInt(value)
      : typeof value === "object" && value !== null && "toString" in value
        ? BigInt((value as { toString: () => string }).toString())
        : BigInt(String(value));

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

const seedChainTerminal = (): Uint8Array => Uint8Array.from({ length: 32 }, (_, index) => index + 77);

const terminalFile = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "crash-seed-terminal-"));
  const path = join(dir, "terminal.json");
  writeFileSync(path, JSON.stringify([...bytes(13)]));
  return path;
};

const betPublicKey = (programId: PublicKey, roundId: number, player: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("bet"), new BN(roundId).toArrayLike(Buffer, "le", 8), player.toBuffer()],
    programId
  )[0];

const withdrawalRequestKey = (
  programId: PublicKey,
  housePool: PublicKey,
  player: PublicKey
): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("withdrawal"), housePool.toBuffer(), player.toBuffer()],
    programId
  )[0];

const fetchHousePool = async (
  program: Program<Idl>,
  housePool: PublicKey
): Promise<{
  unbondingSeconds: number;
  totalSolStaked: bigint;
  totalQueuedWithdrawals: bigint;
}> => {
  const pool = await housePoolOf(program).fetch(housePool, "confirmed");
  return {
    unbondingSeconds: Number(pool.unbondingSeconds),
    totalSolStaked: toBigIntValue(pool.totalSolStaked),
    totalQueuedWithdrawals: toBigIntValue(pool.totalQueuedWithdrawals)
  };
};

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const idlPath = (): string =>
  fileURLToPath(
    new URL("../../../programs/crash-bankroll/idl/crash_bankroll.json", import.meta.url)
  );

describeChain("solana gateway against a local validator", () => {
  // leave the pool the way it was found, so a failed run cannot strand a durable cluster
  afterEach(async () => {
    await reclaimStrandedRound().catch((error: unknown) => {
      console.warn("reclaim failed", error instanceof Error ? error.message : String(error));
    });
  });

  it("drives a full round lifecycle through the committed IDL", async () => {
    const terminalDir = mkdtempSync(join(tmpdir(), "crash-seed-chain-"));
    const terminalPath = join(terminalDir, "terminal.json");
    writeFileSync(terminalPath, JSON.stringify([...bytes(9)]));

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
      SEED_CHAIN_DEPTH: "4",
      HOUSE_EDGE_BPS: "500",
      CHAIN_RETRY_ATTEMPTS: "3"
    });

    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await gateway.initialize();
    try {
      const bankroll = await gateway.getBankrollState();
      expect(bankroll.houseEdgeBps).toBeGreaterThan(0);
      expect(bankroll.bankroll.maxPayoutRatioBps).toBeGreaterThan(0);
      expect(bankroll.bankroll.maxPayoutRatioBps).toBeLessThanOrEqual(10_000);
      expect(bankroll.tickAuthority).toBeDefined();
      expect(bankroll.authority).toBe(
        readKeypairPublicKey(required("CHAIN_E2E_RELAYER_KEYPAIR")).toBase58()
      );
      if (process.env.CHAIN_E2E_TICK_SIGNER_KEYPAIR !== undefined) {
        expect(bankroll.tickAuthority?.toBase58()).toBe(
          readKeypairPublicKey(process.env.CHAIN_E2E_TICK_SIGNER_KEYPAIR).toBase58()
        );
        expect(bankroll.tickAuthority?.toBase58()).not.toBe(bankroll.authority);
      }

      const roundId = 0;
      const lifecycleChain = await createSmallSeedChain(await chainDepth(), seedChainTerminal());
      const serverSeed = lifecycleChain.get(roundId);
      const clientSeed = bytes(3);
      const commitment = await seedCommitment(serverSeed);
      const clientCommitment = await seedCommitment(clientSeed);

      await gateway.commitSeed({
        roundId,
        commitment,
        clientCommitment,
        clientSeed,
        crashMultiplier: 100,
        houseEdgeBps: bankroll.houseEdgeBps
      });
      expect(await gateway.getRoundTiming(roundId)).toBeUndefined();

      await gateway.startRound({ roundId, clientSeed, startAt: 0, crashAt: 0 });
      const timing = await gateway.getRoundTiming(roundId);
      expect(timing?.startTimestamp).toBeGreaterThan(0);
      await expect(gateway.initializeRoundTiming(roundId)).rejects.toThrow();

      const active = await gateway.getRoundState(roundId);
      expect(active?.status).toBe("active");

      // the announced crash point has to be the one the seed produces, so the real
      // derivation is used rather than a placeholder
      const derivation = await deriveCrash({
        serverSeed,
        clientSeed,
        roundId,
        houseEdgeBps: bankroll.houseEdgeBps
      });
      const outcomeDigest = new Uint8Array(32);
      await gateway.markCrashed({
        roundId,
        crashAt: 0,
        crashMultiplier: derivation.crashMultiplier,
        outcomeDigest
      });

      await gateway.finalizeRound({
        roundId,
        revealedSeed: serverSeed,
        commitment,
        outcomeDigest,
        crashMultiplier: derivation.crashMultiplier
      });
      const settled = await gateway.getRoundState(roundId);
      expect(settled?.status).toBe("settled");
      expect(settled?.crashMultiplier).toBe(derivation.crashMultiplier);
      // a round that took no wagers has nothing cashed out, which is what makes it safe for
      // the cleanup to reclaim without asking an operator
      expect(settled?.totalWagered).toBe(0n);
    } finally {
      await gateway.close();
    }
  }, 120_000);

  it("refuses a tick proof that pays more than the bet committed to", async () => {
    const terminalDir = mkdtempSync(join(tmpdir(), "crash-tick-bound-"));
    const terminalPath = join(terminalDir, "terminal.json");
    writeFileSync(terminalPath, JSON.stringify([...bytes(17)]));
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
      SEED_CHAIN_DEPTH: String(await chainDepth()),
      HOUSE_EDGE_BPS: "500"
    });
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await gateway.initialize();
    const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
    const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
    const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
    const authority = authorityKeypair();
    const bettor = Keypair.generate();
    const roundId = (await gateway.getBankrollState()).nextRoundId;
    const chain = await createSmallSeedChain(await chainDepth(), seedChainTerminal());
    const serverSeed = chain.get(roundId);
    const clientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 5);
    const derivation = await deriveCrash({ serverSeed, clientSeed, roundId, houseEdgeBps: 500 });
    const bankrollVault = PublicKey.findProgramAddressSync(
      [Buffer.from("house-vault"), housePool.toBuffer()],
      programId
    )[0];
    const betAmount = 20_000_000;
    const target = 110;
    const overTarget = 150;

    try {
      await connection.sendTransaction(
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: authority.publicKey,
            toPubkey: bettor.publicKey,
            lamports: 400_000_000
          })
        ),
        [authority]
      );
      await gateway.commitSeed({
        roundId,
        commitment: await seedCommitment(serverSeed),
        clientCommitment: await seedCommitment(clientSeed),
        clientSeed,
        crashMultiplier: derivation.crashMultiplier,
        houseEdgeBps: 500
      });
      const nowSeconds = Math.floor(Date.now() / 1_000);
      await gateway.startRound({ roundId, clientSeed, startAt: nowSeconds, crashAt: nowSeconds + 120 });
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 8_000));

      const bettorProgram = new Program<Idl>(
        { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
        new AnchorProvider(connection, new Wallet(bettor), { commitment: "confirmed" })
      );
      await methodsOf(bettorProgram)
        .placeBet(new BN(roundId), new BN(betAmount), new BN(target))
        .accountsStrict({
          housePool,
          round: roundPublicKey(programId, roundId),
          player: bettor.publicKey,
          userBet: betPublicKey(programId, roundId, bettor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId
        })
        .rpc();

      const bet = {
        roundId,
        player: bettor.publicKey.toBase58(),
        betId: betPublicKey(programId, roundId, bettor.publicKey).toBase58(),
        amount: BigInt(betAmount),
        elapsedMs: 8_000
      };
      // a correctly signed proof for a higher multiplier must still be refused on chain
      await expect(
        gateway.settleCashout({
          ...bet,
          multiplier: overTarget,
          payout: (BigInt(betAmount) * BigInt(overTarget)) / 100n
        })
      ).rejects.toThrow();
      expect((await gateway.getBetState?.(roundId, bet.player))?.claimed).toBe(false);

      await gateway.settleCashout({
        ...bet,
        multiplier: target,
        payout: (BigInt(betAmount) * BigInt(target)) / 100n
      });
      const claimed = await gateway.getBetState?.(roundId, bet.player);
      expect(claimed?.claimed).toBe(true);
      expect(claimed?.cashedOutMultiplier).toBe(target);
      expect(claimed?.payout).toBe((BigInt(betAmount) * BigInt(target)) / 100n);

      // a replay of the same proof cannot pay twice
      await expect(
        gateway.settleCashout({
          ...bet,
          multiplier: target,
          payout: (BigInt(betAmount) * BigInt(target)) / 100n
        })
      ).rejects.toThrow();

      await gateway.markCrashed({
        roundId,
        crashAt: nowSeconds + 120,
        crashMultiplier: derivation.crashMultiplier,
        outcomeDigest: derivation.digest
      });
      await gateway.finalizeRound({
        roundId,
        revealedSeed: serverSeed,
        commitment: await seedCommitment(serverSeed),
        outcomeDigest: derivation.digest,
        crashMultiplier: derivation.crashMultiplier
      });
      expect((await gateway.getRoundState(roundId))?.status).toBe("settled");
    } finally {
      await gateway.close();
    }
  }, 300_000);

  it("widens the payout ratio so an ordinary bet fits a small pool", async () => {
    const terminalDir = mkdtempSync(join(tmpdir(), "crash-ratio-"));
    const terminalPath = join(terminalDir, "terminal.json");
    writeFileSync(terminalPath, JSON.stringify([...bytes(23)]));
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
      SEED_CHAIN_DEPTH: String(await chainDepth()),
      HOUSE_EDGE_BPS: "500"
    });
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await gateway.initialize();
    const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
    const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
    const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
    const authority = authorityKeypair();
    const intruder = Keypair.generate();
    const roundId = (await gateway.getBankrollState()).nextRoundId;
    const chain = await createSmallSeedChain(await chainDepth(), seedChainTerminal());
    const serverSeed = chain.get(roundId);
    const clientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 3);
    const derivation = await deriveCrash({ serverSeed, clientSeed, roundId, houseEdgeBps: 500 });
    const bankrollVault = PublicKey.findProgramAddressSync(
      [Buffer.from("house-vault"), housePool.toBuffer()],
      programId
    )[0];
    const stake = await connection.getBalance(bankrollVault, "confirmed");
    const betAmount = 10_000_000;
    const target = 200;
    const gross = (BigInt(betAmount) * BigInt(target)) / 100n;

    const programFor = (wallet: Keypair) =>
      new Program<Idl>(
        { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
        new AnchorProvider(connection, new Wallet(wallet), { commitment: "confirmed" })
      );

    const ratioProgramFor = (wallet: Keypair): RatioProgram => {
      const program = programFor(wallet);
      return {
        setRatio: async (bps: number) =>
          (program as unknown as {
            methods: {
              setMaxPayoutRatio: (value: BN) => {
                accountsStrict: (accounts: Readonly<Record<string, PublicKey>>) => {
                  rpc: () => Promise<string>;
                };
              };
            };
          }).methods
            .setMaxPayoutRatio(new BN(bps))
            .accountsStrict({ authority: wallet.publicKey, housePool })
            .rpc(),
        readRatio: async () => {
          const accounts = program.account as unknown as {
            housePool: {
              fetch(address: PublicKey, commitment: string): Promise<{ maxPayoutRatioBps: number }>;
            };
          };
          const pool = await accounts.housePool.fetch(housePool, "confirmed");
          return Number(pool.maxPayoutRatioBps);
        }
      };
    };

    const authorityRatio = ratioProgramFor(authority);
    const intruderRatio = ratioProgramFor(intruder);
    const restoreRatio = await authorityRatio.readRatio();

    try {
      // tighten the cap until this bet does not fit, whatever the pool size
      const ceilingFor = (bps: number) => (BigInt(stake) * BigInt(bps)) / 10_000n;
      const tooTight = Math.max(
        1,
        Number((gross * 10_000n) / BigInt(stake)) - 1
      );
      await authorityRatio.setRatio(tooTight);
      expect(gross).toBeGreaterThan(ceilingFor(tooTight));

      await connection.sendTransaction(
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: authority.publicKey,
            toPubkey: intruder.publicKey,
            lamports: 400_000_000
          })
        ),
        [authority]
      );
      await gateway.commitSeed({
        roundId,
        commitment: await seedCommitment(serverSeed),
        clientCommitment: await seedCommitment(clientSeed),
        clientSeed,
        crashMultiplier: derivation.crashMultiplier,
        houseEdgeBps: 500
      });
      const nowSeconds = Math.floor(Date.now() / 1_000);
      await gateway.startRound({ roundId, clientSeed, startAt: nowSeconds, crashAt: nowSeconds + 60 });

      const placeBet = async () =>
        methodsOf(programFor(intruder))
          .placeBet(new BN(roundId), new BN(betAmount), new BN(target))
          .accountsStrict({
            housePool,
            round: roundPublicKey(programId, roundId),
            player: intruder.publicKey,
            userBet: betPublicKey(programId, roundId, intruder.publicKey),
            bankrollVault,
            systemProgram: SystemProgram.programId
          })
          .rpc();

      // the cap refuses the bet while it is this tight
      await expect(placeBet()).rejects.toThrow();

      // a live round cannot have its terms changed underneath a player
      await expect(authorityRatio.setRatio(tooTight + 500)).rejects.toThrow();
      expect(await authorityRatio.readRatio()).toBe(tooTight);

      await gateway.markCrashed({
        roundId,
        crashAt: nowSeconds + 60,
        crashMultiplier: derivation.crashMultiplier,
        outcomeDigest: derivation.digest
      });
      await gateway.finalizeRound({
        roundId,
        revealedSeed: serverSeed,
        commitment: await seedCommitment(serverSeed),
        outcomeDigest: derivation.digest,
        crashMultiplier: derivation.crashMultiplier
      });

      // once the round has resolved the authority can widen it, and that is what
      // makes an ordinary bet possible at all
      await authorityRatio.setRatio(tooTight + 500);
      const widened = await authorityRatio.readRatio();
      expect(widened).toBe(tooTight + 500);
      expect(gross).toBeLessThanOrEqual(ceilingFor(widened));

      const secondRound = (await gateway.getBankrollState()).nextRoundId;
      const secondChain = await createSmallSeedChain(await chainDepth(), seedChainTerminal());
      const secondServerSeed = secondChain.get(secondRound);
      const secondClientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 17);
      const secondDerivation = await deriveCrash({
        serverSeed: secondServerSeed,
        clientSeed: secondClientSeed,
        roundId: secondRound,
        houseEdgeBps: 500
      });
      await gateway.commitSeed({
        roundId: secondRound,
        commitment: await seedCommitment(secondServerSeed),
        clientCommitment: await seedCommitment(secondClientSeed),
        clientSeed: secondClientSeed,
        crashMultiplier: secondDerivation.crashMultiplier,
        houseEdgeBps: 500
      });
      const secondNow = Math.floor(Date.now() / 1_000);
      await gateway.startRound({
        roundId: secondRound,
        clientSeed: secondClientSeed,
        startAt: secondNow,
        crashAt: secondNow + 60
      });
      await methodsOf(programFor(intruder))
        .placeBet(new BN(secondRound), new BN(betAmount), new BN(target))
        .accountsStrict({
          housePool,
          round: roundPublicKey(programId, secondRound),
          player: intruder.publicKey,
          userBet: betPublicKey(programId, secondRound, intruder.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId
        })
        .rpc();

      // nor can anyone but the authority
      await expect(intruderRatio.setRatio(500)).rejects.toThrow();

      await gateway.markCrashed({
        roundId: secondRound,
        crashAt: secondNow + 60,
        crashMultiplier: secondDerivation.crashMultiplier,
        outcomeDigest: secondDerivation.digest
      });
      await gateway.finalizeRound({
        roundId: secondRound,
        revealedSeed: secondServerSeed,
        commitment: await seedCommitment(secondServerSeed),
        outcomeDigest: secondDerivation.digest,
        crashMultiplier: secondDerivation.crashMultiplier
      });
    } finally {
      const afterSettle = await authorityRatio.readRatio();
      if (afterSettle !== restoreRatio) {
        await authorityRatio.setRatio(restoreRatio).catch(() => undefined);
      }
      await gateway.close();
    }
  }, 300_000);

  it("pays a cashout that arrives after the crash, but never above the outcome", async () => {
    const terminalDir = mkdtempSync(join(tmpdir(), "crash-late-"));
    const terminalPath = join(terminalDir, "terminal.json");
    writeFileSync(terminalPath, JSON.stringify([...bytes(31)]));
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
      SEED_CHAIN_DEPTH: String(await chainDepth()),
      HOUSE_EDGE_BPS: "500"
    });
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await gateway.initialize();
    const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
    const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
    const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
    const authority = authorityKeypair();
    const bettor = Keypair.generate();
    // the player who sets a target the round cannot reach, and so loses
    const unreachable = Keypair.generate();
    const roundId = (await gateway.getBankrollState()).nextRoundId;
    const chain = await createSmallSeedChain(await chainDepth(), seedChainTerminal());
    const serverSeed = chain.get(roundId);
    // The crash outcome sits in a narrow band above the target, and low enough that
    // waiting for the tick bound to rise above the outcome takes seconds rather than
    // minutes. That matters because the tick bound is checked first, so the crash cap
    // can only be shown to bind once the bound is the more generous of the two.
    // The player asked for 3x. The round crashed well below that, so the honest payout
    // is the outcome itself and the cap is what stops them claiming more than the round
    // produced. With a target below the crash the existing auto cashout guard would
    // refuse first and the cap would never be reached.
    // Two players, because the interesting part is the difference between them. One asks
    // for a target the round reaches before it crashes and is owed a payout. The other
    // asks for one above the outcome, which the round never reached, so that bet is lost
    // and the post crash window must not turn it into a win.
    let clientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 13);
    let derivation = await deriveCrash({ serverSeed, clientSeed, roundId, houseEdgeBps: 500 });
    for (let attempt = 0; attempt < 96; attempt += 1) {
      const crash = derivation.crashMultiplier;
      if (crash > 180 && crash <= 220) {
        break;
      }
      clientSeed = Uint8Array.from({ length: 32 }, (_, index) => (index + attempt + 13) % 251);
      derivation = await deriveCrash({ serverSeed, clientSeed, roundId, houseEdgeBps: 500 });
    }
    const outcome = derivation.crashMultiplier;
    const target = outcome - 20;
    const unreachableTarget = outcome + 60;
    const bankrollVault = PublicKey.findProgramAddressSync(
      [Buffer.from("house-vault"), housePool.toBuffer()],
      programId
    )[0];
    // Size the bets against the pool rather than fixing an amount. The program checks the
    // reserved profit of each bet against one percent of the pool's stake, and that check
    // is per bet rather than across the round, so each bet has to fit on its own. The
    // unreachable target is the binding one because it reserves the most. Half a percent
    // each leaves the two of them inside the limit together.
    const staked = (await gateway.getBankrollState()).bankroll.totalSolStaked;
    const perBetProfitBps = 50n;
    const affordableProfit = (staked * perBetProfitBps) / 10_000n;
    const perBetStake = (affordableProfit * 100n) / BigInt(unreachableTarget - 100);
    const betAmount = Number(perBetStake < 20_000_000n ? perBetStake : 20_000_000n);
    expect(betAmount).toBeGreaterThan(0);
    // enough to cover the bet and the fee on it, rather than a fixed amount that a small
    // pool does not need and a nearly empty treasury cannot spare
    const playerFunding = Number(betAmount) * 2 + 10_000_000;

    try {
      expect(outcome).toBeGreaterThan(target);
      expect(outcome).toBeLessThan(unreachableTarget);
      await connection.sendTransaction(
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: authority.publicKey,
            toPubkey: bettor.publicKey,
            lamports: playerFunding
          }),
          SystemProgram.transfer({
            fromPubkey: authority.publicKey,
            toPubkey: unreachable.publicKey,
            lamports: playerFunding
          })
        ),
        [authority]
      );
      await gateway.commitSeed({
        roundId,
        commitment: await seedCommitment(serverSeed),
        clientCommitment: await seedCommitment(clientSeed),
        clientSeed,
        crashMultiplier: derivation.crashMultiplier,
        houseEdgeBps: 500
      });
      const nowSeconds = Math.floor(Date.now() / 1_000);
      await gateway.startRound({ roundId, clientSeed, startAt: nowSeconds, crashAt: nowSeconds + 300 });
      const startTimestampMs = nowSeconds * 1_000;

      const bettorProgram = new Program<Idl>(
        { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
        new AnchorProvider(connection, new Wallet(bettor), { commitment: "confirmed" })
      );
      await methodsOf(bettorProgram)
        .placeBet(new BN(roundId), new BN(betAmount), new BN(target))
        .accountsStrict({
          housePool,
          round: roundPublicKey(programId, roundId),
          player: bettor.publicKey,
          userBet: betPublicKey(programId, roundId, bettor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId
        })
        .rpc();
      const unreachableProgram = new Program<Idl>(
        { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
        new AnchorProvider(connection, new Wallet(unreachable), { commitment: "confirmed" })
      );
      await methodsOf(unreachableProgram)
        .placeBet(new BN(roundId), new BN(betAmount), new BN(unreachableTarget))
        .accountsStrict({
          housePool,
          round: roundPublicKey(programId, roundId),
          player: unreachable.publicKey,
          userBet: betPublicKey(programId, roundId, unreachable.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId
        })
        .rpc();

      await gateway.markCrashed({
        roundId,
        crashAt: nowSeconds + 120,
        crashMultiplier: derivation.crashMultiplier,
        outcomeDigest: derivation.digest
      });
      expect((await gateway.getRoundState(roundId))?.status).toBe("crashed");

      // the elapsed in the proof has to be the round's real elapsed, not a guess
      // wait until the elapsed puts the tick bound above the outcome, so the crash cap
      // is what refuses a multiplier above it
      const boundTarget = derivation.crashMultiplier + 1;
      const waitFor = Math.ceil(crashTimeMs(boundTarget)) + 2_000;
      const targetWaitMs = startTimestampMs + waitFor;
      for (;;) {
        const now = (await gateway.getChainNowMs?.()) ?? Date.now();
        if (now >= targetWaitMs) {
          break;
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
      }
      const timing = await gateway.getRoundTiming(roundId);
      if (timing === undefined) {
        throw new Error("the round has no timing account, so a late cashout cannot be proved");
      }
      const chainNowMs = (await gateway.getChainNowMs?.()) ?? Date.now();
      const elapsedMs = Math.max(0, Math.floor(chainNowMs - Number(timing.startTimestamp) * 1_000));
      expect(tickMultiplierUpperBound(elapsedMs)).toBeGreaterThanOrEqual(boundTarget);

      const bet = {
        roundId,
        player: bettor.publicKey.toBase58(),
        betId: betPublicKey(programId, roundId, bettor.publicKey).toBase58(),
        amount: BigInt(betAmount),
        elapsedMs
      };

      // the chain's recorded crash point is the one that counts, and it must be what was
      // derived here
      const roundAccount = (bettorProgram.account as unknown as {
        gameRound: {
          fetch(address: PublicKey, commitment: string): Promise<{ crashMultiplier: number }>;
        };
      }).gameRound;
      const recorded = (
        await roundAccount.fetch(roundPublicKey(programId, roundId), "confirmed")
      ).crashMultiplier;
      expect(recorded).toBe(derivation.crashMultiplier);
      expect(outcome).toBe(recorded);

      // A bet whose target the round never reached is lost, and the crash must not turn it
      // into a win. This is the bet that makes the window worth having: without this check
      // the highest target anyone could think of would always win, by waiting.
      const lostBet = {
        roundId,
        player: unreachable.publicKey.toBase58(),
        betId: betPublicKey(programId, roundId, unreachable.publicKey).toBase58(),
        amount: BigInt(betAmount),
        elapsedMs
      };
      let unreachableError: string | undefined;
      try {
        await gateway.settleCashout({
          ...lostBet,
          multiplier: outcome,
          payout: (BigInt(betAmount) * BigInt(outcome)) / 100n
        });
      } catch (error: unknown) {
        unreachableError = error instanceof Error ? error.message : String(error);
      }
      expect(unreachableError ?? "no error").toContain("CashoutTargetNotReached");
      expect((await gateway.getBetState?.(roundId, lostBet.player))?.claimed).toBe(false);

      // and the ceiling is the crash point, so a payout above it is refused even for a bet
      // whose target was reached
      let greedyError: string | undefined;
      try {
        await gateway.settleCashout({
          ...bet,
          multiplier: Math.round(outcome * 1.1),
          payout: (BigInt(betAmount) * BigInt(Math.round(outcome * 1.1))) / 100n
        });
      } catch (error: unknown) {
        greedyError = error instanceof Error ? error.message : String(error);
      }
      expect(greedyError ?? "no error").toContain("InvalidAutoCashout");

      // a target the round did reach is paid, which is the whole point of the window
      await gateway.settleCashout({
        ...bet,
        multiplier: target,
        payout: (BigInt(betAmount) * BigInt(target)) / 100n
      });
      const claimed = await gateway.getBetState?.(roundId, bet.player);
      expect(claimed?.claimed).toBe(true);
      expect(claimed?.cashedOutMultiplier).toBe(target);
      expect(claimed?.payout).toBe((BigInt(betAmount) * BigInt(target)) / 100n);


      // and it cannot be taken twice
      let repeatError: string | undefined;
      try {
        await gateway.settleCashout({
          ...bet,
          multiplier: outcome,
          payout: (BigInt(betAmount) * BigInt(outcome)) / 100n
        });
      } catch (error: unknown) {
        repeatError = error instanceof Error ? error.message : String(error);
      }
      expect(repeatError ?? "no error").toContain("BetAlreadyClaimed");


      // finalizing still settles the accounting correctly with a late payout in it. The
      // lost bet was never cashed out, so its stake is still reserved until settlement
      // releases it, and the house keeps it.
      const beforeFinalize = await gateway.getBankrollState();
      expect(beforeFinalize.bankroll.activeWagerReserve).toBe(BigInt(betAmount));
      await gateway.finalizeRound({
        roundId,
        revealedSeed: serverSeed,
        commitment: await seedCommitment(serverSeed),
        outcomeDigest: derivation.digest,
        crashMultiplier: derivation.crashMultiplier
      });
      const settled = await gateway.getRoundState(roundId);
      expect(settled?.status).toBe("settled");
      expect(settled?.totalPayout).toBe((BigInt(betAmount) * BigInt(target)) / 100n);
      // How much of the wagering has been paid out is what tells a reclaim whether a crashed
      // round still holds anything, since voiding returns wagered less this. Read it back
      // rather than trusting that the field is wired up.
      // Two players staked the same amount and only one of them was paid, the other having set
      // a target the round never reached. Both stakes stay counted as wagered while only the
      // paid one is cashed, which is what a void would subtract: uncashed is wagered less
      // cashed, so a round that counted the refused bet as cashed would return a player's
      // stake to the house on top of having refused to pay it.
      expect(settled?.totalWagered).toBe(BigInt(betAmount) * 2n);
      const accountProgram = new Program<Idl>(
        { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
        new AnchorProvider(
          new Connection(required("CHAIN_E2E_RPC"), "confirmed"),
          new Wallet(authorityKeypair()),
          { commitment: "confirmed" }
        )
      );
      const onChainRound = await (
        accountProgram.account as unknown as {
          gameRound: { fetch: (address: PublicKey, commitment: string) => Promise<Record<string, unknown>> };
        }
      ).gameRound.fetch(roundPublicKey(programId, roundId), "confirmed");
      expect(BigInt(onChainRound.totalCashedStaked as bigint)).toBe(BigInt(betAmount));
      expect(BigInt(onChainRound.totalWagered as bigint)).toBe(BigInt(betAmount) * 2n);
      const afterFinalize = await gateway.getBankrollState();
      expect(afterFinalize.bankroll.activeWagerReserve).toBe(0n);
      expect(afterFinalize.bankroll.activeProfitReserve).toBe(0n);
      expect(afterFinalize.vaultBalanceLamports).toBeGreaterThan(0n);

      // a crash point the seed does not produce can never be settled, which is what
      // makes the cap above meaningful rather than a promise
      const liarRound = (await gateway.getBankrollState()).nextRoundId;
      const liarChain = await createSmallSeedChain(await chainDepth(), seedChainTerminal());
      const liarServerSeed = liarChain.get(liarRound);
      const liarClientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 71);
      const liarDerivation = await deriveCrash({
        serverSeed: liarServerSeed,
        clientSeed: liarClientSeed,
        roundId: liarRound,
        houseEdgeBps: 500
      });
      await gateway.commitSeed({
        roundId: liarRound,
        commitment: await seedCommitment(liarServerSeed),
        clientCommitment: await seedCommitment(liarClientSeed),
        clientSeed: liarClientSeed,
        crashMultiplier: liarDerivation.crashMultiplier,
        houseEdgeBps: 500
      });
      const liarStart = Math.floor(Date.now() / 1_000);
      await gateway.startRound({
        roundId: liarRound,
        clientSeed: liarClientSeed,
        startAt: liarStart,
        crashAt: liarStart + 300
      });
      const liarDigest = new Uint8Array(32).fill(5);
      await gateway.markCrashed({
        roundId: liarRound,
        crashAt: liarStart + 300,
        crashMultiplier: liarDerivation.crashMultiplier + 25,
        outcomeDigest: liarDigest
      });
      let liarError: string | undefined;
      try {
        await gateway.finalizeRound({
          roundId: liarRound,
          revealedSeed: liarServerSeed,
          commitment: await seedCommitment(liarServerSeed),
          outcomeDigest: liarDigest,
          crashMultiplier: liarDerivation.crashMultiplier
        });
      } catch (error: unknown) {
        liarError = error instanceof Error ? error.message : String(error);
      }
      expect(liarError ?? "no error").toContain("CrashMultiplierMismatch");
      // and the round is left for the operator rather than settled on a lie
      expect((await gateway.getRoundState(liarRound))?.status).toBe("crashed");

      // it can never be settled, but nobody bet on it, so the operator reclaims it
      // immediately instead of leaving the pool waiting out a grace period
      const authorityProgram = new Program<Idl>(
        { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
        new AnchorProvider(connection, new Wallet(authority), { commitment: "confirmed" })
      );
      await methodsOf(authorityProgram)
        .voidRound(new BN(liarRound), [...liarServerSeed])
        .accountsStrict({
          authority: authorityKeypair().publicKey,
          housePool,
          round: roundPublicKey(programId, liarRound),
          roundTiming: roundTimingPublicKey(programId, liarRound),
          clock: SYSVAR_CLOCK_PUBKEY
        })
        .rpc();
      expect((await gateway.getRoundState(liarRound))?.status).toBe("voided");
    } finally {
      await gateway.close();
    }
  }, 300_000);

  it("settles an unpaid auto cashout target at the crash outcome", async () => {
    const terminalDir = mkdtempSync(join(tmpdir(), "crash-settle-"));
    const terminalPath = join(terminalDir, "terminal.json");
    writeFileSync(terminalPath, JSON.stringify([...bytes(19)]));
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
      SEED_CHAIN_DEPTH: String(await chainDepth()),
      HOUSE_EDGE_BPS: "500"
    });
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await gateway.initialize();
    const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
    const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
    const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
    const authority = authorityKeypair();
    const bettor = Keypair.generate();
    const roundId = (await gateway.getBankrollState()).nextRoundId;
    const chain = await createSmallSeedChain(await chainDepth(), seedChainTerminal());
    const serverSeed = chain.get(roundId);
    // find a client seed whose crash lands well above a realistic auto cashout target,
    // so the missed payout is clearly a loss rather than a break-even
    const target = 200;
    let clientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 9);
    let derivation = await deriveCrash({ serverSeed, clientSeed, roundId, houseEdgeBps: 500 });
    for (let attempt = 0; attempt < 64 && derivation.crashMultiplier <= target + 50; attempt += 1) {
      clientSeed = Uint8Array.from({ length: 32 }, (_, index) => (index + attempt + 9) % 251);
      derivation = await deriveCrash({ serverSeed, clientSeed, roundId, houseEdgeBps: 500 });
    }
    expect(derivation.crashMultiplier).toBeGreaterThan(target + 50);
    const bankrollVault = PublicKey.findProgramAddressSync(
      [Buffer.from("house-vault"), housePool.toBuffer()],
      programId
    )[0];
    const betAmount = 30_000_000;
    try {
      await connection.sendTransaction(
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: authority.publicKey,
            toPubkey: bettor.publicKey,
            lamports: 400_000_000
          })
        ),
        [authority]
      );
      await gateway.commitSeed({
        roundId,
        commitment: await seedCommitment(serverSeed),
        clientCommitment: await seedCommitment(clientSeed),
        clientSeed,
        crashMultiplier: derivation.crashMultiplier,
        houseEdgeBps: 500
      });
      const nowSeconds = Math.floor(Date.now() / 1_000);
      await gateway.startRound({ roundId, clientSeed, startAt: nowSeconds, crashAt: nowSeconds + 60 });
      const bettorProgram = new Program<Idl>(
        { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
        new AnchorProvider(connection, new Wallet(bettor), { commitment: "confirmed" })
      );
      await methodsOf(bettorProgram)
        .placeBet(new BN(roundId), new BN(betAmount), new BN(target))
        .accountsStrict({
          housePool,
          round: roundPublicKey(programId, roundId),
          player: bettor.publicKey,
          userBet: betPublicKey(programId, roundId, bettor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId
        })
        .rpc();
      await gateway.markCrashed({
        roundId,
        crashAt: nowSeconds + 60,
        crashMultiplier: derivation.crashMultiplier,
        outcomeDigest: derivation.digest
      });
      await gateway.finalizeRound({
        roundId,
        revealedSeed: serverSeed,
        commitment: await seedCommitment(serverSeed),
        outcomeDigest: derivation.digest,
        crashMultiplier: derivation.crashMultiplier
      });
      // finalize_round pays nothing back: it settles the accounting and closes the
      // round. A target the engine failed to pay while the round was live is
      // therefore never paid, which is why the pre-crash drain has to succeed.
      const settled = await gateway.getRoundState(roundId);
      expect(settled?.status).toBe("settled");
      expect(settled?.totalPayout).toBe(0n);
      expect(derivation.crashMultiplier).toBeGreaterThan(target);
      const bet = await gateway.getBetState?.(roundId, bettor.publicKey.toBase58());
      expect(bet?.claimed).toBe(false);
      expect(bet?.cashedOutMultiplier).toBeUndefined();
      const afterUnpaid = await gateway.getBankrollState();
      expect(afterUnpaid.bankroll.activeWagerReserve).toBe(0n);
      expect(afterUnpaid.bankroll.activeProfitReserve).toBe(0n);
    } finally {
      await gateway.close();
    }
  }, 300_000);
  it("keeps the pool solvent while a withdrawal is queued under a live round", async () => {
    const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
    const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
    const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
    const lpMint = new PublicKey(required("CHAIN_E2E_LP_MINT"));
    const authority = authorityKeypair();
    const bankrollVault = PublicKey.findProgramAddressSync(
      [Buffer.from("house-vault"), housePool.toBuffer()],
      programId
    )[0];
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
      SEED_TERMINAL_PATH: terminalFile(),
      SEED_CHAIN_DEPTH: String(await chainDepth()),
      HOUSE_EDGE_BPS: "500"
    });
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await gateway.initialize();

    const depositor = Keypair.generate();
    const bettor = Keypair.generate();
    const roundId = (await gateway.getBankrollState()).nextRoundId;
    const houseEdgeBps = 500;
    const sharedChain = await createSmallSeedChain(await chainDepth(), seedChainTerminal());
    const serverSeed = sharedChain.get(roundId);
    const clientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 61);
    const derivation = await deriveCrash({ serverSeed, clientSeed, roundId, houseEdgeBps });
    const programOf = (wallet: Keypair): Program<Idl> =>
      new Program<Idl>(
        { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
        new AnchorProvider(connection, new Wallet(wallet), { commitment: "confirmed" })
      );
    const vaultOf = (owner: PublicKey): PublicKey =>
      PublicKey.findProgramAddressSync(
        [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), lpMint.toBuffer()],
        ASSOCIATED_TOKEN_PROGRAM_ID
      )[0];

    const depositFor = async (wallet: Keypair, lamports: number): Promise<void> => {
      await fund(connection, authority, wallet.publicKey, 600_000_000);
      await methodsOf(programOf(wallet))
        .depositBankroll(new BN(lamports))
        .accountsStrict({
          housePool,
          lpMint,
          player: wallet.publicKey,
          playerLpTokenAccount: vaultOf(wallet.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          rent: SYSVAR_RENT_PUBKEY
        })
        .rpc();
    };

    try {
      await methodsOf(programOf(authority))
        .setUnbondingPeriod(new BN(2))
        .accountsStrict({ authority: authority.publicKey, housePool })
        .rpc();
      await depositFor(depositor, 400_000_000);
      await fund(connection, authority, bettor.publicKey, 400_000_000);

      await gateway.commitSeed({
        roundId,
        commitment: await seedCommitment(serverSeed),
        clientCommitment: await seedCommitment(clientSeed),
        clientSeed,
        crashMultiplier: derivation.crashMultiplier,
        houseEdgeBps
      });
      const nowSeconds = Math.floor(Date.now() / 1_000);
      await gateway.startRound({ roundId, clientSeed, startAt: nowSeconds, crashAt: nowSeconds + 30 });

      // a real bet holds both reserves while a withdrawal is queued underneath it
      const betAmount = 50_000_000;
      await methodsOf(programOf(bettor))
        .placeBet(new BN(roundId), new BN(betAmount), new BN(200))
        .accountsStrict({
          housePool,
          round: roundPublicKey(programId, roundId),
          player: bettor.publicKey,
          userBet: betPublicKey(programId, roundId, bettor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId
        })
        .rpc();

      const depositorVault = vaultOf(depositor.publicKey);
      const lpBalance = await connection.getTokenAccountBalance(depositorVault, "confirmed");
      await methodsOf(programOf(depositor))
        .withdrawBankroll(new BN(BigInt(lpBalance.value.amount).toString()))
        .accountsStrict({
          housePool,
          lpMint,
          player: depositor.publicKey,
          playerLpTokenAccount: depositorVault,
          withdrawalRequest: withdrawalRequestKey(programId, housePool, depositor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          rent: SYSVAR_RENT_PUBKEY
        })
        .rpc();

      const midRound = await gateway.getBankrollState();
      expect(midRound.bankroll.activeWagerReserve).toBe(BigInt(betAmount));
      expect(midRound.bankroll.activeProfitReserve).toBe(BigInt(betAmount));
      expect(midRound.bankroll.queuedWithdrawals).toBeGreaterThan(0n);
      const vaultBeforeCrash = midRound.vaultBalanceLamports;
      const floorOf = (state: {
        totalSolStaked: bigint;
        activeWagerReserve?: bigint;
        queuedWithdrawals: bigint;
      }): bigint =>
        state.totalSolStaked + (state.activeWagerReserve ?? 0n) + state.queuedWithdrawals;
      expect(vaultBeforeCrash).toBeGreaterThanOrEqual(floorOf(midRound.bankroll));

      await gateway.markCrashed({
        roundId,
        crashAt: nowSeconds + 30,
        crashMultiplier: derivation.crashMultiplier,
        outcomeDigest: derivation.digest
      });
      await gateway.finalizeRound({
        roundId,
        revealedSeed: serverSeed,
        commitment: await seedCommitment(serverSeed),
        outcomeDigest: derivation.digest,
        crashMultiplier: derivation.crashMultiplier
      });

      const afterCrash = await gateway.getBankrollState();
      expect(afterCrash.bankroll.activeWagerReserve).toBe(0n);
      expect(afterCrash.bankroll.activeProfitReserve).toBe(0n);
      expect(afterCrash.bankroll.queuedWithdrawals).toBe(midRound.bankroll.queuedWithdrawals);
      expect(afterCrash.vaultBalanceLamports).toBe(vaultBeforeCrash);
      expect(afterCrash.bankroll.totalSolStaked).toBe(
        midRound.bankroll.totalSolStaked + BigInt(betAmount)
      );
      expect(afterCrash.vaultBalanceLamports).toBeGreaterThanOrEqual(floorOf(afterCrash.bankroll));

      const pending = await gateway.getWithdrawalRequest?.({
        player: depositor.publicKey.toBase58()
      });
      expect(pending?.amount).toBeGreaterThan(0n);
      expect(pending?.claimable).toBe(true);
      expect(pending?.secondsRemaining).toBe(0);
      expect(pending?.unbondAtSeconds).toBeGreaterThan(0);
      expect(
        await gateway.getWithdrawalRequest?.({ player: authority.publicKey.toBase58() })
      ).toBeUndefined();

      const balanceBefore = await connection.getBalance(depositor.publicKey, "confirmed");
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 3_000));
      await methodsOf(programOf(depositor))
        .claimWithdrawal()
        .accountsStrict({
          housePool,
          player: depositor.publicKey,
          withdrawalRequest: withdrawalRequestKey(programId, housePool, depositor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY
        })
        .rpc();

      const claimed = await gateway.getBankrollState();
      expect(claimed.bankroll.queuedWithdrawals).toBe(0n);
      expect(await connection.getBalance(depositor.publicKey, "confirmed")).toBeGreaterThan(balanceBefore);
      expect(claimed.vaultBalanceLamports).toBeLessThan(afterCrash.vaultBalanceLamports);
      expect(afterCrash.vaultBalanceLamports - claimed.vaultBalanceLamports).toBe(pending?.amount);
      expect(
        await gateway.getWithdrawalRequest?.({ player: depositor.publicKey.toBase58() })
      ).toBeUndefined();
    } finally {
      await methodsOf(programOf(authority))
        .setUnbondingPeriod(new BN(1))
        .accountsStrict({ authority: authority.publicKey, housePool })
        .rpc()
        .catch(() => undefined);
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 2_000));
      await methodsOf(programOf(depositor))
        .claimWithdrawal()
        .accountsStrict({
          housePool,
          player: depositor.publicKey,
          withdrawalRequest: withdrawalRequestKey(programId, housePool, depositor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY
        })
        .rpc()
        .catch(() => undefined);
      await methodsOf(programOf(authority))
        .setUnbondingPeriod(new BN(86_400))
        .accountsStrict({ authority: authority.publicKey, housePool })
        .rpc()
        .catch(() => undefined);
      await gateway.close();
    }
  }, 300_000);

  it("pays a cashout owed after the crash while a withdrawal is queued under it", async () => {
    // The post crash window is only safe because a bet's profit is reserved from the
    // moment it is placed, and a withdrawal is measured against that reserve. This is the
    // case the other withdrawal test does not reach: there the bet is paid before the
    // crash, so nothing is owed once the withdrawal is queued.
    const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
    const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
    const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
    const lpMint = new PublicKey(required("CHAIN_E2E_LP_MINT"));
    const authority = authorityKeypair();
    const bankrollVault = PublicKey.findProgramAddressSync(
      [Buffer.from("house-vault"), housePool.toBuffer()],
      programId
    )[0];
    const config = loadConfig({
      CHAIN_MODE: "anchor",
      NODE_ENV: "test",
      SOLANA_RPC_URLS: required("CHAIN_E2E_RPC"),
      SOLANA_IDL_PATH: "programs/crash-bankroll/idl/crash_bankroll.json",
      SOLANA_PROGRAM_ID: programId.toBase58(),
      SOLANA_HOUSE_POOL: housePool.toBase58(),
      SOLANA_LP_MINT: lpMint.toBase58(),
      RELAYER_KEYPAIR_PATH: required("CHAIN_E2E_RELAYER_KEYPAIR"),
      TICK_SIGNER_KEYPAIR_PATH: required("CHAIN_E2E_TICK_SIGNER_KEYPAIR"),
      SEED_TERMINAL_PATH: terminalFile(),
      SEED_CHAIN_DEPTH: String(await chainDepth()),
      HOUSE_EDGE_BPS: "500"
    });
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await gateway.initialize();
    const programOf = (wallet: Keypair): Program<Idl> =>
      new Program<Idl>(
        { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
        new AnchorProvider(connection, new Wallet(wallet), { commitment: "confirmed" })
      );
    const vaultOf = (owner: PublicKey): PublicKey =>
      PublicKey.findProgramAddressSync(
        [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), lpMint.toBuffer()],
        ASSOCIATED_TOKEN_PROGRAM_ID
      )[0];
    // confirmed, because the next instruction debits the account and an unconfirmed
    // transfer reads as a wallet with no record of a prior credit
    const depositor = Keypair.generate();
    const bettor = Keypair.generate();
    const roundId = (await gateway.getBankrollState()).nextRoundId;
    const chain = await createSmallSeedChain(await chainDepth(), seedChainTerminal());
    const serverSeed = chain.get(roundId);
    // twice the stake, so the bet holds a real profit reserve
    const target = 200;
    // a client seed whose derived crash is above the target, because the round has to
    // genuinely have reached it and settlement cross checks the announced point against
    // the seed
    let clientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 88);
    let derivation = await deriveCrash({ serverSeed, clientSeed, roundId, houseEdgeBps: 500 });
    for (let attempt = 0; attempt < 96; attempt += 1) {
      if (derivation.crashMultiplier > target && derivation.crashMultiplier <= 600) {
        break;
      }
      clientSeed = Uint8Array.from({ length: 32 }, (_, index) => (index + attempt + 88) % 251);
      derivation = await deriveCrash({ serverSeed, clientSeed, roundId, houseEdgeBps: 500 });
    }
    const announcedCrash = derivation.crashMultiplier;
    // a modest bet, because what matters here is that a reserve is held, not how large it
    // is, and a bet sized off the whole pool can exceed what a freshly funded wallet has
    const betAmount = 50_000_000;

    try {
      await methodsOf(programOf(authority))
        .setUnbondingPeriod(new BN(2))
        .accountsStrict({ authority: authority.publicKey, housePool })
        .rpc();
      for (const wallet of [depositor, bettor]) {
        await fund(connection, authority, wallet.publicKey, 900_000_000);
      }
      await methodsOf(programOf(depositor))
        .depositBankroll(new BN(400_000_000))
        .accountsStrict({
          housePool,
          lpMint,
          player: depositor.publicKey,
          playerLpTokenAccount: vaultOf(depositor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          rent: SYSVAR_RENT_PUBKEY
        })
        .rpc();

      await gateway.commitSeed({
        roundId,
        commitment: await seedCommitment(serverSeed),
        clientCommitment: await seedCommitment(clientSeed),
        clientSeed,
        crashMultiplier: announcedCrash,
        houseEdgeBps: 500
      });
      const nowSeconds = Math.floor(Date.now() / 1_000);
      await gateway.startRound({ roundId, clientSeed, startAt: nowSeconds, crashAt: nowSeconds + 300 });
      await methodsOf(programOf(bettor))
        .placeBet(new BN(roundId), new BN(betAmount), new BN(target))
        .accountsStrict({
          housePool,
          round: roundPublicKey(programId, roundId),
          player: bettor.publicKey,
          userBet: betPublicKey(programId, roundId, bettor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId
        })
        .rpc();

      // the withdrawal goes in underneath a bet that is still owed, not one already paid
      const midRound = await gateway.getBankrollState();
      expect(midRound.bankroll.activeProfitReserve).toBeGreaterThan(0n);
      const depositorVault = vaultOf(depositor.publicKey);
      const lpBalance = await connection.getTokenAccountBalance(depositorVault, "confirmed");
      await methodsOf(programOf(depositor))
        .withdrawBankroll(new BN((BigInt(lpBalance.value.amount) / 2n).toString()))
        .accountsStrict({
          housePool,
          lpMint,
          player: depositor.publicKey,
          playerLpTokenAccount: depositorVault,
          withdrawalRequest: withdrawalRequestKey(programId, housePool, depositor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          rent: SYSVAR_RENT_PUBKEY
        })
        .rpc();

      // crash before the cashout lands, so the payout happens in the window after it
      await gateway.markCrashed({
        roundId,
        crashAt: nowSeconds + 120,
        crashMultiplier: announcedCrash,
        outcomeDigest: derivation.digest
      });
      expect((await gateway.getBetState?.(roundId, bettor.publicKey.toBase58()))?.claimed).toBe(false);
      const afterCrash = await gateway.getBankrollState();
      // the profit is still reserved, so the queued withdrawal was measured against it
      expect(afterCrash.bankroll.activeProfitReserve).toBeGreaterThan(0n);

      // the program will not pay until its tick bound has reached the target, and that
      // bound runs on the chain clock
      const timing = await gateway.getRoundTiming(roundId);
      if (timing === undefined) {
        throw new Error("the round has no timing account");
      }
      const waitUntilMs = Number(timing.startTimestamp) * 1_000 + crashTimeMs(target) + 2_000;
      for (;;) {
        const now = (await gateway.getChainNowMs?.()) ?? Date.now();
        if (now >= waitUntilMs) {
          break;
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
      }
      const chainNowMs = (await gateway.getChainNowMs?.()) ?? Date.now();
      const elapsedMs = Math.max(0, Math.floor(chainNowMs - Number(timing.startTimestamp) * 1_000));
      expect(tickMultiplierUpperBound(elapsedMs)).toBeGreaterThanOrEqual(target);
      const payout = (BigInt(betAmount) * BigInt(target)) / 100n;
      await gateway.settleCashout({
        roundId,
        player: bettor.publicKey.toBase58(),
        betId: betPublicKey(programId, roundId, bettor.publicKey).toBase58(),
        amount: BigInt(betAmount),
        multiplier: target,
        elapsedMs,
        payout
      });

      // the player is paid and the pool is still able to honour what it owes
      const claimed = await gateway.getBetState?.(roundId, bettor.publicKey.toBase58());
      expect(claimed?.claimed).toBe(true);
      const settled = await gateway.getBankrollState();
      expect(settled.bankroll.activeProfitReserve).toBe(0n);
      expect(settled.bankroll.queuedWithdrawals).toBeGreaterThan(0n);
      const queued = await gateway.getWithdrawalRequest?.({
        player: depositor.publicKey.toBase58()
      });
      expect(queued?.amount).toBeGreaterThan(0n);
      // the stake leaves the pool with the bet when the player is paid, while the whole
      // payout comes out of the vault, and the queue underneath is still honoured
      expect(settled.bankroll.totalSolStaked).toBe(
        afterCrash.bankroll.totalSolStaked - BigInt(betAmount)
      );
      expect(settled.vaultBalanceLamports).toBe(afterCrash.vaultBalanceLamports - payout);
      expect(settled.vaultBalanceLamports).toBeGreaterThanOrEqual(
        settled.bankroll.totalSolStaked + settled.bankroll.queuedWithdrawals
      );

      // settle the round, because it took wagers and so cannot be given back the way a
      // round with none can, and an unsettled round blocks every later one
      await gateway.finalizeRound({
        roundId,
        revealedSeed: serverSeed,
        commitment: await seedCommitment(serverSeed),
        outcomeDigest: derivation.digest,
        crashMultiplier: announcedCrash
      });
      expect((await gateway.getRoundState(roundId))?.status).toBe("settled");
    } finally {
      // a failure before the round was settled would otherwise block every later test
      await gateway
        .finalizeRound({
          roundId,
          revealedSeed: serverSeed,
          commitment: await seedCommitment(serverSeed),
          outcomeDigest: derivation.digest,
          crashMultiplier: announcedCrash
        })
        .catch(() => undefined);
      await methodsOf(programOf(authority))
        .setUnbondingPeriod(new BN(86_400))
        .accountsStrict({ authority: authority.publicKey, housePool })
        .rpc()
        .catch(() => undefined);
      await methodsOf(programOf(depositor))
        .claimWithdrawal()
        .accountsStrict({
          housePool,
          player: depositor.publicKey,
          withdrawalRequest: withdrawalRequestKey(programId, housePool, depositor.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY
        })
        .rpc()
        .catch(() => undefined);
      await gateway.close();
    }
  }, 300_000);

  it("runs a withdrawal through unbonding before paying out", async () => {
    const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
    const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
    const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
    const lpMint = new PublicKey(required("CHAIN_E2E_LP_MINT"));
    const authority = authorityKeypair();
    const player = Keypair.generate();
    const bankrollVault = PublicKey.findProgramAddressSync(
      [Buffer.from("house-vault"), housePool.toBuffer()],
      programId
    )[0];
    const playerVault = PublicKey.findProgramAddressSync(
      [player.publicKey.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), lpMint.toBuffer()],
      ASSOCIATED_TOKEN_PROGRAM_ID
    )[0];

    const programOf = (wallet: Keypair): Program<Idl> =>
      new Program<Idl>(
        { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
        new AnchorProvider(connection, new Wallet(wallet), { commitment: "confirmed" })
      );
    const playerProgram = programOf(player);
    const authorityProgram = programOf(authority);


    try {
      // a one second window makes the unbonding boundary reachable inside the test
      await methodsOf(authorityProgram)
        .setUnbondingPeriod(new BN(1))
        .accountsStrict({ authority: authority.publicKey, housePool })
        .rpc();
      const configured = await fetchHousePool(programOf(authority), housePool);
      expect(configured.unbondingSeconds).toBe(1);

      await fund(connection, authority, player.publicKey, 500_000_000);
      const depositAmount = 200_000_000;
      await methodsOf(playerProgram)
        .depositBankroll(new BN(depositAmount))
        .accountsStrict({
          housePool,
          lpMint,
          player: player.publicKey,
          playerLpTokenAccount: playerVault,
          bankrollVault,
          systemProgram: SystemProgram.programId,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          rent: SYSVAR_RENT_PUBKEY
        })
        .rpc();

      const lpBalance = await connection.getTokenAccountBalance(playerVault, "confirmed");
      expect(BigInt(lpBalance.value.amount)).toBeGreaterThan(0n);
      const stakedBefore = (await fetchHousePool(authorityProgram, housePool)).totalSolStaked;

      await methodsOf(playerProgram)
        .withdrawBankroll(new BN(BigInt(lpBalance.value.amount).toString()))
        .accountsStrict({
          housePool,
          lpMint,
          player: player.publicKey,
          playerLpTokenAccount: playerVault,
          withdrawalRequest: withdrawalRequestKey(programId, housePool, player.publicKey),
          bankrollVault,
          systemProgram: SystemProgram.programId,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          rent: SYSVAR_RENT_PUBKEY
        })
        .rpc();

      const queued = await fetchHousePool(authorityProgram, housePool);
      expect(queued.totalQueuedWithdrawals).toBeGreaterThan(0n);
      expect(queued.totalSolStaked).toBeLessThan(stakedBefore);
      expect(
        (await connection.getTokenAccountBalance(playerVault, "confirmed")).value.amount
      ).toBe("0");

      await expect(
        methodsOf(playerProgram)
          .withdrawBankroll(new BN(1))
          .accountsStrict({
            housePool,
            lpMint,
            player: player.publicKey,
            playerLpTokenAccount: playerVault,
            withdrawalRequest: withdrawalRequestKey(programId, housePool, player.publicKey),
            bankrollVault,
            systemProgram: SystemProgram.programId,
            tokenProgram: TOKEN_PROGRAM_ID,
            associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
            rent: SYSVAR_RENT_PUBKEY
          })
          .rpc()
      ).rejects.toThrow();

      const balanceBefore = await connection.getBalance(player.publicKey, "confirmed");
      const claimAccounts = {
        housePool,
        player: player.publicKey,
        withdrawalRequest: withdrawalRequestKey(programId, housePool, player.publicKey),
        bankrollVault,
        systemProgram: SystemProgram.programId,
        rent: SYSVAR_RENT_PUBKEY
      };
      await expect(methodsOf(playerProgram).claimWithdrawal().accountsStrict(claimAccounts).rpc())
        .rejects.toThrow();
      expect((await fetchHousePool(authorityProgram, housePool)).totalQueuedWithdrawals)
        .toBe(queued.totalQueuedWithdrawals);

      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 2_000));
      await methodsOf(playerProgram).claimWithdrawal().accountsStrict(claimAccounts).rpc();

      const claimed = await fetchHousePool(authorityProgram, housePool);
      expect(claimed.totalQueuedWithdrawals).toBe(0n);
      const balanceAfter = await connection.getBalance(player.publicKey, "confirmed");
      expect(balanceAfter).toBeGreaterThan(balanceBefore);
    } finally {
      // leave the pool on a long window for any later test on the same chain
      await methodsOf(programOf(authority))
        .setUnbondingPeriod(new BN(86_400))
        .accountsStrict({ authority: authority.publicKey, housePool })
        .rpc()
        .catch(() => undefined);
    }
  }, 300_000);

  it("refuses to void a round until the grace period has elapsed", async () => {
    const terminalDir = mkdtempSync(join(tmpdir(), "crash-void-chain-"));
    const terminalPath = join(terminalDir, "terminal.json");
    writeFileSync(terminalPath, JSON.stringify([...bytes(11)]));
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
      SEED_CHAIN_DEPTH: "4",
      HOUSE_EDGE_BPS: "500"
    });
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await gateway.initialize();
    const roundId = (await gateway.getBankrollState()).nextRoundId;
    const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
    const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
    const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));

    const provider = new AnchorProvider(connection, new Wallet(authorityKeypair()), {
      commitment: "confirmed"
    });
    const program = new Program<Idl>(
      { ...(JSON.parse(readFileSync(idlPath(), "utf8")) as Idl), address: programId.toBase58() },
      provider
    );
    try {
      const chain = await createSmallSeedChain(await chainDepth(), seedChainTerminal());
      const serverSeed = chain.get(roundId);
      const clientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 10);
      const derivation = await deriveCrash({
        serverSeed,
        clientSeed,
        roundId,
        houseEdgeBps: 500
      });
      await gateway.commitSeed({
        roundId,
        commitment: await seedCommitment(serverSeed),
        clientCommitment: await seedCommitment(clientSeed),
        clientSeed,
        crashMultiplier: derivation.crashMultiplier,
        houseEdgeBps: 500
      });
      await gateway.startRound({
        roundId,
        clientSeed,
        startAt: Math.floor(Date.now() / 1_000),
        crashAt: Math.floor(Date.now() / 1_000) + 30
      });
      const state = await gateway.getRoundState(roundId);
      expect(state?.status).toBe("active");
      await expect(
        methodsOf(program)
          .voidRound(new BN(roundId), [...serverSeed])
          .accountsStrict({
            authority: authorityKeypair().publicKey,
            housePool,
            round: roundPublicKey(programId, roundId),
            roundTiming: roundTimingPublicKey(programId, roundId),
            clock: SYSVAR_CLOCK_PUBKEY
          })
          .rpc()
      ).rejects.toThrow();
      const afterAttempt = await gateway.getRoundState(roundId);
      expect(afterAttempt?.status).toBe("active");

      // the operator tooling must refuse a seed that does not match the commitment
      const wrongSeedTool = spawnSync(
        process.execPath,
        [
          "scripts/void-stranded-round.mjs",
          "--program",
          programId.toBase58(),
          "--round",
          String(roundId),
          "--seed-hex",
          "11".repeat(32),
          "--rpc",
          required("CHAIN_E2E_RPC"),
          "--keypair",
          required("CHAIN_E2E_RELAYER_KEYPAIR"),
          "--dry-run"
        ],
        { cwd: resolve(repoRoot), encoding: "utf8" }
      );
      expect(wrongSeedTool.status).toBe(1);
      expect(`${wrongSeedTool.stderr}`).toMatch(/does not match the committed hash/i);
      expect(`${wrongSeedTool.stdout}`).not.toMatch(/void preview/);

      // with the short-grace test build the same command must recover the pool
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 1_500));
      const recovery = spawnSync(
        process.execPath,
        [
          "scripts/void-stranded-round.mjs",
          "--program",
          programId.toBase58(),
          "--round",
          String(roundId),
          "--seed-hex",
          Buffer.from(serverSeed).toString("hex"),
          "--rpc",
          required("CHAIN_E2E_RPC"),
          "--keypair",
          required("CHAIN_E2E_RELAYER_KEYPAIR")
        ],
        { cwd: resolve(repoRoot), encoding: "utf8" }
      );
      expect(`${recovery.stdout}${recovery.stderr}`).toMatch(/voided in transaction/);
      const voided = await gateway.getRoundState(roundId);
      expect(voided?.status).toBe("voided");
      expect(voided?.revealedSeed).toBeDefined();
      const recovered = await gateway.getBankrollState();
      expect(recovered.hasActiveRound).toBe(false);
      expect(recovered.nextRoundId).toBe(roundId + 1);
      expect(recovered.bankroll.activeProfitReserve).toBe(0n);
      expect(recovered.bankroll.activeWagerReserve).toBe(0n);

      // and the pool must be able to commit a fresh round afterwards
      const nextRoundId = roundId + 1;
      const nextClientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 21);
      const nextDerivation = await deriveCrash({
        serverSeed: new Uint8Array(32).fill(23),
        clientSeed: nextClientSeed,
        roundId: nextRoundId,
        houseEdgeBps: 500
      });
      const nextServerSeed = chain.get(nextRoundId);
      await gateway.commitSeed({
        roundId: nextRoundId,
        commitment: await seedCommitment(nextServerSeed),
        clientCommitment: await seedCommitment(nextClientSeed),
        clientSeed: nextClientSeed,
        crashMultiplier: nextDerivation.crashMultiplier,
        houseEdgeBps: 500
      });
      expect((await gateway.getRoundState(nextRoundId))?.status).toBe("waiting");

      // a round committed but never started is recoverable too: it holds no wagers, so it
      // can be voided immediately and the chain is left usable for the next round
      const strandedSeed = Buffer.from(nextServerSeed).toString("hex");
      const voidStranded = spawnSync(
        process.execPath,
        [
          "scripts/void-stranded-round.mjs",
          "--program",
          programId.toBase58(),
          "--round",
          String(nextRoundId),
          "--seed-hex",
          strandedSeed,
          "--rpc",
          required("CHAIN_E2E_RPC"),
          "--keypair",
          required("CHAIN_E2E_RELAYER_KEYPAIR")
        ],
        { cwd: resolve(repoRoot), encoding: "utf8" }
      );
      expect(`${voidStranded.stdout}${voidStranded.stderr}`).toMatch(/voided in transaction/);
      expect((await gateway.getRoundState(nextRoundId))?.status).toBe("voided");
    } finally {
      await gateway.close();
    }
  }, 300_000);

  it("refuses to start when the tick signer does not match the pool", async () => {
    const wrongDir = mkdtempSync(join(tmpdir(), "crash-wrong-tick-"));
    const wrongPath = join(wrongDir, "tick.json");
    writeFileSync(wrongPath, JSON.stringify([...Keypair.generate().secretKey]));
    chmodSync(wrongPath, 0o600);
    const config = loadConfig({
      CHAIN_MODE: "anchor",
      NODE_ENV: "test",
      SOLANA_RPC_URLS: required("CHAIN_E2E_RPC"),
      SOLANA_IDL_PATH: "programs/crash-bankroll/idl/crash_bankroll.json",
      SOLANA_PROGRAM_ID: required("CHAIN_E2E_PROGRAM_ID"),
      SOLANA_HOUSE_POOL: required("CHAIN_E2E_HOUSE_POOL"),
      SOLANA_LP_MINT: required("CHAIN_E2E_LP_MINT"),
      RELAYER_KEYPAIR_PATH: required("CHAIN_E2E_RELAYER_KEYPAIR"),
      TICK_SIGNER_KEYPAIR_PATH: wrongPath,
      SEED_TERMINAL_PATH: required("CHAIN_E2E_RELAYER_KEYPAIR"),
      HOUSE_EDGE_BPS: "500",
      CHAIN_RETRY_ATTEMPTS: "2"
    });
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await expect(gateway.initialize()).rejects.toThrow(/tick signer/);
    await gateway.close();
  }, 120_000);

  it("refuses to load a keypair that other users can read", async () => {
    const looseDir = mkdtempSync(join(tmpdir(), "crash-loose-key-"));
    const loosePath = join(looseDir, "relayer.json");
    writeFileSync(loosePath, JSON.stringify([...Keypair.generate().secretKey]));
    chmodSync(loosePath, 0o644);
    const config = loadConfig({
      CHAIN_MODE: "anchor",
      NODE_ENV: "test",
      SOLANA_RPC_URLS: required("CHAIN_E2E_RPC"),
      SOLANA_IDL_PATH: "programs/crash-bankroll/idl/crash_bankroll.json",
      SOLANA_PROGRAM_ID: required("CHAIN_E2E_PROGRAM_ID"),
      SOLANA_HOUSE_POOL: required("CHAIN_E2E_HOUSE_POOL"),
      SOLANA_LP_MINT: required("CHAIN_E2E_LP_MINT"),
      RELAYER_KEYPAIR_PATH: loosePath,
      SEED_TERMINAL_PATH: loosePath,
      HOUSE_EDGE_BPS: "500"
    });
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await expect(gateway.initialize()).rejects.toThrow(/must not be readable/);
    await gateway.close();
  }, 120_000);
});
