import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { AnchorProvider, BN, Program, type Idl } from "@coral-xyz/anchor";
import { scanIncrementally, type BetScanCursor } from "./backfill.js";
import { awaitSignatureConfirmation } from "./transaction-confirmation.js";
import { deriveWebsocketUrl, probeWebsocket } from "./websocket-probe.js";
import { resolveNamespaceEntry } from "./idl-namespace.js";
import {
  ComputeBudgetProgram,
  Connection,
  Ed25519Program,
  Keypair,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  Transaction,
  type Commitment,
  type TransactionInstruction,
  VersionedTransaction,
  type Signer
} from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";

import {
  equalBytes,
  MAX_MULTIPLIER,
  seedCommitment,
  tickProofMessage
} from "@crash/shared";

import { decodeBase58 } from "./protocol.js";
import type { AppConfig } from "./config.js";
import type {
  ChainBankrollState,
  ChainWithdrawalRequest,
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

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const MAX_U64 = (1n << 64n) - 1n;

export class SolanaGatewayConfigurationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "SolanaGatewayConfigurationError";
  }
}

export class AmbiguousConfirmationError extends Error {
  public readonly operation: string;

  public constructor(operation: string, cause: unknown) {
    // the underlying reason has to survive into the message, otherwise every
    // unexpected failure reads as a confirmation timeout and hides its own cause
    super(`Solana write ${operation} has an unknown confirmation result: ${describeCause(cause)}`, {
      cause
    });
    this.name = "AmbiguousConfirmationError";
    this.operation = operation;
  }
}

// Exported for its own test. This is the function that decides what an operator reads when a
// Solana write fails ambiguously, and the case that matters is a nested cause: the runtime wraps
// the real reason, and a message that stopped at the wrapper reads as a confirmation timeout no
// matter what actually went wrong. That is not hypothetical: a system program refusing a transfer
// it could not cover was reported as "custom program error: 0x1" and took hours to trace, because
// the reason was several layers down and nothing had unwrapped it.
export const describeCause = (cause: unknown): string => {
  if (cause instanceof Error) {
    const nested = cause.cause === undefined ? "" : `: ${describeCause(cause.cause)}`;
    return `${cause.name}: ${cause.message}${nested}`;
  }
  if (typeof cause === "string") {
    return cause;
  }
  try {
    return JSON.stringify(cause) ?? String(cause);
  } catch {
    return String(cause);
  }
};

export class SolanaGatewayTransactionError extends Error {
  public readonly signature: string;

  public constructor(signature: string, cause: unknown) {
    // The cause goes in the message as well as on the property, because this is the error an
    // operator meets when a transaction actually fails, and "failed on chain" on its own answers
    // nothing: the signature identifies the transaction for someone with an explorer, but the
    // reason is what tells them what to do about it. The sibling error in this file already
    // unwraps its cause, and the one that did not was the one that cost hours to read.
    super(`Solana transaction ${signature} failed on chain: ${describeCause(cause)}`, { cause });
    this.name = "SolanaGatewayTransactionError";
    this.signature = signature;
  }
}

export class SolanaGatewayMethodError extends Error {
  public constructor(method: string) {
    super(`Solana program method is not available: ${method}`);
    this.name = "SolanaGatewayMethodError";
  }
}

export interface SolanaGatewayOptions {
  readonly config: AppConfig;
  readonly logger?: {
    debug(payload: unknown, message?: string): void;
    warn(payload: unknown, message?: string): void;
  };
}

interface ProgramAccounts {
  [name: string]: unknown;
}

interface AnchorMethodBuilder {
  accounts(accounts: ProgramAccounts): AnchorMethodBuilder;
  preInstructions(instructions: readonly TransactionInstruction[]): AnchorMethodBuilder;
  rpc(): Promise<string>;
  view(): Promise<unknown>;
}

interface AnchorMethod {
  (...args: readonly unknown[]): AnchorMethodBuilder;
}

interface AnchorAccountClient {
  fetchNullable(address: PublicKey, commitment?: Commitment): Promise<unknown>;
}

interface AnchorProgram {
  readonly idl: Idl;
  readonly coder: {
    readonly events: {
      decode(log: string): { readonly name: string; readonly data: unknown } | null;
    };
  };
  readonly methods: Record<string, unknown>;
  readonly account: Record<string, AnchorAccountClient>;
  addEventListener(
    eventName: string,
    callback: (event: unknown, slot: number, signature: string) => void,
    commitment?: Commitment
  ): number;
  removeEventListener(listenerId: number): Promise<void>;
}

export class SolanaGateway implements ChainGateway {
  public readonly mode = "anchor" as const;
  private readonly config: AppConfig;
  private readonly logger: SolanaGatewayOptions["logger"];
  private readonly connections: Connection[];
  private readonly semaphore: Semaphore;
  private readonly listeners = new Set<(event: ChainLifecycleEvent) => void>();
  private readonly pendingBetEvents: ChainBetPlacedEvent[] = [];
  private eventProgram: AnchorProgram | undefined;
  private eventListenerId: number | undefined;
  private connectionIndex = 0;
  private wallet: SolanaWalletAdapter | undefined;
  private tickSigner: SolanaWalletAdapter | undefined;
  private programId: PublicKey | undefined;
  private housePool: PublicKey | undefined;
  private lpMint: PublicKey | undefined;
  private authoritativeHouseEdgeBps: number | undefined;
  private idl: Idl | undefined;
  private chainNowCache: { readonly nowMs: number; readonly expiresAt: number } | undefined;
  private readonly betScanCursors = new Map<number, BetScanCursor>();
  private accountMap: Record<string, ProgramAccounts> = {};

  public constructor(options: SolanaGatewayOptions) {
    this.config = options.config;
    this.logger = options.logger;
    const urls = [
      ...options.config.SOLANA_RPC_URLS,
      ...options.config.SOLANA_RPC_FALLBACK_URLS
    ];
    if (urls.length === 0) {
      throw new SolanaGatewayConfigurationError("At least one Solana RPC URL is required");
    }
    this.connections = urls.map((url) => new Connection(url, {
      commitment: "confirmed",
      ...(options.config.SOLANA_WS_URL === undefined
        ? {}
        : { wsEndpoint: options.config.SOLANA_WS_URL })
    }));
    this.semaphore = new Semaphore(options.config.CHAIN_MAX_CONCURRENCY);
  }

  public async initialize(): Promise<void> {
    if (this.eventProgram !== undefined) {
      return;
    }
    const wallet = await this.loadWallet();
    const tickSigner = await this.loadTickSigner();
    const idl = await this.loadIdl();
    const programAddress = this.config.SOLANA_PROGRAM_ID ?? readIdlAddress(idl);
    if (programAddress === undefined) {
      throw new SolanaGatewayConfigurationError(
        "SOLANA_PROGRAM_ID or an IDL address is required in anchor mode"
      );
    }
    if (this.config.SOLANA_HOUSE_POOL === undefined || this.config.SOLANA_LP_MINT === undefined) {
      throw new SolanaGatewayConfigurationError(
        "SOLANA_HOUSE_POOL and SOLANA_LP_MINT are required in anchor mode"
      );
    }
    const programId = parsePublicKey(programAddress, "SOLANA_PROGRAM_ID");
    const housePool = parsePublicKey(this.config.SOLANA_HOUSE_POOL, "SOLANA_HOUSE_POOL");
    const lpMint = parsePublicKey(this.config.SOLANA_LP_MINT, "SOLANA_LP_MINT");
    const derivedHousePool = PublicKey.findProgramAddressSync(
      [Buffer.from("house-pool")],
      programId
    )[0];
    if (!derivedHousePool.equals(housePool)) {
      throw new SolanaGatewayConfigurationError("SOLANA_HOUSE_POOL does not match the program PDA");
    }
    const accountMap = await this.loadAccountMap();
    this.wallet = wallet;
    this.tickSigner = tickSigner;
    this.idl = idl;
    this.programId = programId;
    this.housePool = housePool;
    this.lpMint = lpMint;
    this.accountMap = accountMap;
    this.assertBetPlacedIdl(idl);
    this.assertAccountMap(idl, accountMap);
    const program = this.createProgram(this.connections[0]!);
    for (const method of ["commitGameRound", "startRound", "markCrashed", "finalizeRound", "settleCashout"]) {
      if (typeof program.methods[method] !== "function") {
        throw new SolanaGatewayMethodError(method);
      }
    }
    if (typeof program.addEventListener !== "function" || typeof program.removeEventListener !== "function") {
      throw new SolanaGatewayMethodError("BetPlaced event listener");
    }
    const eventName = program.idl.events?.find(
      (event) => normalizeEventName(event.name) === "betplaced"
    )?.name;
    if (eventName === undefined) {
      throw new SolanaGatewayMethodError("BetPlaced event listener");
    }
    this.eventProgram = program;
    try {
      const listenerId = program.addEventListener(
        eventName,
        (event, slot, signature) => {
          this.handleBetPlacedEvent(event, slot, signature);
        },
        "confirmed"
      );
      if (!Number.isSafeInteger(listenerId) || listenerId < 0) {
        throw new Error("Invalid BetPlaced listener id");
      }
      this.eventListenerId = listenerId;
    } catch {
      this.eventProgram = undefined;
      throw new SolanaGatewayConfigurationError("The Anchor BetPlaced event listener could not be registered");
    }
    await this.assertEventStreamReachable();
    let state: ChainBankrollState;
    try {
      state = await this.withReadRpc((connection) => this.fetchBankrollState(connection));
    } catch (error) {
      await this.removeBetEventListener();
      throw error;
    }
    if (wallet.publicKey.toBase58() !== state.authority) {
      await this.removeBetEventListener();
      throw new SolanaGatewayConfigurationError("Relayer key does not match HousePool.authority");
    }
    if (state.bankroll.paused) {
      await this.removeBetEventListener();
      throw new SolanaGatewayConfigurationError("Solana house pool is paused");
    }
    if (state.houseEdgeBps !== this.config.HOUSE_EDGE_BPS) {
      await this.removeBetEventListener();
      throw new SolanaGatewayConfigurationError("HOUSE_EDGE_BPS does not match the on-chain house pool");
    }
    if (state.tickAuthority === undefined) {
      await this.removeBetEventListener();
      throw new SolanaGatewayConfigurationError("HousePool.tickAuthority is missing from the on-chain account");
    }
    if (!state.tickAuthority.equals(tickSigner.publicKey)) {
      await this.removeBetEventListener();
      throw new SolanaGatewayConfigurationError(
        "The tick signer does not match HousePool.tickAuthority; every cashout would be rejected on chain"
      );
    }
    if (state.bankroll.lpSupply < 0n) {
      await this.removeBetEventListener();
      throw new SolanaGatewayConfigurationError("On-chain LP supply is invalid");
    }
    this.authoritativeHouseEdgeBps = state.houseEdgeBps;
  }

  public async close(): Promise<void> {
    try {
      await this.removeBetEventListener();
    } finally {
      this.listeners.clear();
      this.pendingBetEvents.length = 0;
    }
  }

  public async getClientSeed(roundId: number): Promise<Uint8Array> {
    this.roundSeed(roundId);
    const seed = await this.withReadRpc(async (connection) => {
      let blockhash: string;
      try {
        blockhash = (await connection.getLatestBlockhash("finalized")).blockhash;
      } catch {
        blockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
      }
      const bytes = decodeBase58(blockhash);
      if (bytes === undefined || bytes.length !== 32) {
        throw new SolanaGatewayConfigurationError("Latest blockhash could not be decoded as 32 bytes");
      }
      return bytes;
    });
    return Uint8Array.from(seed);
  }

  public async commitSeed(input: ChainRoundCommitment): Promise<ChainConfirmation> {
    if (input.commitment.length !== 32 || input.clientCommitment.length !== 32) {
      throw new RangeError("commitments must contain 32 bytes");
    }
    const result = await this.invoke("commitGameRound", [
      toAnchorUint64(input.roundId),
      Buffer.from(input.commitment),
      Buffer.from(input.clientCommitment)
    ], {
      authority: this.wallet?.publicKey,
      housePool: this.housePool,
      round: this.roundPublicKey(input.roundId),
      systemProgram: SystemProgram.programId
    });
    return this.emitConfirmation("seed_committed", input.roundId, result);
  }

  public async startRound(input: ChainRoundStart): Promise<ChainConfirmation> {
    if (input.clientSeed.length !== 32) {
      throw new RangeError("clientSeed must contain 32 bytes");
    }
    const result = await this.invoke("startRound", [
      toAnchorUint64(input.roundId),
      Buffer.from(input.clientSeed)
    ], {
      authority: this.wallet?.publicKey,
      housePool: this.housePool,
      round: this.roundPublicKey(input.roundId),
      roundTiming: this.roundTimingPublicKey(input.roundId),
      systemProgram: SystemProgram.programId,
      clock: SYSVAR_CLOCK_PUBKEY
    });
    return this.emitConfirmation("round_started", input.roundId, result);
  }

  public async markCrashed(input: ChainRoundCrash): Promise<ChainConfirmation> {
    const result = await this.invoke("markCrashed", [
      toAnchorUint64(input.roundId),
      toAnchorUint64(input.crashMultiplier)
    ], {
      authority: this.wallet?.publicKey,
      housePool: this.housePool,
      round: this.roundPublicKey(input.roundId)
    });
    return this.emitConfirmation("round_crashed", input.roundId, result);
  }

  public async finalizeRound(input: ChainRoundFinalize): Promise<ChainConfirmation> {
    const expectedCommitment = await seedCommitment(input.revealedSeed);
    if (!equalBytes(expectedCommitment, input.commitment)) {
      throw new Error("Seed commitment does not match revealed seed");
    }
    const accounts: ProgramAccounts = {
      authority: this.wallet?.publicKey,
      housePool: this.housePool,
      round: this.roundPublicKey(input.roundId),
      previousRound: input.roundId === 0 ? null : this.roundPublicKey(input.roundId - 1)
    };
    const result = await this.invoke("finalizeRound", [
      toAnchorUint64(input.roundId),
      Buffer.from(input.revealedSeed)
    ], accounts);
    return this.emitConfirmation("round_finalized", input.roundId, result);
  }

  public async settleCashout(input: ChainCashoutInput): Promise<ChainConfirmation> {
    if (
      !Number.isSafeInteger(input.multiplier) ||
      input.multiplier < 100 ||
      input.multiplier > MAX_MULTIPLIER ||
      !Number.isSafeInteger(input.elapsedMs) ||
      input.elapsedMs <= 0 ||
      input.elapsedMs > 86_400_000
    ) {
      throw new RangeError("Cashout proof values are invalid");
    }
    const player = parsePublicKey(input.player, "player");
    const message = this.createTickMessage(input, player);
    const tickProof = this.createTickProof(input, player);
    if (this.wallet === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    const tickSigner = this.tickSigner;
    if (tickSigner === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    const verificationInstruction = Ed25519Program.createInstructionWithPublicKey({
      publicKey: tickSigner.publicKey.toBuffer(),
      message,
      signature: tickProof
    });
    const result = await this.invoke("settleCashout", [
      toAnchorUint64(input.roundId),
      input.multiplier,
      toAnchorUint64(input.elapsedMs),
      Buffer.from(tickProof)
    ], {
      housePool: this.housePool,
      round: this.roundPublicKey(input.roundId),
      roundTiming: this.roundTimingPublicKey(input.roundId),
      player,
      userBet: this.betPublicKey(input.roundId, player),
      bankrollVault: this.bankrollVaultPublicKey(),
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
      clock: SYSVAR_CLOCK_PUBKEY,
      instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY
    }, [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
      verificationInstruction
    ]);
    return this.emitConfirmation("cashout_settled", input.roundId, result);
  }

  public async getAutoCashout(
    roundId: number,
    player: string
  ): Promise<number | undefined> {
    const publicKey = parsePublicKey(player, "player");
    const result = await this.withReadRpc((connection) =>
      this.fetchUserBet(roundId, publicKey, connection)
    );
    return parseOptionalMultiplier(result);
  }

  public async getRoundTiming(
    roundId: number
  ): Promise<{ readonly startTimestamp: number } | undefined> {
    this.roundSeed(roundId);
    return this.withReadRpc(async (connection) => {
      const program = this.createProgram(connection);
      const client = resolveNamespaceEntry(program.account, "roundTiming");
      if (client === undefined) {
        throw new SolanaGatewayConfigurationError(
          "RoundTiming account is not present in the IDL"
        );
      }
      const account = await client.fetchNullable(
        this.roundTimingPublicKey(roundId),
        "confirmed"
      );
      if (account === null || account === undefined) {
        return undefined;
      }
      if (!isRecord(account)) {
        throw new SolanaGatewayConfigurationError("RoundTiming account is malformed");
      }
      const startTimestamp = parseRequiredBigInt(
        accountField(account, "startTimestamp", "start_timestamp"),
        "RoundTiming.startTimestamp"
      );
      if (startTimestamp <= 0n || startTimestamp > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new SolanaGatewayConfigurationError(
          "RoundTiming.startTimestamp is out of range"
        );
      }
      return { startTimestamp: Number(startTimestamp) };
    });
  }

  public async getChainNowMs(): Promise<number> {
    const cached = this.chainNowCache;
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      return cached.nowMs;
    }
    return this.withReadRpc(async (connection) => {
      const info = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed");
      if (info === null) {
        throw new SolanaGatewayConfigurationError("Clock sysvar account is missing");
      }
      const nowMs = parseChainNowMs(info.data);
      this.chainNowCache = { nowMs, expiresAt: Date.now() + CHAIN_CLOCK_CACHE_MS };
      return nowMs;
    });
  }

  public async initializeRoundTiming(roundId: number): Promise<ChainConfirmation> {
    const transactionId = await this.invoke("initializeRoundTiming", [
      toAnchorUint64(roundId)
    ], {
      authority: this.wallet?.publicKey,
      housePool: this.housePool,
      round: this.roundPublicKey(roundId),
      roundTiming: this.roundTimingPublicKey(roundId),
      systemProgram: SystemProgram.programId,
      clock: SYSVAR_CLOCK_PUBKEY
    });
    return { transactionId, confirmed: true };
  }

  public async getOpenBet(
    roundId: number,
    player: string
  ): Promise<{ readonly betId: string; readonly amount: bigint } | undefined> {
    const publicKey = parsePublicKey(player, "player");
    const result = await this.withReadRpc((connection) =>
      this.fetchUserBet(roundId, publicKey, connection)
    );
    return parseOpenBet(result, this.betPublicKey(roundId, publicKey));
  }

  public async getWithdrawalRequest(input: {
    readonly player: string;
  }): Promise<ChainWithdrawalRequest | undefined> {
    const playerKey = parsePublicKey(input.player, "player");
    const address = this.withdrawalRequestPublicKey(playerKey);
    return this.withReadRpc(async (connection) => {
      const account = await connection.getAccountInfo(address, "confirmed");
      if (account === null) {
        return undefined;
      }
      const program = this.createProgram(connection);
      const client = resolveNamespaceEntry(program.account, "withdrawalRequest");
      if (client === undefined) {
        throw new SolanaGatewayConfigurationError(
          "WithdrawalRequest account is not present in the IDL"
        );
      }
      const record = await client.fetchNullable(address, "confirmed");
      if (record === null || record === undefined) {
        return undefined;
      }
      if (!isRecord(record)) {
        throw new SolanaGatewayConfigurationError("WithdrawalRequest account is malformed");
      }
      const amount = parseRequiredBigInt(
        accountField(record, "amount", "amount"),
        "WithdrawalRequest.amount"
      );
      const unbondAt = parseRequiredBigInt(
        accountField(record, "unbondAt", "unbond_at"),
        "WithdrawalRequest.unbondAt"
      );
      if (amount <= 0n) {
        return undefined;
      }
      if (unbondAt <= 0n || unbondAt > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new SolanaGatewayConfigurationError("WithdrawalRequest.unbondAt is out of range");
      }
      const unbondAtSeconds = Number(unbondAt);
      const nowSeconds = Math.floor(Date.now() / 1_000);
      return {
        player: input.player,
        amount,
        unbondAtSeconds,
        claimable: nowSeconds >= unbondAtSeconds,
        secondsRemaining: Math.max(0, unbondAtSeconds - nowSeconds)
      };
    });
  }

  private withdrawalRequestPublicKey(player: PublicKey): PublicKey {
    const housePool = this.housePool;
    if (housePool === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    const programId = this.programId;
    if (programId === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    return PublicKey.findProgramAddressSync(
      [Buffer.from("withdrawal"), housePool.toBuffer(), player.toBuffer()],
      programId
    )[0];
  }

  public async getBetState(
    roundId: number,
    player: string
  ): Promise<ChainBetState | undefined> {
    const publicKey = parsePublicKey(player, "player");
    const result = await this.withReadRpc((connection) =>
      this.fetchUserBet(roundId, publicKey, connection)
    );
    if (result === undefined || result === null) {
      return undefined;
    }
    if (!isRecord(result)) {
      throw new SolanaGatewayConfigurationError("UserBet account is malformed");
    }
    const amount = parseRequiredPositiveBigInt(
      accountField(result, "amount", "amount"),
      "UserBet.amount"
    );
    const claimed = parseRequiredBoolean(
      accountField(result, "claimed", "claimed"),
      "UserBet.claimed"
    );
    const autoCashout = parseOptionalMultiplier(
      accountField(result, "autoCashout", "auto_cashout")
    );
    const payoutValue = accountField(result, "payoutLamports", "payout_lamports");
    const payout = payoutValue === undefined || payoutValue === null
      ? undefined
      : parseRequiredBigInt(payoutValue, "UserBet.payoutLamports");
    const cashedOutMultiplier = parseOptionalMultiplier(
      accountField(result, "cashedOutMultiplier", "cashed_out_multiplier")
    );
    return {
      betId: this.betPublicKey(roundId, publicKey).toBase58(),
      amount,
      ...(autoCashout === undefined ? {} : { autoCashout }),
      claimed,
      ...(payout === undefined ? {} : { payout }),
      ...(cashedOutMultiplier === undefined || cashedOutMultiplier <= 0
        ? {}
        : { cashedOutMultiplier })
    };
  }

  public async getBankrollState(): Promise<ChainBankrollState> {
    return this.withReadRpc((connection) => this.fetchBankrollState(connection));
  }

  public async getBalance(): Promise<bigint> {
    return (await this.getBankrollState()).vaultBalanceLamports;
  }

  public async getRoundState(roundId: number): Promise<ChainRoundState | undefined> {
    this.roundSeed(roundId);
    return this.withReadRpc(async (connection) => {
      const program = this.createProgram(connection);
      const client = resolveNamespaceEntry(program.account, "gameRound");
      if (client === undefined) {
        throw new SolanaGatewayConfigurationError("GameRound account is not present in the IDL");
      }
      const account = await client.fetchNullable(this.roundPublicKey(roundId), "confirmed");
      if (account === null || !isRecord(account)) {
        return undefined;
      }
      const accountRoundId = parseRequiredBigInt(
        accountField(account, "roundId", "round_id"),
        "GameRound.roundId"
      );
      if (accountRoundId !== BigInt(roundId)) {
        throw new SolanaGatewayConfigurationError("GameRound.roundId does not match the requested round");
      }
      const status = parseChainRoundStatus(account.status);
      const revealedSeed = parseBytes32(
        accountField(account, "revealedSeed", "revealed_seed"),
        "GameRound.revealedSeed"
      );
      const hasRevealedSeed =
        status === "settled" || status === "voided" || revealedSeed.some((byte) => byte !== 0);
      const crashMultiplier = parseOptionalMultiplier(
        accountField(account, "crashMultiplier", "crash_multiplier")
      );
      const startSlot = parseRequiredBigInt(
        accountField(account, "startSlot", "start_slot"),
        "GameRound.startSlot"
      );
      if (startSlot > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new SolanaGatewayConfigurationError("GameRound.startSlot exceeds the safe integer range");
      }
      return {
        roundId,
        status,
        serverHashCommit: parseBytes32(
          accountField(account, "serverHashCommit", "server_hash_commit"),
          "GameRound.serverHashCommit"
        ),
        clientSeedCommit: parseBytes32(
          accountField(account, "clientSeedCommit", "client_seed_commit"),
          "GameRound.clientSeedCommit"
        ),
        clientSeed: parseBytes32(
          accountField(account, "clientSeed", "client_seed"),
          "GameRound.clientSeed"
        ),
        totalWagered: parseRequiredBigInt(
          accountField(account, "totalWagered", "total_wagered"),
          "GameRound.totalWagered"
        ),
        totalPayout: parseRequiredBigInt(
          accountField(account, "totalPayout", "total_payout"),
          "GameRound.totalPayout"
        ),
        ...(startSlot === 0n ? {} : { startSlot: Number(startSlot) }),
        ...(hasRevealedSeed ? { revealedSeed } : {}),
        ...(crashMultiplier === undefined ? {} : { crashMultiplier })
      };
    });
  }

  public async getBetPlacedEvents(roundId: number): Promise<ChainBetPlacedEvent[]> {
    const state = await this.getRoundState(roundId);
    if (state === undefined) {
      return [];
    }
    const programId = this.programId;
    if (programId === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    const pageSize = this.config.CHAIN_EVENT_BACKFILL_PAGE_SIZE;
    const program = this.createProgram(this.connections[0]!);
    let unreadable = 0;
    const scan = await scanIncrementally<ChainBetPlacedEvent>({
      limit: this.config.CHAIN_EVENT_BACKFILL_LIMIT,
      maxPages: this.config.CHAIN_EVENT_BACKFILL_MAX_PAGES,
      pageSize,
      ...(this.betScanCursors.has(roundId)
        ? { cursor: this.betScanCursors.get(roundId)! }
        : state.startSlot === undefined
          ? {}
          : { cursor: { lastProcessedSlot: state.startSlot - 1 } }),
      fetchPage: async (before) => {
        const signatures = await this.withReadRpc((connection) =>
          connection.getSignaturesForAddress(
            programId,
            {
              limit: pageSize,
              ...(before === undefined ? {} : { before })
            },
            "confirmed"
          )
        );
        return {
          signatures: signatures.map((entry) => ({
            signature: entry.signature,
            slot: entry.slot,
            err: entry.err
          })),
          ...(signatures.at(-1) === undefined ? {} : { lastSignature: signatures.at(-1)!.signature })
        };
      },
      collect: async (signature, slot) => {
        let transaction: Awaited<ReturnType<Connection["getTransaction"]>>;
        try {
          transaction = await this.withReadRpc((connection) =>
            connection.getTransaction(signature, {
              commitment: "confirmed",
              maxSupportedTransactionVersion: 0
            })
          );
        } catch {
          unreadable += 1;
          return undefined;
        }
        const logs = transaction?.meta?.logMessages;
        if (logs === null || logs === undefined) {
          return undefined;
        }
        for (const log of logs) {
          const eventLog = log.startsWith("Program data: ")
            ? log.slice("Program data: ".length)
            : log.startsWith("Program log: ")
              ? log.slice("Program log: ".length)
              : undefined;
          if (eventLog === undefined) {
            continue;
          }
          let decoded: { readonly name: string; readonly data: unknown } | null;
          try {
            decoded = program.coder.events.decode(eventLog);
          } catch {
            continue;
          }
          if (decoded === null || normalizeEventName(decoded.name) !== "betplaced") {
            continue;
          }
          try {
            const event = this.parseBetPlacedEvent(decoded.data, slot, signature);
            if (event.roundId === roundId) {
              return event;
            }
          } catch (error) {
            this.logger?.warn(
              { error: error instanceof Error ? error.message : "Malformed backfilled BetPlaced event" },
              "Ignoring malformed backfilled Solana BetPlaced event"
            );
          }
        }
        return undefined;
      }
    });
    this.betScanCursors.set(roundId, scan.cursor);
    if (scan.truncated) {
      this.logger?.warn(
        {
          roundId,
          scanned: scan.scanned,
          limit: this.config.CHAIN_EVENT_BACKFILL_LIMIT
        },
        "Bet event backfill stopped at its configured limit and may be incomplete"
      );
    }
    const events = [...scan.items];
    if (unreadable > 0) {
      this.logger?.warn(
        { roundId, unreadable },
        "Some Solana transactions could not be read during bet event backfill"
      );
    }
    return events.reverse();
  }

  public subscribe(listener: (event: ChainLifecycleEvent) => void): () => void {
    this.listeners.add(listener);
    const pending = this.pendingBetEvents.splice(0);
    for (const event of pending) {
      try {
        listener(event);
      } catch {
        continue;
      }
    }
    return () => this.listeners.delete(listener);
  }

  private async assertEventStreamReachable(): Promise<void> {
    const primaryRpcUrl = this.config.SOLANA_RPC_URLS[0];
    if (primaryRpcUrl === undefined) {
      return;
    }
    const websocketUrl = this.config.SOLANA_WS_URL ?? deriveWebsocketUrl(primaryRpcUrl);
    const reachable = await probeWebsocket(websocketUrl);
    if (reachable) {
      this.logger?.debug({ websocketUrl }, "Solana event websocket is reachable");
      return;
    }
    const message =
      `The Solana event websocket at ${websocketUrl} is not reachable, so live bet events will ` +
      "not stream in. The engine falls back to interval polling, which is slower and bounded by " +
      "CHAIN_BET_POLL_MS. Set SOLANA_WS_URL explicitly if this endpoint is wrong.";
    if (this.config.CHAIN_REQUIRE_WS) {
      throw new SolanaGatewayConfigurationError(message);
    }
    this.logger?.warn({ websocketUrl }, message);
  }

  private createTickMessage(input: ChainCashoutInput, player: PublicKey): Uint8Array {
    if (this.programId === undefined || this.housePool === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    return tickProofMessage({
      programId: this.programId.toBuffer(),
      housePool: this.housePool.toBuffer(),
      roundId: input.roundId,
      player: player.toBuffer(),
      cashoutMultiplier: input.multiplier,
      elapsedMs: input.elapsedMs
    });
  }

  private createTickProof(input: ChainCashoutInput, player: PublicKey): Uint8Array {
    const signer = this.tickSigner;
    if (signer === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    return signer.signMessage(this.createTickMessage(input, player));
  }

  private roundPublicKey(roundId: number): PublicKey {
    const programId = this.programId;
    if (programId === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    return PublicKey.findProgramAddressSync(
      [Buffer.from("round"), this.roundSeed(roundId)],
      programId
    )[0];
  }

  private roundTimingPublicKey(roundId: number): PublicKey {
    const programId = this.programId;
    if (programId === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    return PublicKey.findProgramAddressSync(
      [Buffer.from("round-timing"), this.roundSeed(roundId)],
      programId
    )[0];
  }

  private betPublicKey(roundId: number, player: PublicKey): PublicKey {
    const programId = this.programId;
    if (programId === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    return PublicKey.findProgramAddressSync(
      [Buffer.from("bet"), this.roundSeed(roundId), player.toBuffer()],
      programId
    )[0];
  }

  private bankrollVaultPublicKey(): PublicKey {
    const programId = this.programId;
    const housePool = this.housePool;
    if (programId === undefined || housePool === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    return PublicKey.findProgramAddressSync(
      [Buffer.from("house-vault"), housePool.toBuffer()],
      programId
    )[0];
  }

  private roundSeed(roundId: number): Buffer {
    if (!Number.isSafeInteger(roundId) || roundId < 0) {
      throw new RangeError("Round id must be a non-negative safe integer");
    }
    const output = new Uint8Array(8);
    new DataView(output.buffer).setBigUint64(0, BigInt(roundId), true);
    return Buffer.from(output);
  }

  private async fetchBankrollState(connection: Connection): Promise<ChainBankrollState> {
    if (this.housePool === undefined || this.lpMint === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    const program = this.createProgram(connection);
    const client = resolveNamespaceEntry(program.account, "housePool");
    if (client === undefined) {
      throw new SolanaGatewayConfigurationError("HousePool account is not present in the IDL");
    }
    const account = await client.fetchNullable(this.housePool, "confirmed");
    if (account === null || !isRecord(account)) {
      throw new SolanaGatewayConfigurationError("HousePool account is missing or malformed");
    }
    const authority = parseAccountPublicKey(
      accountField(account, "authority", "authority"),
      "HousePool.authority"
    );
    const accountLpMint = parseAccountPublicKey(
      accountField(account, "lpMint", "lp_mint"),
      "HousePool.lpMint"
    );
    if (!accountLpMint.equals(this.lpMint)) {
      throw new SolanaGatewayConfigurationError("SOLANA_LP_MINT does not match HousePool.lpMint");
    }
    const totalSolStaked = parseRequiredBigInt(
      accountField(account, "totalSolStaked", "total_sol_staked"),
      "HousePool.totalSolStaked"
    );
    const activeProfitReserve = parseRequiredBigInt(
      accountField(account, "activeProfitReserve", "active_profit_reserve"),
      "HousePool.activeProfitReserve"
    );
    const activeWagerReserve = parseRequiredBigInt(
      accountField(account, "activeWagerReserve", "active_wager_reserve"),
      "HousePool.activeWagerReserve"
    );
    const queuedWithdrawals = parseRequiredBigInt(
      accountField(account, "totalQueuedWithdrawals", "total_queued_withdrawals"),
      "HousePool.totalQueuedWithdrawals"
    );
    const houseEdgeBps = parseRequiredBps(
      accountField(account, "houseEdgeBps", "house_edge_bps"),
      "HousePool.houseEdgeBps"
    );
    const paused = parseRequiredBoolean(
      accountField(account, "isPaused", "is_paused"),
      "HousePool.isPaused"
    );
    const maxPayoutRatioBps = parseRequiredBps(
      accountField(account, "maxPayoutRatioBps", "max_payout_ratio_bps"),
      "HousePool.maxPayoutRatioBps"
    );
    const unbondingSeconds = parseRequiredUnbondingSeconds(
      accountField(account, "unbondingSeconds", "unbonding_seconds"),
      "HousePool.unbondingSeconds"
    );
    const supplyResponse = await connection.getTokenSupply(this.lpMint, "confirmed");
    const lpSupply = parseRequiredBigInt(supplyResponse.value.amount, "LP mint supply");
    const nextRoundId = parseRequiredRoundId(
      accountField(account, "nextRoundId", "next_round_id"),
      "HousePool.nextRoundId"
    );
    const hasActiveRound = parseRequiredBoolean(
      accountField(account, "hasActiveRound", "has_active_round"),
      "HousePool.hasActiveRound"
    );
    const activeRoundId = parseRequiredRoundId(
      accountField(account, "activeRoundId", "active_round_id"),
      "HousePool.activeRoundId"
    );
    const vaultBalance = await connection.getBalance(
      this.bankrollVaultPublicKey(),
      "confirmed"
    );
    const tickAuthority = parseAccountPublicKey(
      accountField(account, "tickAuthority", "tick_authority"),
      "HousePool.tickAuthority"
    );
    const vaultBalanceLamports = parseRequiredBigInt(vaultBalance, "Bankroll vault balance");
    return {
      bankroll: {
        totalSolStaked,
        lpSupply,
        exchangeRate: computeExchangeRate(totalSolStaked, lpSupply),
        activeProfitReserve,
        activeWagerReserve,
        queuedWithdrawals,
        paused,
        maxPayoutRatioBps,
        unbondingSeconds
      },
      houseEdgeBps,
      authority: authority.toBase58(),
      tickAuthority: tickAuthority,
      vaultBalanceLamports,
      nextRoundId,
      hasActiveRound,
      activeRoundId
    };
  }

  private async fetchUserBet(
    roundId: number,
    player: PublicKey,
    connection: Connection
  ): Promise<unknown> {
    const program = this.createProgram(connection);
    const client = resolveNamespaceEntry(program.account, "userBet");
    if (client === undefined) {
      return undefined;
    }
    return client.fetchNullable(this.betPublicKey(roundId, player), "confirmed");
  }

  private async invoke(
    methodName: string,
    args: readonly unknown[],
    accounts: ProgramAccounts,
    preInstructions: readonly TransactionInstruction[] = []
  ): Promise<string> {
    return this.withWriteRpc(methodName, async (connection) => {
      const program = this.createProgram(connection);
      const method = resolveNamespaceEntry(program.methods, methodName);
      if (typeof method !== "function") {
        throw new SolanaGatewayMethodError(methodName);
      }
      const builder = (method as AnchorMethod)(...args);
      const configured = this.accountMap[toCamelCase(methodName)] ?? {};
      const configuredBuilder = builder.accounts({
        ...configured,
        ...accounts
      });
      if (preInstructions.length === 0) {
        return configuredBuilder.rpc();
      }
      return configuredBuilder.preInstructions(preInstructions).rpc();
    });
  }

  private createProvider(connection: Connection): AnchorProvider & {
    sendAndConfirm: (
      transaction: Transaction | VersionedTransaction,
      signers?: readonly Keypair[],
      options?: { readonly commitment?: Commitment; readonly skipPreflight?: boolean }
    ) => Promise<string>;
  } {
    if (this.wallet === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    const provider = new AnchorProvider(connection, this.wallet, {
      commitment: "confirmed" satisfies Commitment
    }) as AnchorProvider & {
      sendAndConfirm: (
        transaction: Transaction | VersionedTransaction,
        signers?: readonly Signer[],
        options?: { readonly commitment?: Commitment; readonly skipPreflight?: boolean }
      ) => Promise<string>;
    };
    provider.sendAndConfirm = async (transaction, signers = [], options) =>
      this.sendAndConfirmTransaction(connection, transaction, [...signers], options);
    return provider;
  }

  private async sendAndConfirmTransaction(
    connection: Connection,
    transaction: Transaction | VersionedTransaction,
    signers: readonly Signer[],
    options?: { readonly commitment?: Commitment; readonly skipPreflight?: boolean }
  ): Promise<string> {
    const wallet = this.wallet;
    if (wallet === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    const commitment = options?.commitment ?? "confirmed";
    const target: "processed" | "confirmed" | "finalized" =
      commitment === "finalized" || commitment === "confirmed" || commitment === "processed"
        ? commitment
        : "confirmed";
    if (transaction instanceof VersionedTransaction) {
      const signature = await this.sendVersioned(
        connection,
        transaction,
        [...signers],
        wallet,
        commitment,
        options?.skipPreflight ?? false
      );
      return this.awaitConfirmation(connection, signature, target, "confirm");
    }
    transaction.feePayer = transaction.feePayer ?? wallet.publicKey;
    if (transaction.recentBlockhash === undefined) {
      transaction.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    }
    await wallet.signTransaction(transaction);
    for (const signer of signers) {
      transaction.sign(signer);
    }
    const bytes = transaction.serialize();
    const signature = await connection.sendRawTransaction(bytes, {
      skipPreflight: options?.skipPreflight ?? false,
      preflightCommitment: commitment
    });
    return this.awaitConfirmation(connection, signature, target, "confirm", async () => {
      await connection.sendRawTransaction(bytes, {
        skipPreflight: true,
        preflightCommitment: commitment,
        maxRetries: 0
      });
    });
  }

  private async sendVersioned(
    connection: Connection,
    transaction: VersionedTransaction,
    signers: readonly Signer[],
    wallet: SolanaWalletAdapter,
    commitment: Commitment,
    skipPreflight: boolean
  ): Promise<string> {
    const keypairSigners = signers.filter((signer): signer is Keypair => "secretKey" in signer);
    await wallet.signTransaction(transaction);
    transaction.sign(keypairSigners);
    const signature = await connection.sendRawTransaction(transaction.serialize(), {
      skipPreflight,
      preflightCommitment: commitment
    });
    return signature;
  }

  private async awaitConfirmation(
    connection: Connection,
    signature: string,
    target: "processed" | "confirmed" | "finalized",
    operation: string,
    rebroadcast?: () => Promise<void>
  ): Promise<string> {
    const startedAt = Date.now();
    const { outcome, status } = await awaitSignatureConfirmation({
      signature,
      target,
      deadlineMs: Date.now() + this.config.CHAIN_CONFIRM_TIMEOUT_MS,
      now: () => Date.now(),
      sleep: (milliseconds) =>
        new Promise<void>((resolvePromise) => setTimeout(resolvePromise, milliseconds)),
      pollIntervalMs: CONFIRMATION_POLL_INTERVAL_MS,
      fetchStatus: async (candidate) => {
        const response = await connection.getSignatureStatuses([candidate], {
          searchTransactionHistory: true
        });
        const status = response.value[0];
        if (status === null || status === undefined) {
          return null;
        }
        return { err: status.err, confirmationStatus: status.confirmationStatus ?? null };
      }
    });
    if (outcome === "confirmed") {
      return signature;
    }
    if (outcome === "failed") {
      throw new SolanaGatewayTransactionError(signature, status?.err);
    }
    // A transaction that is never seen is usually dropped rather than rejected.
    // Re-sending the identical bytes yields the identical signature, so this is
    // safe to repeat and cannot pay twice.
    if (rebroadcast !== undefined) {
      for (let attempt = 1; attempt <= REBROADCAST_ATTEMPTS; attempt += 1) {
        try {
          await rebroadcast();
        } catch {
          break;
        }
        const retried = await awaitSignatureConfirmation({
          signature,
          target,
          deadlineMs: Date.now() + this.config.CHAIN_CONFIRM_TIMEOUT_MS,
          now: () => Date.now(),
          sleep: (milliseconds) =>
            new Promise<void>((resolvePromise) => setTimeout(resolvePromise, milliseconds)),
          pollIntervalMs: CONFIRMATION_POLL_INTERVAL_MS,
          fetchStatus: async (candidate) => {
            const response = await connection.getSignatureStatuses([candidate], {
              searchTransactionHistory: true
            });
            const found = response.value[0];
            if (found === null || found === undefined) {
              return null;
            }
            return { err: found.err, confirmationStatus: found.confirmationStatus ?? null };
          }
        });
        if (retried.outcome === "confirmed") {
          return signature;
        }
        if (retried.outcome === "failed") {
          throw new SolanaGatewayTransactionError(signature, retried.status?.err);
        }
      }
    }
    throw new AmbiguousConfirmationError(
      operation,
      new Error(
        `signature ${signature} did not confirm within the configured timeout ` +
          `(timeoutMs=${String(this.config.CHAIN_CONFIRM_TIMEOUT_MS)}, ` +
          `lastStatus=${status === null ? "none" : JSON.stringify(status)}, ` +
          `elapsedMs=${String(Date.now() - startedAt)})`
      )
    );
  }

  private createProgram(connection: Connection): AnchorProgram {
    if (this.wallet === undefined || this.idl === undefined || this.programId === undefined) {
      throw new SolanaGatewayConfigurationError("Solana gateway is not initialized");
    }
    const provider = this.createProvider(connection);
    const configuredIdl = {
      ...this.idl,
      address: this.programId.toBase58()
    };
    return new Program(configuredIdl, provider);
  }

  private async withReadRpc<T>(
    operation: (connection: Connection) => Promise<T>
  ): Promise<T> {
    const release = await this.semaphore.acquire();
    try {
      let lastError: unknown;
      for (let attempt = 0; attempt < this.config.CHAIN_RETRY_ATTEMPTS; attempt += 1) {
        const connection = this.connections[this.connectionIndex]!;
        this.connectionIndex = (this.connectionIndex + 1) % this.connections.length;
        try {
          return await operation(connection);
        } catch (error) {
          if (error instanceof SolanaGatewayConfigurationError) {
            throw error;
          }
          lastError = error;
          this.logger?.warn(
            { attempt: attempt + 1, dependency: "solana-rpc" },
            "Solana RPC read failed; trying failover"
          );
          if (attempt + 1 < this.config.CHAIN_RETRY_ATTEMPTS) {
            await delay(this.config.CHAIN_RETRY_BASE_MS * 2 ** attempt);
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error("Solana RPC read failed");
    } finally {
      release();
    }
  }

  private async withWriteRpc<T>(
    operationName: string,
    operation: (connection: Connection) => Promise<T>
  ): Promise<T> {
    const release = await this.semaphore.acquire();
    try {
      const connection = this.connections[this.connectionIndex]!;
      this.connectionIndex = (this.connectionIndex + 1) % this.connections.length;
      try {
        return await operation(connection);
      } catch (error) {
        if (
          error instanceof SolanaGatewayMethodError ||
          error instanceof SolanaGatewayConfigurationError ||
          error instanceof SolanaGatewayTransactionError
        ) {
          throw error;
        }
        throw new AmbiguousConfirmationError(operationName, error);
      }
    } finally {
      release();
    }
  }

  private async emitConfirmation(
    kind: Exclude<ChainLifecycleEvent["kind"], "bet_placed">,
    roundId: number,
    transactionId: string
  ): Promise<ChainConfirmation> {
    const event: ChainLifecycleEvent = {
      kind,
      roundId,
      transactionId,
      confirmed: true,
      createdAt: Date.now()
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        continue;
      }
    }
    return { transactionId, confirmed: true };
  }

  private handleBetPlacedEvent(
    raw: unknown,
    rawSlot: number,
    rawSignature: string
  ): void {
    try {
      const event = this.parseBetPlacedEvent(raw, rawSlot, rawSignature);
      if (this.listeners.size === 0) {
        if (this.pendingBetEvents.length < 10_000) {
          this.pendingBetEvents.push(event);
        }
        return;
      }
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          continue;
        }
      }
    } catch (error) {
      this.logger?.warn(
        { error: error instanceof Error ? error.message : "Malformed BetPlaced event" },
        "Ignoring malformed Solana BetPlaced event"
      );
    }
  }

  private parseBetPlacedEvent(
    raw: unknown,
    rawSlot: number,
    rawSignature: string
  ): ChainBetPlacedEvent {
    if (!isRecord(raw)) {
      throw new SolanaGatewayConfigurationError("BetPlaced event is not an object");
    }
    const roundId = parseEventRoundId(eventField(raw, "roundId", "round_id"));
    const rawPlayer = eventField(raw, "player");
    const player = rawPlayer instanceof PublicKey
      ? rawPlayer
      : typeof rawPlayer === "string"
        ? parsePublicKey(rawPlayer, "BetPlaced.player")
        : (() => {
            throw new SolanaGatewayConfigurationError("BetPlaced.player is malformed");
          })();
    const amount = parseRequiredPositiveBigInt(eventField(raw, "amount"), "BetPlaced.amount");
    const autoCashout = parseRequiredMultiplier(
      eventField(raw, "autoCashout", "auto_cashout"),
      "BetPlaced.autoCashout"
    );
    const reservedProfit = parseRequiredBigInt(
      eventField(raw, "reservedProfit", "reserved_profit"),
      "BetPlaced.reservedProfit"
    );
    const signatureBytes = decodeBase58(rawSignature);
    if (signatureBytes === undefined || signatureBytes.length !== 64) {
      throw new SolanaGatewayConfigurationError("BetPlaced.signature is malformed");
    }
    if (!Number.isSafeInteger(rawSlot) || rawSlot < 0) {
      throw new SolanaGatewayConfigurationError("BetPlaced.slot is malformed");
    }
    return {
      kind: "bet_placed",
      roundId,
      betId: this.betPublicKey(roundId, player).toBase58(),
      player: player.toBase58(),
      amount,
      autoCashout,
      reservedProfit,
      signature: rawSignature,
      slot: rawSlot,
      transactionId: rawSignature,
      confirmed: true,
      createdAt: Date.now()
    };
  }

  private assertBetPlacedIdl(idl: Idl): void {
    const idlRecord: unknown = idl;
    if (!isRecord(idlRecord)) {
      throw new SolanaGatewayConfigurationError("The Solana IDL is malformed");
    }
    const events = idlRecord.events;
    if (!Array.isArray(events)) {
      throw new SolanaGatewayConfigurationError("The Solana IDL does not define program events");
    }
    const eventValues: readonly unknown[] = events;
    const event = eventValues.find(
      (value) => isRecord(value) && typeof value.name === "string" &&
        normalizeEventName(value.name) === "betplaced"
    );
    if (event === undefined) {
      throw new SolanaGatewayConfigurationError("The Solana IDL does not define BetPlaced");
    }
    const eventRecord = event as unknown;
    let eventFields: unknown = isRecord(eventRecord) ? eventRecord.fields : undefined;
    if (!Array.isArray(eventFields) && Array.isArray(idlRecord.types)) {
      const typeValues: readonly unknown[] = idlRecord.types;
      const eventType = typeValues.find(
        (value) => isRecord(value) && typeof value.name === "string" &&
          normalizeEventName(value.name) === "betplaced"
      );
      if (isRecord(eventType) && isRecord(eventType.type)) {
        eventFields = eventType.type.fields;
      }
    }
    if (!Array.isArray(eventFields)) {
      throw new SolanaGatewayConfigurationError("The Solana IDL BetPlaced fields are malformed");
    }
    const eventFieldValues: readonly unknown[] = eventFields;
    const fields = new Map<string, unknown>();
    for (const field of eventFieldValues) {
      if (isRecord(field) && typeof field.name === "string") {
        fields.set(field.name.replace(/_/g, "").toLowerCase(), field.type);
      }
    }
    const required: ReadonlyArray<readonly [string, string | readonly string[]]> = [
      ["roundid", "u64"],
      ["player", ["publicKey", "pubkey"]],
      ["amount", "u64"],
      ["autocashout", "u32"],
      ["reservedprofit", "u64"]
    ];
    for (const [name, type] of required) {
      if (!idlFieldTypeMatches(fields.get(name), type)) {
        throw new SolanaGatewayConfigurationError(`The Solana IDL BetPlaced.${name} field is malformed`);
      }
    }
  }

  private assertAccountMap(idl: Idl, accountMap: Record<string, ProgramAccounts>): void {
    for (const [method, accounts] of Object.entries(accountMap)) {
      const instruction = idl.instructions.find(
        (candidate) => toCamelCase(candidate.name) === method
      );
      if (instruction === undefined) {
        throw new SolanaGatewayConfigurationError(`Account map references unknown method ${method}`);
      }
      const allowed = new Set(instruction.accounts.map((account) => toCamelCase(account.name)));
      for (const name of Object.keys(accounts)) {
        if (!allowed.has(name)) {
          throw new SolanaGatewayConfigurationError(
            `Account map for ${method} references unknown account ${name}`
          );
        }
      }
    }
  }

  private async removeBetEventListener(): Promise<void> {
    const program = this.eventProgram;
    const listenerId = this.eventListenerId;
    this.eventProgram = undefined;
    this.eventListenerId = undefined;
    if (program !== undefined && listenerId !== undefined) {
      await program.removeEventListener(listenerId);
    }
  }

  private async loadWallet(): Promise<SolanaWalletAdapter> {
    const path = this.config.RELAYER_KEYPAIR_PATH;
    if (path === undefined) {
      throw new SolanaGatewayConfigurationError("RELAYER_KEYPAIR_PATH is required in anchor mode");
    }
    return this.loadKeypair(path, "RELAYER_KEYPAIR_PATH");
  }

  private async loadTickSigner(): Promise<SolanaWalletAdapter> {
    const path = this.config.TICK_SIGNER_KEYPAIR_PATH;
    if (path === undefined) {
      this.logger?.warn(
        {},
        "TICK_SIGNER_KEYPAIR_PATH is unset; tick proofs reuse the relayer key instead of a separate signer"
      );
      return this.wallet!;
    }
    return this.loadKeypair(path, "TICK_SIGNER_KEYPAIR_PATH");
  }

  private async loadKeypair(path: string, label: string): Promise<SolanaWalletAdapter> {
    const absolutePath = resolveProjectPath(path);
    const stats = await stat(absolutePath).catch(() => undefined);
    if (stats === undefined || !stats.isFile()) {
      throw new SolanaGatewayConfigurationError(`${label} does not point to a readable file`);
    }
    if ((stats.mode & 0o077) !== 0) {
      throw new SolanaGatewayConfigurationError(
        `${label} must not be readable by group or other users`
      );
    }
    const parsed = JSON.parse(await readFile(absolutePath, "utf8")) as unknown;
    const secret = extractSecretKey(parsed);
    return new SolanaWalletAdapter(Keypair.fromSecretKey(Uint8Array.from(secret)));
  }

  private async loadIdl(): Promise<Idl> {
    if (this.config.SOLANA_IDL_JSON !== undefined) {
      return parseIdl(JSON.parse(this.config.SOLANA_IDL_JSON) as unknown);
    }
    if (this.config.SOLANA_IDL_PATH !== undefined) {
      const path = resolveProjectPath(this.config.SOLANA_IDL_PATH);
      return parseIdl(JSON.parse(await readFile(path, "utf8")) as unknown);
    }
    throw new SolanaGatewayConfigurationError(
      "SOLANA_IDL_PATH or SOLANA_IDL_JSON is required in anchor mode"
    );
  }

  private async loadAccountMap(): Promise<Record<string, ProgramAccounts>> {
    const value = this.config.SOLANA_ACCOUNT_MAP_JSON;
    if (value === undefined) {
      return {};
    }
    const parsed = JSON.parse(value) as unknown;
    if (!isRecord(parsed)) {
      throw new SolanaGatewayConfigurationError("SOLANA_ACCOUNT_MAP_JSON must be an object");
    }
    const result: Record<string, ProgramAccounts> = {};
    for (const [method, accounts] of Object.entries(parsed)) {
      if (!isRecord(accounts)) {
        throw new SolanaGatewayConfigurationError(
          `Account map for ${method} must be an object`
        );
      }
      result[toCamelCase(method)] = normalizeAccounts(accounts);
    }
    return result;
  }
}

class SolanaWalletAdapter {
  public readonly payer: Keypair;

  public constructor(private readonly keypair: Keypair) {
    this.payer = keypair;
  }

  public get publicKey(): PublicKey {
    return this.keypair.publicKey;
  }

  public async signTransaction<T extends Transaction | VersionedTransaction>(transaction: T): Promise<T> {
    if (transaction instanceof Transaction) {
      transaction.sign(this.keypair);
    } else {
      transaction.sign([this.keypair]);
    }
    return transaction;
  }

  public async signAllTransactions<T extends Transaction | VersionedTransaction>(transactions: T[]): Promise<T[]> {
    for (const transaction of transactions) {
      await this.signTransaction(transaction);
    }
    return transactions;
  }

  public signMessage(message: Uint8Array): Uint8Array {
    return ed25519.sign(message, this.keypair.secretKey.slice(0, 32));
  }
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  public constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new RangeError("Semaphore capacity must be positive");
    }
  }

  public async acquire(): Promise<() => void> {
    if (this.active < this.capacity) {
      this.active += 1;
      return () => this.release();
    }
    await new Promise<void>((resolvePromise) => this.waiters.push(resolvePromise));
    this.active += 1;
    return () => this.release();
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    if (next !== undefined) {
      next();
    }
  }
}

function parsePublicKey(value: string, name: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    throw new SolanaGatewayConfigurationError(`${name} is not a valid Solana public key`);
  }
}

function normalizeAccounts(accounts: ProgramAccounts): ProgramAccounts {
  const normalized: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(accounts)) {
    const normalizedName = toCamelCase(name);
    if (typeof value === "string") {
      try {
        normalized[normalizedName] = new PublicKey(value);
      } catch {
        normalized[normalizedName] = value;
      }
    } else if (Array.isArray(value)) {
      normalized[normalizedName] = value.map((item) => normalizeAccountValue(item));
    } else {
      normalized[normalizedName] = value;
    }
  }
  return normalized;
}

function normalizeAccountValue(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  try {
    return new PublicKey(value);
  } catch {
    return value;
  }
}

function parseIdl(value: unknown): Idl {
  if (!isRecord(value) || !Array.isArray(value.instructions)) {
    throw new SolanaGatewayConfigurationError("Solana IDL is invalid");
  }
  return value as Idl;
}

function readIdlAddress(idl: Idl): string | undefined {
  const address = (idl as Idl & { address?: unknown }).address;
  return typeof address === "string" ? address : undefined;
}

function extractSecretKey(value: unknown): number[] {
  if (Array.isArray(value) && value.every((item) => Number.isInteger(item))) {
    return value.map((item) => Number(item));
  }
  if (isRecord(value) && Array.isArray(value.secretKey)) {
    return value.secretKey.map((item) => Number(item));
  }
  throw new SolanaGatewayConfigurationError("Relayer keypair file has an invalid shape");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function accountField(
  account: Record<string, unknown>,
  camelCase: string,
  snakeCase: string
): unknown {
  return account[camelCase] ?? account[snakeCase];
}

function eventField(record: Record<string, unknown>, camelCase: string, snakeCase?: string): unknown {
  return record[camelCase] ?? (snakeCase === undefined ? undefined : record[snakeCase]);
}

function parseEventRoundId(value: unknown): number {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new SolanaGatewayConfigurationError("BetPlaced.roundId is malformed");
  }
  const parsed = parseChainAmount(value);
  if (parsed === undefined || parsed < 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new SolanaGatewayConfigurationError("BetPlaced.roundId is malformed");
  }
  return Number(parsed);
}

function parseChainRoundStatus(value: unknown): ChainRoundState["status"] {
  if (value === 0) {
    return "waiting";
  }
  if (value === 1) {
    return "active";
  }
  if (value === 2) {
    return "crashed";
  }
  if (value === 3) {
    return "settled";
  }
  if (value === 4) {
    return "voided";
  }
  if (
    value === "waiting" ||
    value === "active" ||
    value === "crashed" ||
    value === "settled" ||
    value === "voided"
  ) {
    return value;
  }
  if (isRecord(value)) {
    if (Object.hasOwn(value, "waiting")) {
      return "waiting";
    }
    if (Object.hasOwn(value, "active")) {
      return "active";
    }
    if (Object.hasOwn(value, "crashed")) {
      return "crashed";
    }
    if (Object.hasOwn(value, "settled")) {
      return "settled";
    }
    if (Object.hasOwn(value, "voided")) {
      return "voided";
    }
  }
  throw new SolanaGatewayConfigurationError("GameRound.status is malformed");
}

function parseBytes32(value: unknown, name: string): Uint8Array {
  if (value instanceof Uint8Array && value.length === 32) {
    return Uint8Array.from(value);
  }
  if (Array.isArray(value) && value.length === 32 && value.every((item) => Number.isInteger(item))) {
    return Uint8Array.from(value.map((item) => Number(item)));
  }
  throw new SolanaGatewayConfigurationError(`${name} is malformed`);
}

function parseRequiredPositiveBigInt(value: unknown, name: string): bigint {
  const parsed = parseRequiredBigInt(value, name);
  if (parsed === 0n) {
    throw new SolanaGatewayConfigurationError(`${name} must be positive`);
  }
  return parsed;
}

const CHAIN_CLOCK_CACHE_MS = 500;
const CONFIRMATION_POLL_INTERVAL_MS = 400;

const REBROADCAST_ATTEMPTS = 3;
const CLOCK_SYSVAR_TIMESTAMP_OFFSET = 32;
const MIN_PLAUSIBLE_UNIX_SECONDS = 1_000_000_000n;

export function parseChainNowMs(data: Buffer): number {
  if (data.length < CLOCK_SYSVAR_TIMESTAMP_OFFSET + 8) {
    throw new SolanaGatewayConfigurationError("Clock sysvar account is malformed");
  }
  const seconds = data.readBigInt64LE(CLOCK_SYSVAR_TIMESTAMP_OFFSET);
  if (seconds < MIN_PLAUSIBLE_UNIX_SECONDS) {
    throw new SolanaGatewayConfigurationError(
      "Clock sysvar timestamp is implausible; refusing to derive elapsed time from it"
    );
  }
  return Number(seconds) * 1_000;
}

function parseRequiredRoundId(value: unknown, name: string): number {
  const parsed = parseRequiredBigInt(value, name);
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new SolanaGatewayConfigurationError(`${name} exceeds the safe integer range`);
  }
  return Number(parsed);
}

function parseRequiredMultiplier(value: unknown, name: string): number {
  const parsed = parseOptionalMultiplier(value);
  if (parsed === undefined) {
    throw new SolanaGatewayConfigurationError(`${name} is malformed`);
  }
  return parsed;
}

function idlFieldTypeMatches(
  value: unknown,
  expected: string | readonly string[]
): boolean {
  if (typeof expected !== "string") {
    return expected.some((candidate) => idlFieldTypeMatches(value, candidate));
  }
  if (value === expected) {
    return true;
  }
  return isRecord(value) && Object.hasOwn(value, expected);
}

function parseRequiredBigInt(value: unknown, name: string): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new SolanaGatewayConfigurationError(`${name} is not a safe integer`);
  }
  const parsed = parseChainAmount(value);
  if (parsed === undefined || parsed < 0n || parsed > MAX_U64) {
    throw new SolanaGatewayConfigurationError(`${name} is malformed`);
  }
  return parsed;
}

function parseRequiredBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new SolanaGatewayConfigurationError(`${name} is malformed`);
  }
  return value;
}

function parseRequiredUnbondingSeconds(value: unknown, name: string): number {
  const parsed = parseRequiredBigInt(value, name);
  if (parsed < 1n || parsed > 2_592_000n) {
    throw new SolanaGatewayConfigurationError(`${name} is outside the allowed range`);
  }
  return Number(parsed);
}

function parseRequiredBps(value: unknown, name: string): number {
  const parsed = parseRequiredBigInt(value, name);
  if (parsed < 1n || parsed > 2_000n) {
    throw new SolanaGatewayConfigurationError(`${name} is outside the allowed range`);
  }
  return Number(parsed);
}

function parseAccountPublicKey(value: unknown, name: string): PublicKey {
  if (value instanceof PublicKey) {
    return value;
  }
  if (typeof value === "string") {
    try {
      return new PublicKey(value);
    } catch {
      throw new SolanaGatewayConfigurationError(`${name} is malformed`);
    }
  }
  throw new SolanaGatewayConfigurationError(`${name} is malformed`);
}

function computeExchangeRate(total: bigint, supply: bigint): number {
  if (total < 0n || supply < 0n) {
    throw new SolanaGatewayConfigurationError("Bankroll values cannot be negative");
  }
  if (supply === 0n) {
    return total === 0n ? 1 : 0;
  }
  const scaled = (total * 1_000_000n) / supply;
  const result = Number(scaled) / 1_000_000;
  if (!Number.isFinite(result)) {
    throw new SolanaGatewayConfigurationError("Exchange rate is not finite");
  }
  return result;
}

function parseChainAmount(value: unknown): bigint | undefined {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string" || typeof value === "number") {
    try {
      return BigInt(value);
    } catch {
      return undefined;
    }
  }
  if (typeof value === "object" && value !== null) {
    const toString = (value as { toString?: unknown }).toString;
    if (typeof toString === "function") {
      try {
        const text = Reflect.apply(toString, value, []) as string;
        return BigInt(text);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function parseOpenBet(
  value: unknown,
  fallbackId: PublicKey
): { readonly betId: string; readonly amount: bigint } | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const claimed = value.claimed ?? value.isClaimed;
  if (claimed === true) {
    return undefined;
  }
  const id = value.betId ?? value.bet_id ?? value.id;
  const amount = value.amount ?? value.amountLamports ?? value.amount_lamports;
  const betId = typeof id === "string" ? id : fallbackId.toBase58();
  if (amount === null || amount === undefined) {
    return undefined;
  }
  try {
    const parsedAmount = parseChainAmount(amount);
    if (parsedAmount === undefined) {
      return undefined;
    }
    if (parsedAmount <= 0n) {
      return undefined;
    }
    const autoValue = value.autoCashout ?? value.auto_cashout;
    const autoCashout = autoValue === undefined
      ? undefined
      : parseOptionalMultiplier(autoValue);
    if (autoValue !== undefined && autoCashout === undefined) {
      return undefined;
    }
    const reservedValue = value.reservedProfit ?? value.reserved_profit;
    const reservedProfit = reservedValue === undefined
      ? undefined
      : parseRequiredBigInt(reservedValue, "UserBet.reservedProfit");
    return {
      betId,
      amount: parsedAmount,
      ...(autoCashout === undefined ? {} : { autoCashout }),
      ...(reservedProfit === undefined ? {} : { reservedProfit })
    };
  } catch {
    return undefined;
  }
}

function parseOptionalMultiplier(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 100 && value <= MAX_MULTIPLIER
      ? value
      : undefined;
  }
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 100 && number <= MAX_MULTIPLIER
      ? number
      : undefined;
  }
  if (typeof value === "string") {
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 100 && number <= MAX_MULTIPLIER
      ? number
      : undefined;
  }
  if (isRecord(value)) {
    for (const key of [
      "multiplier",
      "autoCashoutMultiplier",
      "auto_cashout_multiplier",
      "autoCashout",
      "auto_cashout",
      "cashoutMultiplier",
      "cashout_multiplier"
    ]) {
      const parsed = parseOptionalMultiplier(value[key]);
      if (parsed !== undefined) {
        return parsed;
      }
    }
    const numeric = parseChainAmount(value);
    if (numeric !== undefined) {
      return parseOptionalMultiplier(numeric);
    }
  }
  return undefined;
}

function resolveProjectPath(path: string): string {
  return resolve(PROJECT_ROOT, path);
}

export function toAnchorUint64(value: number): BN {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Anchor uint64 arguments must be non-negative safe integers");
  }
  return new BN(value.toString());
}

function toCamelCase(value: string): string {
  return value.replace(/_([a-z0-9])/g, (_, character: string) => character.toUpperCase());
}

function normalizeEventName(name: string): string {
  return name.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

async function delay(milliseconds: number): Promise<void> {
  if (milliseconds === 0) {
    return Promise.resolve();
  }
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, milliseconds);
  });
}
