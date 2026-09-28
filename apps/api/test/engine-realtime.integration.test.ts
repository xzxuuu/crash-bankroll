// Drives a whole round against whatever cluster CHAIN_E2E_RPC points at, using the
// engine's real clock and real timers.
//
// The other chain test injects a manual clock and a manual scheduler so it can drive
// time deterministically against a local validator. That is the right choice there, and
// the wrong one anywhere else: on a public cluster the two clocks drift, and anything
// the engine schedules is driven by the scheduler, so bet discovery and settlement lag
// behind the chain. This test exists to cover the real thing, which is slower and
// tolerant of latency but is what actually runs in production.
//
// It is opt in, like the other chain tests, and is run by
// scripts/local-chain/gateway-e2e.sh against the local validator.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
import { createSmallSeedChain } from "../src/seed-chain.js";
import { confirmSignature } from "./support/confirmation.js";

const required = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is required when CHAIN_E2E=1`);
  }
  return value;
};

const describeChain = process.env.CHAIN_E2E === "1" ? describe : describe.skip;

const waitFor = async <T>(
  label: string,
  read: () => Promise<T | undefined>,
  timeoutMs = 90_000
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined && value !== false) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
};

const roundPublicKey = (programId: PublicKey, roundId: number): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("round"), new BN(roundId).toArrayLike(Buffer, "le", 8)],
    programId
  )[0];

const betPublicKey = (programId: PublicKey, roundId: number, player: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("bet"), new BN(roundId).toArrayLike(Buffer, "le", 8), player.toBuffer()],
    programId
  )[0];

const bankrollVaultPublicKey = (housePool: PublicKey, programId: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("house-vault"), housePool.toBuffer()],
    programId
  )[0];

interface PlaceBetMethods {
  placeBet: (
    roundId: BN,
    amount: BN,
    autoCashout: BN
  ) => {
    accountsStrict: (accounts: Readonly<Record<string, PublicKey>>) => {
      signers: (signers: readonly Keypair[]) => { transaction: () => Promise<Transaction> };
    };
  };
}

describeChain("engine on a real clock", () => {
  it("drives a round through the real gateway, program and timers", async () => {
    const terminalDir = mkdtempSync(join(tmpdir(), "crash-realtime-"));
    const terminalPath = join(terminalDir, "terminal.json");
    writeFileSync(terminalPath, JSON.stringify([...new Uint8Array(32).fill(29)]));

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
      SEED_CHAIN_DEPTH: "16",
      HOUSE_EDGE_BPS: "500",
      COUNTDOWN_MS: "0",
      ROUND_TICK_MS: "100",
      SETTLEMENT_MS: "0"
    });

    const { SolanaGateway } = await import("../src/solana-gateway.js");
    const gateway = new SolanaGateway({ config, logger: silentLogger() });
    await gateway.initialize();

    const connection = new Connection(required("CHAIN_E2E_RPC"), "confirmed");
    const programId = new PublicKey(required("CHAIN_E2E_PROGRAM_ID"));
    const housePool = new PublicKey(required("CHAIN_E2E_HOUSE_POOL"));
    const idl = JSON.parse(
      readFileSync(
        new URL("../../../programs/crash-bankroll/idl/crash_bankroll.json", import.meta.url),
        "utf8"
      )
    ) as Idl;
    const seedChain = await createSmallSeedChain(
      16,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const persistence = new MemoryPersistence();
    const player = Keypair.generate();
    const roundId = (await gateway.getBankrollState()).nextRoundId;

    // A round left in flight would strand the cluster for an hour, so this fails
    // before anything is written rather than discovering it half way through.
    const before = await gateway.getBankrollState();
    if (before.hasActiveRound) {
      throw new Error(
        `round ${before.activeRoundId} is already in flight; void it before running this test`
      );
    }

    const betAmount = BigInt(process.env.CHAIN_E2E_BET_AMOUNT ?? 1_000_000);
    const target = Number(process.env.CHAIN_E2E_AUTO_CASHOUT ?? 110);

    // The round's outcome is pinned so the test has a defined expectation, but the
    // engine's time model is not: the clock and scheduler are left unset so it runs on
    // real time, which is the whole point of this file. A random client seed would
    // sometimes crash the round before the bet could even be placed.
    const serverSeed = seedChain.get(roundId);
    let clientSeed = Uint8Array.from({ length: 32 }, (_, index) => index + 41);
    for (let attempt = 0; attempt < 64; attempt += 1) {
      clientSeed = Uint8Array.from({ length: 32 }, (_, index) => (index + attempt + 41) % 251);
      const derivation = await deriveCrash({
        serverSeed,
        clientSeed,
        roundId,
        houseEdgeBps: config.HOUSE_EDGE_BPS
      });
      if (derivation.crashMultiplier > target * 2) {
        break;
      }
    }
    const engine = new CrashEngine({
      config,
      gateway,
      persistence,
      replay: new MemoryReplayProtection(),
      seedChain,
      randomClientSeed: () => clientSeed,
      uuid: (() => {
        let counter = 0;
        return () => `realtime-${counter++}`;
      })()
    });

    try {
      await engine.start();
      await connection.sendTransaction(
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: authorityOf(),
            toPubkey: player.publicKey,
            lamports: 500_000_000
          })
        ),
        [authorityKeypair()]
      );

      await waitFor("the round to become active", async () => {
        const state = await gateway.getRoundState(roundId);
        return state?.status === "active";
      });

      const playerProgram = new Program<Idl>(
        { ...idl, address: programId.toBase58() },
        new AnchorProvider(connection, new Wallet(player), { commitment: "confirmed" })
      );
      const transaction = await (playerProgram.methods as unknown as PlaceBetMethods)
        .placeBet(new BN(roundId), new BN(betAmount), new BN(target))
        .accountsStrict({
          housePool,
          round: roundPublicKey(programId, roundId),
          player: player.publicKey,
          userBet: betPublicKey(programId, roundId, player.publicKey),
          bankrollVault: bankrollVaultPublicKey(housePool, programId),
          systemProgram: SystemProgram.programId
        })
        .signers([player])
        .transaction();
      transaction.feePayer = player.publicKey;
      transaction.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
      transaction.sign(player);
      await confirmSignature(
        connection,
        await connection.sendRawTransaction(transaction.serialize(), {
          preflightCommitment: "confirmed"
        })
      );

      // A target is only honoured if the round actually reaches it. When it does,
      // the player must be paid by the cashout; when the round crashes below it, the
      // bet is simply lost, which is the rule the game runs on. Either way nothing
      // may be left half settled, and no payout may exist that was not earned.
      const settledRound = await waitForRoundSettlement(gateway, roundId, player.publicKey);
      expect(settledRound.status).toBe("settled");
      const reachedTarget = settledRound.crashMultiplier >= target;
      const ingested = await persistence.getBet(
        betPublicKey(programId, roundId, player.publicKey).toBase58()
      );
      const status = await engine.getOperationalStatus();
      // the counts are part of the comparison so an unpaid player comes with a reason
      expect({
        engineErrors,
        reachedTarget,
        engineSawTheBet: ingested !== undefined,
        engineRecordedBets: (await persistence.getRound(roundId))?.totalBets ?? -1,
        roundPaid: settledRound.paid,
        unpaidCashouts: status.unpaidCashouts,
        writtenOffCashouts: status.writtenOffCashouts
      }).toEqual({
        engineErrors: [],
        reachedTarget: true,
        engineSawTheBet: true,
        engineRecordedBets: 1,
        roundPaid: true,
        unpaidCashouts: [],
        writtenOffCashouts: 0
      });
      expect(settledRound.paid).toBe(reachedTarget);
      expect(settledRound.payout).toBe(
        reachedTarget ? (betAmount * BigInt(target)) / 100n : 0n
      );

      // The engine counts a round commit before the chain confirms it, so sync converges
      // a moment after settlement rather than instantly. What matters is that it does
      // converge, and that it reports nothing wrong once it has.
      const settledStatus = await waitFor("the engine to report a clean status", async () => {
        const current = await engine.getOperationalStatus();
        return current.problems.length === 0 ? current : undefined;
      });
      expect({
        problems: settledStatus.problems,
        inSync: settledStatus.chain.inSync,
        unpaidCashouts: settledStatus.unpaidCashouts,
        writtenOffCashouts: settledStatus.writtenOffCashouts
      }).toEqual({
        problems: [],
        inSync: true,
        unpaidCashouts: [],
        writtenOffCashouts: 0
      });
    } finally {
      await engine.close();
      await gateway.close();
    }
  }, 300_000);
});

const authorityKeypairCache: { value: Keypair | undefined } = { value: undefined };
const authorityKeypair = (): Keypair => {
  const stored: unknown = JSON.parse(
    readFileSync(required("CHAIN_E2E_RELAYER_KEYPAIR"), "utf8")
  );
  if (!Array.isArray(stored)) {
    throw new Error("the relayer keypair file does not contain a byte array");
  }
  authorityKeypairCache.value ??= Keypair.fromSecretKey(Uint8Array.from(stored));
  return authorityKeypairCache.value;
};
const authorityOf = (): PublicKey => authorityKeypair().publicKey;

// Errors are kept so a failure can explain itself rather than only reporting state.
const engineErrors: string[] = [];

const silentLogger = () => ({
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: (payload: unknown, message?: string) => {
    engineErrors.push(`${message ?? ""} ${describePayload(payload)}`);
  }
});

const describePayload = (payload: unknown): string => {
  if (payload instanceof Error) {
    return payload.message;
  }
  if (typeof payload === "string") {
    return payload;
  }
  if (typeof payload === "object" && payload !== null) {
    const record = payload as { error?: unknown; message?: unknown };
    if (record.error !== undefined) {
      return describePayload(record.error);
    }
    if (record.message !== undefined) {
      return describePayload(record.message);
    }
  }
  return "unknown";
};

const waitForRoundSettlement = async (
  gateway: {
    getRoundState(
    roundId: number
  ): Promise<
    { status: string; totalPayout: bigint; crashMultiplier?: number } | undefined
  >;
    getBetState?(
      roundId: number,
      player: string
    ): Promise<{ claimed: boolean; payout?: bigint } | undefined>;
  },
  roundId: number,
  player: PublicKey
): Promise<{ status: string; paid: boolean; payout: bigint; crashMultiplier: number }> => {
  const deadline = Date.now() + 240_000;
  for (;;) {
    const state = await gateway.getRoundState(roundId);
    if (state?.status === "settled") {
      const bet = await gateway.getBetState?.(roundId, player.toBase58());
      return {
        status: state.status,
        paid: bet?.claimed === true,
        payout: bet?.payout ?? 0n,
        crashMultiplier: state.crashMultiplier ?? 0
      };
    }
    if (Date.now() > deadline) {
      throw new Error(`round ${roundId} never settled, last status ${state?.status ?? "none"}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
  }
};
