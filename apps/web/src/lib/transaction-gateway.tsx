"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { AnchorProvider, Program } from "@coral-xyz/anchor";
import BN from "bn.js";
import { MAX_MULTIPLIER } from "@crash/shared";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import {
  type Connection,
  PublicKey,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  TransactionMessage,
  type Commitment,
  type Transaction,
  type TransactionSignature,
  type VersionedTransaction
} from "@solana/web3.js";
import { onchainConfiguration, requireOnchainEnvironment } from "@/lib/env";
import { crashBankrollIdl, CRASH_BANKROLL_PROGRAM_ID, type CrashBankrollIdl } from "@/lib/crash-bankroll-idl";

const MAX_U64 = (1n << 64n) - 1n;

const SYSTEM_PROGRAM_ID = SystemProgram.programId;
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");


export interface AnchorWallet {
  readonly publicKey: PublicKey;
  signTransaction<T extends Transaction | VersionedTransaction>(transaction: T): Promise<T>;
  signAllTransactions<T extends Transaction | VersionedTransaction>(transactions: T[]): Promise<T[]>;
}

export interface ProtocolAddresses {
  readonly housePool: PublicKey;
  readonly lpMint: PublicKey;
  readonly bankrollVault: PublicKey;
  readonly playerLpTokenAccount: PublicKey;
  readonly withdrawalRequest: PublicKey;
  readonly round?: PublicKey;
  readonly userBet?: PublicKey;
}

export interface MutationReceipt {
  readonly signature: TransactionSignature;
  readonly confirmed: true;
}

export interface WithdrawalStatus {
  readonly exists: boolean;
  readonly amountLamports: bigint;
  readonly unbondAt: number;
  readonly mature: boolean;
}

interface WithdrawalRequestClient {
  fetch(address: PublicKey): Promise<{ amount: bigint; unbondAt: number }>;
}

export interface OnchainGateway {
  readonly programId: PublicKey;
  readonly housePool: PublicKey;
  readonly lpMint: PublicKey;
  readonly bankrollVault: PublicKey;
  readonly player: PublicKey;
  placeBet(roundId: number, amountLamports: bigint, autoCashout: number): Promise<MutationReceipt>;
  depositBankroll(amountLamports: bigint): Promise<MutationReceipt>;
  withdrawBankroll(lpAmount: bigint): Promise<MutationReceipt>;
  claimWithdrawal(): Promise<MutationReceipt>;
  getLpTokenBalance(): Promise<bigint>;
  getWithdrawalRequest(): Promise<WithdrawalStatus>;
  getFeeReserve(): Promise<bigint>;
}

export interface AnchorBuilder {
  simulate(options?: { commitment?: Commitment }): Promise<unknown>;
  rpc(options?: { commitment?: Commitment }): Promise<TransactionSignature>;
}

function assertRoundId(roundId: number): void {
  if (!Number.isSafeInteger(roundId) || roundId < 0) {
    throw new Error("roundId must be a non-negative safe integer");
  }
}

function assertU64(value: bigint, name: string): void {
  if (value <= 0n || value > MAX_U64) {
    throw new Error(`${name} must be greater than zero and fit u64`);
  }
}

function assertMultiplier(value: number): void {
  if (!Number.isSafeInteger(value) || value < 100 || value > MAX_MULTIPLIER) {
    throw new Error("autoCashout must be an integer from 100 through 4294967295");
  }
}

function roundSeed(roundId: number): Uint8Array {
  assertRoundId(roundId);
  const seed = new Uint8Array(8);
  new DataView(seed.buffer).setBigUint64(0, BigInt(roundId), true);
  return seed;
}

function toBigInt(value: { toString(): string } | bigint | number | string): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  return BigInt(value.toString());
}

function associatedTokenAddress(mint: PublicKey, owner: PublicKey): PublicKey {
  const [address] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return address;
}

export function deriveProtocolAddresses(
  programId: PublicKey,
  player: PublicKey,
  roundId?: number
): ProtocolAddresses {
  const [housePool] = PublicKey.findProgramAddressSync([Buffer.from("house-pool")], programId);
  const [lpMint] = PublicKey.findProgramAddressSync([Buffer.from("lp-mint"), housePool.toBuffer()], programId);
  const [bankrollVault] = PublicKey.findProgramAddressSync([Buffer.from("house-vault"), housePool.toBuffer()], programId);
  const [withdrawalRequest] = PublicKey.findProgramAddressSync(
    [Buffer.from("withdrawal"), housePool.toBuffer(), player.toBuffer()],
    programId
  );
  const round = roundId === undefined ? undefined : PublicKey.findProgramAddressSync(
    [Buffer.from("round"), roundSeed(roundId)],
    programId
  )[0];
  const userBet = roundId === undefined ? undefined : PublicKey.findProgramAddressSync(
    [Buffer.from("bet"), roundSeed(roundId), player.toBuffer()],
    programId
  )[0];
  return {
    housePool,
    lpMint,
    bankrollVault,
    playerLpTokenAccount: associatedTokenAddress(lpMint, player),
    withdrawalRequest,
    ...(round === undefined ? {} : { round }),
    ...(userBet === undefined ? {} : { userBet })
  };
}

export async function simulateThenSubmit(build: () => AnchorBuilder): Promise<MutationReceipt> {
  await build().simulate({ commitment: "confirmed" });
  const signature = await build().rpc({ commitment: "confirmed" });
  return { signature, confirmed: true };
}

export class CrashBankrollGateway implements OnchainGateway {
  public readonly programId: PublicKey;
  public readonly player: PublicKey;
  public readonly provider: AnchorProvider;
  public readonly program: Program;

  public constructor(
    connection: Connection,
    wallet: AnchorWallet,
    programId: PublicKey,
    idl: CrashBankrollIdl = crashBankrollIdl
  ) {
    this.programId = programId;
    this.player = wallet.publicKey;
    this.provider = new AnchorProvider(connection, wallet, {
      commitment: "confirmed",
      preflightCommitment: "confirmed"
    });
    const runtimeIdl: CrashBankrollIdl = {
      ...idl,
      address: programId.toBase58()
    };
    this.program = new Program(runtimeIdl, this.provider);
  }

  public get housePool(): PublicKey {
    return deriveProtocolAddresses(this.programId, this.player).housePool;
  }

  public get lpMint(): PublicKey {
    return deriveProtocolAddresses(this.programId, this.player).lpMint;
  }

  public get bankrollVault(): PublicKey {
    return deriveProtocolAddresses(this.programId, this.player).bankrollVault;
  }

  public async placeBet(roundId: number, amountLamports: bigint, autoCashout: number): Promise<MutationReceipt> {
    assertRoundId(roundId);
    assertU64(amountLamports, "amountLamports");
    assertMultiplier(autoCashout);
    return this.simulateAndSubmit(() => {
      const addresses = deriveProtocolAddresses(this.programId, this.player, roundId);
      return this.program.methods
        .placeBet!(new BN(roundId.toString()), new BN(amountLamports.toString()), autoCashout)
        .accountsStrict({
          housePool: addresses.housePool,
          round: addresses.round!,
          player: this.player,
          userBet: addresses.userBet!,
          bankrollVault: addresses.bankrollVault,
          systemProgram: SYSTEM_PROGRAM_ID
        });
    });
  }

  public async depositBankroll(amountLamports: bigint): Promise<MutationReceipt> {
    assertU64(amountLamports, "amountLamports");
    return this.simulateAndSubmit(() => {
      const addresses = deriveProtocolAddresses(this.programId, this.player);
      return this.program.methods
        .depositBankroll!(new BN(amountLamports.toString()))
        .accountsStrict({
          housePool: addresses.housePool,
          lpMint: addresses.lpMint,
          player: this.player,
          playerLpTokenAccount: addresses.playerLpTokenAccount,
          bankrollVault: addresses.bankrollVault,
          systemProgram: SYSTEM_PROGRAM_ID,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          rent: SYSVAR_RENT_PUBKEY
        });
    });
  }

  public async withdrawBankroll(lpAmount: bigint): Promise<MutationReceipt> {
    assertU64(lpAmount, "lpAmount");
    const balance = await this.getLpTokenBalance();
    if (lpAmount > balance) {
      throw new Error("Withdrawal amount exceeds the connected wallet LP balance");
    }
    return this.simulateAndSubmit(() => {
      const addresses = deriveProtocolAddresses(this.programId, this.player);
      return this.program.methods
        .withdrawBankroll!(new BN(lpAmount.toString()))
        .accountsStrict({
          housePool: addresses.housePool,
          lpMint: addresses.lpMint,
          player: this.player,
          playerLpTokenAccount: addresses.playerLpTokenAccount,
          withdrawalRequest: addresses.withdrawalRequest,
          bankrollVault: addresses.bankrollVault,
          systemProgram: SYSTEM_PROGRAM_ID,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          rent: SYSVAR_RENT_PUBKEY
        });
    });
  }

  public async claimWithdrawal(): Promise<MutationReceipt> {
    const status = await this.getWithdrawalRequest();
    if (!status.exists) {
      throw new Error("No active withdrawal request exists");
    }
    if (!status.mature) {
      throw new Error(`Withdrawal is not mature until ${new Date(status.unbondAt * 1000).toISOString()}`);
    }
    return this.simulateAndSubmit(() => {
      const addresses = deriveProtocolAddresses(this.programId, this.player);
      return this.program.methods.claimWithdrawal!().accountsStrict({
        housePool: addresses.housePool,
        player: this.player,
        withdrawalRequest: addresses.withdrawalRequest,
        bankrollVault: addresses.bankrollVault,
        systemProgram: SYSTEM_PROGRAM_ID,
        rent: SYSVAR_RENT_PUBKEY
      });
    });
  }

  public async getLpTokenBalance(): Promise<bigint> {
    const address = deriveProtocolAddresses(this.programId, this.player).playerLpTokenAccount;
    const info = await this.provider.connection.getAccountInfo(address, "confirmed");
    if (info === null) {
      return 0n;
    }
    const balance = await this.provider.connection.getTokenAccountBalance(address, "confirmed");
    return BigInt(balance.value.amount);
  }

  public async getWithdrawalRequest(): Promise<WithdrawalStatus> {
    const address = deriveProtocolAddresses(this.programId, this.player).withdrawalRequest;
    const info = await this.provider.connection.getAccountInfo(address, "confirmed");
    if (info === null) {
      return { exists: false, amountLamports: 0n, unbondAt: 0, mature: false };
    }
    const account = await this.withdrawalRequestAccount().fetch(address);
    const unbondAt = Number(toBigInt(account.unbondAt));
    return {
      exists: true,
      amountLamports: toBigInt(account.amount),
      unbondAt,
      mature: Math.floor(Date.now() / 1_000) >= unbondAt
    };
  }

  private withdrawalRequestAccount(): WithdrawalRequestClient {
    const namespace = this.program.account as unknown as Record<string, WithdrawalRequestClient | undefined>;
    const client = namespace.withdrawalRequest;
    if (client === undefined) {
      throw new Error("withdrawalRequest account is missing from the program IDL");
    }
    return client;
  }

  public async getFeeReserve(): Promise<bigint> {
    const blockhash = (await this.provider.connection.getLatestBlockhash("confirmed")).blockhash;
    const message = new TransactionMessage({
      payerKey: this.player,
      instructions: [],
      recentBlockhash: blockhash
    }).compileToLegacyMessage();
    const fee = await this.provider.connection.getFeeForMessage(message, "confirmed");
    if (fee.value === null) {
      throw new Error("Unable to determine the Solana transaction fee reserve");
    }
    const [tokenAccountRent, withdrawalRent, betRent] = await Promise.all([
      this.provider.connection.getMinimumBalanceForRentExemption(165, "confirmed"),
      this.provider.connection.getMinimumBalanceForRentExemption(65, "confirmed"),
      this.provider.connection.getMinimumBalanceForRentExemption(86, "confirmed")
    ]);
    const largestInitializationRent = Math.max(tokenAccountRent, withdrawalRent, betRent);
    return BigInt(fee.value + largestInitializationRent + 50_000);
  }

  private async simulateAndSubmit(build: () => AnchorBuilder): Promise<MutationReceipt> {
    return simulateThenSubmit(build);
  }
}

export interface OnchainGatewayContextValue {
  readonly gateway: OnchainGateway | null;
  readonly configured: boolean;
  readonly configurationError: string | null;
  readonly feeReserveLamports: bigint | null;
  readonly feeReserveLoading: boolean;
  readonly feeReserveError: string | null;
  readonly lpTokenBalance: bigint | null;
  readonly lpBalanceLoading: boolean;
  readonly lpBalanceError: string | null;
  readonly refresh: () => void;
}

const OnchainGatewayContext = createContext<OnchainGatewayContextValue | null>(null);

export function useOnchainGateway(): OnchainGatewayContextValue {
  const value = useContext(OnchainGatewayContext);
  if (value === null) {
    throw new Error("useOnchainGateway must be used within OnchainGatewayProvider");
  }
  return value;
}

interface GatewayResult {
  readonly gateway: CrashBankrollGateway | null;
  readonly error: string | null;
}

export function OnchainGatewayProvider({ children }: { readonly children: ReactNode }) {
  const { connection } = useConnection();
  const { publicKey, signTransaction, signAllTransactions } = useWallet();
  const [refreshToken, setRefreshToken] = useState(0);
  const [feeReserveLamports, setFeeReserveLamports] = useState<bigint | null>(null);
  const [feeReserveLoading, setFeeReserveLoading] = useState(false);
  const [feeReserveError, setFeeReserveError] = useState<string | null>(null);
  const [lpTokenBalance, setLpTokenBalance] = useState<bigint | null>(null);
  const [lpBalanceLoading, setLpBalanceLoading] = useState(false);
  const [lpBalanceError, setLpBalanceError] = useState<string | null>(null);

  const gatewayResult = useMemo<GatewayResult>(() => {
    let config: ReturnType<typeof requireOnchainEnvironment>;
    try {
      config = requireOnchainEnvironment();
    } catch (reason: unknown) {
      return {
        gateway: null,
        error: reason instanceof Error ? reason.message : onchainConfiguration.message
      };
    }
    if (publicKey === null || signTransaction === undefined || signAllTransactions === undefined) {
      return { gateway: null, error: "Connect a message- and transaction-signing wallet to enable on-chain actions." };
    }
    try {
      const programId = new PublicKey(config.programId);
      const wallet: AnchorWallet = {
        publicKey,
        signTransaction: <T extends Transaction | VersionedTransaction>(transaction: T) => signTransaction(transaction),
        signAllTransactions: <T extends Transaction | VersionedTransaction>(transactions: T[]) => signAllTransactions(transactions)
      };
      return {
        gateway: new CrashBankrollGateway(connection, wallet, programId),
        error: null
      };
    } catch (reason: unknown) {
      return {
        gateway: null,
        error: reason instanceof Error ? reason.message : onchainConfiguration.message
      };
    }
  }, [connection, publicKey, signAllTransactions, signTransaction]);

  const refresh = useCallback((): void => {
    setRefreshToken((value) => value + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const gateway = gatewayResult.gateway;
    if (gateway === null) {
      setFeeReserveLamports(null);
      setFeeReserveError(gatewayResult.error);
      setFeeReserveLoading(false);
      return () => {
        cancelled = true;
      };
    }
    setFeeReserveLoading(true);
    setFeeReserveError(null);
    void gateway.getFeeReserve().then((value) => {
      if (!cancelled) {
        setFeeReserveLamports(value);
        setFeeReserveLoading(false);
      }
    }).catch((reason: unknown) => {
      if (!cancelled) {
        setFeeReserveLamports(null);
        setFeeReserveError(reason instanceof Error ? reason.message : "Unable to determine transaction fees");
        setFeeReserveLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [gatewayResult, refreshToken]);

  useEffect(() => {
    let cancelled = false;
    const gateway = gatewayResult.gateway;
    if (gateway === null) {
      setLpTokenBalance(null);
      setLpBalanceError(gatewayResult.error);
      setLpBalanceLoading(false);
      return () => {
        cancelled = true;
      };
    }
    setLpBalanceLoading(true);
    setLpBalanceError(null);
    void gateway.getLpTokenBalance().then((value) => {
      if (!cancelled) {
        setLpTokenBalance(value);
        setLpBalanceLoading(false);
      }
    }).catch((reason: unknown) => {
      if (!cancelled) {
        setLpTokenBalance(null);
        setLpBalanceError(reason instanceof Error ? reason.message : "Unable to read the LP token balance");
        setLpBalanceLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [gatewayResult, refreshToken]);

  const value = useMemo<OnchainGatewayContextValue>(() => ({
    gateway: gatewayResult.gateway,
    configured: gatewayResult.gateway !== null,
    configurationError: gatewayResult.error,
    feeReserveLamports,
    feeReserveLoading,
    feeReserveError,
    lpTokenBalance,
    lpBalanceLoading,
    lpBalanceError,
    refresh
  }), [feeReserveError, feeReserveLamports, feeReserveLoading, gatewayResult, lpBalanceError, lpBalanceLoading, lpTokenBalance, refresh]);

  return <OnchainGatewayContext.Provider value={value}>{children}</OnchainGatewayContext.Provider>;
}

export { CRASH_BANKROLL_PROGRAM_ID };
