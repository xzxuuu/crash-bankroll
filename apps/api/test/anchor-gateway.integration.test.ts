import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { deriveCrash, seedCommitment } from "@crash/shared";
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
import { describe, expect, it } from "vitest";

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
      const lifecycleChain = await createSmallSeedChain(8, seedChainTerminal());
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

      await gateway.markCrashed({ roundId, crashAt: 0, crashMultiplier: 100, outcomeDigest: new Uint8Array(32) });
      await gateway.finalizeRound({
        roundId,
        revealedSeed: serverSeed,
        commitment,
        outcomeDigest: new Uint8Array(32),
        crashMultiplier: 100
      });
      const settled = await gateway.getRoundState(roundId);
      expect(settled?.status).toBe("settled");
      const derivation = await deriveCrash({
        serverSeed,
        clientSeed,
        roundId,
        houseEdgeBps: bankroll.houseEdgeBps
      });
      expect(settled?.crashMultiplier).toBe(derivation.crashMultiplier);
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
      SEED_CHAIN_DEPTH: "8",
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
    const chain = await createSmallSeedChain(8, seedChainTerminal());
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
      SEED_CHAIN_DEPTH: "8",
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
    const chain = await createSmallSeedChain(8, seedChainTerminal());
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
      const secondChain = await createSmallSeedChain(8, seedChainTerminal());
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
      SEED_CHAIN_DEPTH: "8",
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
    const chain = await createSmallSeedChain(8, seedChainTerminal());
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
      SEED_CHAIN_DEPTH: "8",
      HOUSE_EDGE_BPS: "500"
    });
    const gateway = new SolanaGateway({ config, logger: silentLogger });
    await gateway.initialize();

    const depositor = Keypair.generate();
    const bettor = Keypair.generate();
    const roundId = (await gateway.getBankrollState()).nextRoundId;
    const houseEdgeBps = 500;
    const sharedChain = await createSmallSeedChain(8, seedChainTerminal());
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

    const fund = async (target: PublicKey, lamports: number): Promise<void> => {
      const signature = await connection.sendTransaction(
        new Transaction().add(
          SystemProgram.transfer({ fromPubkey: authority.publicKey, toPubkey: target, lamports })
        ),
        [authority]
      );
      await confirmSignature(connection, signature);
    };
    const depositFor = async (wallet: Keypair, lamports: number): Promise<void> => {
      await fund(wallet.publicKey, 900_000_000);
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
      await fund(bettor.publicKey, 400_000_000);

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

    const fund = async (target: PublicKey, lamports: number): Promise<void> => {
      const signature = await connection.sendTransaction(
        new Transaction().add(SystemProgram.transfer({ fromPubkey: authority.publicKey, toPubkey: target, lamports })),
        [authority]
      );
      await confirmSignature(connection, signature);
    };

    try {
      // a one second window makes the unbonding boundary reachable inside the test
      await methodsOf(authorityProgram)
        .setUnbondingPeriod(new BN(1))
        .accountsStrict({ authority: authority.publicKey, housePool })
        .rpc();
      const configured = await fetchHousePool(programOf(authority), housePool);
      expect(configured.unbondingSeconds).toBe(1);

      await fund(player.publicKey, 500_000_000);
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
      const chain = await createSmallSeedChain(8, seedChainTerminal());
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
