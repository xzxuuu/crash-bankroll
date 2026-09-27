import { describe, expect, it } from "vitest";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { CrashBankrollGateway, CRASH_BANKROLL_PROGRAM_ID, deriveProtocolAddresses, simulateThenSubmit } from "@/lib/transaction-gateway";
import { crashBankrollIdl } from "@/lib/crash-bankroll-idl";

const writableFlag = (
  instruction: { accounts: ({ name: string; writable?: boolean } | { accounts: unknown })[] } | undefined,
  accountName: string
): boolean | undefined => {
  const account = instruction?.accounts.find(
    (candidate) => "name" in candidate && candidate.name === accountName
  );
  return account !== undefined && "writable" in account ? account.writable : undefined;
};

const normalizeIdlName = (value: string): string => value.replace(/[^a-z0-9]/gi, "").toLowerCase();

const toCamelCase = (value: string): string => value.replace(/_([a-z0-9])/g, (_, character: string) => character.toUpperCase());

const programId = new PublicKey(CRASH_BANKROLL_PROGRAM_ID);
const player = new PublicKey("11111111111111111111111111111111");

describe("on-chain gateway", () => {
  it("derives the protocol PDAs from the program and player", () => {
    const addresses = deriveProtocolAddresses(programId, player, 7);
    const [housePool] = PublicKey.findProgramAddressSync([Buffer.from("house-pool")], programId);
    const [lpMint] = PublicKey.findProgramAddressSync([Buffer.from("lp-mint"), housePool.toBuffer()], programId);
    const [bankrollVault] = PublicKey.findProgramAddressSync([Buffer.from("house-vault"), housePool.toBuffer()], programId);
    const [withdrawalRequest] = PublicKey.findProgramAddressSync([Buffer.from("withdrawal"), housePool.toBuffer(), player.toBuffer()], programId);
    expect(addresses.housePool).toEqual(housePool);
    expect(addresses.lpMint).toEqual(lpMint);
    expect(addresses.bankrollVault).toEqual(bankrollVault);
    expect(addresses.withdrawalRequest).toEqual(withdrawalRequest);
    expect(addresses.round).toBeDefined();
    expect(addresses.userBet).toBeDefined();
  });

  it("constructs an Anchor program from the typed program IDL", () => {
    const keypair = Keypair.generate();
    const gateway = new CrashBankrollGateway(
      new Connection("http://127.0.0.1:8899"),
      {
        publicKey: keypair.publicKey,
        signTransaction: async (transaction) => transaction,
        signAllTransactions: async (transactions) => transactions
      },
      programId
    );
    expect(gateway.program.programId).toEqual(programId);
    expect(crashBankrollIdl.accounts?.some((account) => normalizeIdlName(account.name) === "withdrawalrequest")).toBe(true);
    expect(gateway.program.methods.placeBet).toBeDefined();
    expect(gateway.program.methods.depositBankroll).toBeDefined();
    expect(gateway.program.methods.withdrawBankroll).toBeDefined();
    expect(gateway.program.methods.claimWithdrawal).toBeDefined();
    expect(gateway.housePool).toBeDefined();
  });

  it("requires upgrade-authority accounts for pool initialization", () => {
    const initialize = crashBankrollIdl.instructions.find((instruction) => instruction.name === "initialize_house_pool");
    expect(initialize?.accounts.map((account) => account.name)).toEqual([
      "authority",
      "program",
      "program_data",
      "house_pool",
      "bankroll_vault",
      "lp_mint",
      "system_program",
      "token_program",
      "rent"
    ]);
  });

  it("keeps the timing clock in the cashout account layout", () => {
    const settle = crashBankrollIdl.instructions.find((instruction) => instruction.name === "settle_cashout");
    expect(settle?.accounts.map((account) => account.name)).toEqual([
      "house_pool",
      "round",
      "round_timing",
      "player",
      "user_bet",
      "bankroll_vault",
      "system_program",
      "rent",
      "clock",
      "instruction_sysvar"
    ]);
  });

  it("keeps lifecycle account mutability aligned with the program", () => {
    const startRound = crashBankrollIdl.instructions.find((instruction) => instruction.name === "start_round");
    const finalizeRound = crashBankrollIdl.instructions.find((instruction) => instruction.name === "finalize_round");
    expect(writableFlag(startRound, "house_pool")).toBe(true);
    expect(startRound?.accounts.map((account) => account.name)).toEqual([
      "authority",
      "house_pool",
      "round",
      "round_timing",
      "system_program",
      "clock"
    ]);
    expect(writableFlag(finalizeRound, "house_pool")).toBe(true);
  });

  it("keeps the committed IDL in snake_case so the anchor client camelCases it", () => {
    const names = [
      "place_bet",
      "deposit_bankroll",
      "withdraw_bankroll",
      "claim_withdrawal",
      "start_round",
      "settle_cashout"
    ];
    for (const name of names) {
      const instruction = crashBankrollIdl.instructions.find((candidate) => candidate.name === name);
      expect(instruction).toBeDefined();
      for (const account of instruction?.accounts ?? []) {
        expect(account.name).toMatch(/^[a-z0-9_]+$/);
        expect(toCamelCase(account.name)).toMatch(/^[a-zA-Z0-9]+$/);
      }
    }
  });

  it("exposes camelCase method and account namespaces at runtime", () => {
    const keypair = Keypair.generate();
    const gateway = new CrashBankrollGateway(
      new Connection("http://127.0.0.1:8899"),
      {
        publicKey: keypair.publicKey,
        signTransaction: async (transaction) => transaction,
        signAllTransactions: async (transactions) => transactions
      },
      programId
    );
    const methodKeys = Object.keys(gateway.program.methods);
    expect(methodKeys).toContain("placeBet");
    expect(methodKeys).not.toContain("place_bet");
    const accountKeys = Object.keys(gateway.program.account as unknown as Record<string, unknown>);
    expect(accountKeys).toContain("housePool");
    expect(accountKeys).toContain("withdrawalRequest");
    expect(crashBankrollIdl.accounts?.map((account) => account.name)).toContain("WithdrawalRequest");
  });

  it("uses the configured program ID for the Anchor program", () => {
    const keypair = Keypair.generate();
    const alternateProgramId = Keypair.generate().publicKey;
    const gateway = new CrashBankrollGateway(
      new Connection("http://127.0.0.1:8899"),
      {
        publicKey: keypair.publicKey,
        signTransaction: async (transaction) => transaction,
        signAllTransactions: async (transactions) => transactions
      },
      alternateProgramId
    );
    expect(gateway.program.programId).toEqual(alternateProgramId);
  });

  it("simulates before submitting and returns only the confirmed signature", async () => {
    const events: string[] = [];
    const builder = {
      simulate: async (): Promise<void> => {
        events.push("simulate");
      },
      rpc: async (): Promise<string> => {
        events.push("rpc");
        return "confirmed-signature";
      }
    };
    const receipt = await simulateThenSubmit(() => builder);
    expect(events).toEqual(["simulate", "rpc"]);
    expect(receipt).toEqual({ signature: "confirmed-signature", confirmed: true });
  });
});
