#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import web3 from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";

const { Connection, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, SystemProgram } = web3;
const { AnchorProvider, BN, Program, Wallet } = anchor;

const DEFAULT_VOID_GRACE_SECONDS = 3_600;

const USAGE = `Usage:
  node scripts/void-stranded-round.mjs --program <id> --round <id> --seed-hex <64 hex chars> [options]

Recovers a pool stranded by a round that was committed but can never be settled, for example
when the engine that committed it lost its server seed. The round is voided rather than settled,
so no payouts are made; the committed seed is revealed so the seed chain stays verifiable.

Options:
  --rpc <url>        cluster RPC endpoint (default: $SOLANA_RPC_URL)
  --program <id>     deployed program id (default: $SOLANA_PROGRAM_ID)
  --pool <address>   house pool address (default: derived)
  --round <id>       round id to void (required)
  --seed-hex <hex>   the server seed committed for that round (required)
  --keypair <path>   authority keypair (default: $RELAYER_KEYPAIR_PATH)
  --initialize-timing  create the round timing first when a never-started round has none
  --dry-run          validate and print the outcome without signing
`;

const parseArgs = (argv) => {
  const args = { dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
      if (token === "--dry-run") {
      args.dryRun = true;
      continue;
    }
    if (token === "--initialize-timing") {
      args.initializeTiming = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const key = token.slice(2).replace(/-([a-z])/g, (_, character) => character.toUpperCase());
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Missing value for ${token}`);
    }
    args[key] = value;
    index += 1;
  }
  return args;
};

const instructionsOf = (program) =>
  /** @type {{
   *   voidRound: (roundId: BN, revealedSeed: number[]) => {
   *     accountsStrict: (accounts: Record<string, PublicKey>) => { rpc: () => Promise<string> };
   *   };
   *   initializeRoundTiming: (roundId: BN) => {
   *     accountsStrict: (accounts: Record<string, PublicKey>) => { rpc: () => Promise<string> };
   *   };
   * }} */ (program.methods);

const idlGraceMs = (idl) => {
  const constant = (idl.constants ?? []).find(
    (entry) => entry.name === "VOID_ROUND_GRACE_MS"
  );
  if (constant === undefined) {
    return DEFAULT_VOID_GRACE_SECONDS * 1_000;
  }
  return Number(constant.value);
};

const enumName = (value) => {
  if (typeof value === "string") {
    return value.toLowerCase();
  }
  if (value !== null && typeof value === "object") {
    const key = Object.keys(value)[0];
    return key === undefined ? "unknown" : key.toLowerCase();
  }
  return "unknown";
};

const fail = (reason, detail) => {
  console.error(`Refusing to void: ${reason}`);
  if (detail !== undefined) {
    console.error(`  ${detail}`);
  }
  process.exit(1);
};

const describeRejectedTransaction = (error) => {
  const logs = error && typeof error === "object" && Array.isArray(error.logs) ? error.logs : [];
  if (logs.some((line) => String(line).includes("VoidGracePeriodActive"))) {
    return "the void grace period has not elapsed yet";
  }
  if (logs.some((line) => String(line).includes("VoidHasWagers"))) {
    return "the round holds wagers and cannot be voided";
  }
  const named = logs.find((line) => String(line).includes("Error Message:"));
  return `the chain rejected the void: ${String(named ?? (error instanceof Error ? error.message : error))}`;
};

const confirmByStatus = async (connection, signature) => {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
    const status = value[0];
    if (status !== null && status !== undefined) {
      if (status.err === null) {
        return status;
      }
      const logs = await connection.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
      const programLogs = logs?.meta?.logMessages ?? [];
      // the custom error code the chain returns does not always match the code in
      // the idl, so the program's own log line is the reliable signal
      if (programLogs.some((line) => line.includes("VoidGracePeriodActive"))) {
        throw new Error("the void grace period has not elapsed yet");
      }
      if (programLogs.some((line) => line.includes("VoidHasWagers"))) {
        throw new Error("the round holds wagers and cannot be voided");
      }
      const named = programLogs.find((line) => line.includes("Error Message:"));
      throw new Error(
        `void transaction failed: ${named ?? JSON.stringify(status.err)}`
      );
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out confirming ${signature}; check the signature before retrying, the transaction may still land`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
};

const chainNowSeconds = async (connection) => {
  const slot = await connection.getSlot("confirmed");
  const blockTime = await connection.getBlockTime(slot);
  if (blockTime === null || blockTime === undefined) {
    throw new Error("could not read chain time for the void grace check");
  }
  return blockTime;
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const rpcUrl = args.rpc ?? process.env.SOLANA_RPC_URL;
  const programIdText = args.program ?? process.env.SOLANA_PROGRAM_ID;
  const keypairPath = args.keypair ?? process.env.RELAYER_KEYPAIR_PATH;
  if (rpcUrl === undefined) {
    fail("--rpc or SOLANA_RPC_URL is required");
  }
  if (programIdText === undefined) {
    fail("--program or SOLANA_PROGRAM_ID is required");
  }
  if (keypairPath === undefined) {
    fail("--keypair or RELAYER_KEYPAIR_PATH is required");
  }
  if (args.round === undefined) {
    fail("--round is required");
  }
  if (args.seedHex === undefined) {
    fail("--seed-hex is required");
  }

  const roundId = Number(args.round);
  if (!Number.isSafeInteger(roundId) || roundId < 0) {
    fail("--round must be a non-negative integer");
  }
  const seedHex = args.seedHex.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(seedHex)) {
    fail("--seed-hex must be 64 hex characters");
  }
  const revealedSeed = Uint8Array.from(seedHex.match(/../g).map((byte) => parseInt(byte, 16)));

  const programId = new PublicKey(programIdText);
  const authority = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(resolve(keypairPath), "utf8")))
  );
  const idl = JSON.parse(
    readFileSync(resolve("programs/crash-bankroll/idl/crash_bankroll.json"), "utf8")
  );
  const connection = new Connection(rpcUrl, "confirmed");
  const provider = new AnchorProvider(connection, new Wallet(authority), { commitment: "confirmed" });
  const program = new Program({ ...idl, address: programId.toBase58() }, provider);
  const graceMs = idlGraceMs(idl);
  const graceSeconds = Math.ceil(graceMs / 1_000);

  const pda = (seed, ...rest) =>
    PublicKey.findProgramAddressSync([Buffer.from(seed), ...rest], programId)[0];
  const housePool = args.pool === undefined ? pda("house-pool") : new PublicKey(args.pool);
  const roundSeed = (() => {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(BigInt(roundId));
    return buffer;
  })();
  const round = pda("round", roundSeed);
  const roundTiming = pda("round-timing", roundSeed);

  const pool = await program.account.housePool.fetch(housePool, "confirmed");
  if (!pool.hasActiveRound) {
    fail("the pool has no in-flight round", "nothing to recover");
  }
  if (String(pool.activeRoundId) !== String(roundId)) {
    fail(
      `the in-flight round is ${pool.activeRoundId}, not ${roundId}`,
      "pass --round with the active round id"
    );
  }

  const roundState = await program.account.gameRound.fetch(round, "confirmed");
  const status = enumName(roundState.status);
  if (!["waiting", "active", "crashed"].includes(status)) {
    fail(`round ${roundId} is already ${status}`);
  }

  const commitment = Buffer.from(roundState.serverHashCommit);
  const digest = createHash("sha256").update(Buffer.from(revealedSeed)).digest();
  if (!digest.equals(commitment)) {
    fail(
      "the supplied seed does not match the committed hash",
      "voiding requires the committed server seed so the seed chain stays verifiable"
    );
  }

  const timing = await program.account.roundTiming
    .fetch(roundTiming, "confirmed")
    .catch(() => undefined);
  const hasTiming = timing !== undefined && Number(timing.startTimestamp) > 0;
  // The program skips the grace period for a round that was never started and for one
  // that has already crashed, as long as neither holds wagers. A crashed round is closed
  // to further bets, so it exposes no player funds, and a round this tool can never
  // settle is exactly the case where an hour of stalled rounds is worst. This has to
  // match the program, or the tool refuses a void the program would accept.
  const voidableWithoutGrace =
    (status === "waiting" || status === "crashed") &&
    BigInt(roundState.totalWagered) === 0n &&
    BigInt(roundState.totalCashedStaked ?? 0) === 0n;
  if (!hasTiming && !voidableWithoutGrace) {
    // A transient read failure used to look like a round with no timing, which
    // skipped the grace check and sent a void the program was bound to reject.
    fail(
      "could not read the round timing account, so the grace period cannot be verified",
      "refusing to void a started round without checking the grace, retry the read"
    );
  }
  let voidableAt;
  if (voidableWithoutGrace) {
    // Checked before the grace, not after. A crashed round that holds no wagers is closed
    // to further bets, so the program voids it at once, and taking the grace branch first
    // because the round happens to carry a start timestamp would leave the tool refusing
    // for an hour what the chain accepts immediately.
    voidableAt = Math.floor(Date.now() / 1_000);
  } else if (hasTiming) {
    // The program measures the grace against the chain clock, so the check has to
    // as well. Using the operator's own clock refuses a legitimate void when the
    // machine is behind, and sends a doomed transaction when it is ahead.
    const chainSeconds = await chainNowSeconds(connection);
    const startSeconds = Number(timing.startTimestamp);
    const elapsedSeconds = chainSeconds - startSeconds;
    voidableAt = startSeconds + graceSeconds;
    if (elapsedSeconds < graceSeconds) {
      const remainingSeconds = graceSeconds - elapsedSeconds;
      const human = remainingSeconds >= 60
        ? `${Math.ceil(remainingSeconds / 60)} minutes`
        : `${remainingSeconds} seconds`;
      fail(
        `the void grace period has ${human} left`,
        `voidable at ${new Date(voidableAt * 1_000).toISOString()}`
      );
    }
  } else if (args.initializeTiming === true) {
    await instructionsOf(program).initializeRoundTiming(new BN(roundId))
      .accountsStrict({
        authority: authority.publicKey,
        housePool,
        round,
        roundTiming,
        systemProgram: SystemProgram.programId,
        clock: SYSVAR_CLOCK_PUBKEY
      })
      .rpc();
    console.log(`created round timing for round ${roundId}; the grace period starts now`);
    console.log("re-run this command once the grace period has elapsed");
    return;
  } else {
    fail(
      `round ${roundId} has no round timing and holds wagers`,
      "restore the engine that committed it, or settle the round before voiding"
    );
  }
  if (voidableWithoutGrace) {
    const why = status === "crashed" ? "has crashed" : "never started";
    console.log(`round ${roundId} ${why} and holds no wagers, so no grace period applies`);
  }

  const wagered = BigInt(roundState.totalWagered);
  const cashed = BigInt(roundState.totalCashedStaked);
  const uncashed = wagered - cashed;
  const staked = BigInt(pool.totalSolStaked);
  console.log("void preview");
  console.log(`  round              ${roundId} (${status})`);
  console.log(`  committed seed     verified against the on-chain hash`);
  console.log(
    hasTiming
      ? `  elapsed            ${Math.floor(Date.now() / 1_000) - Number(timing.startTimestamp)}s (grace ${graceSeconds}s)`
      : "  elapsed            not started, so the grace period does not apply"
  );
  console.log(`  total wagered      ${wagered} lamports`);
  console.log(`  total paid out     ${cashed} lamports`);
  console.log(`  uncashed stakes    ${uncashed} lamports stay in the vault`);
  console.log(`  staked before      ${staked}`);
  console.log(`  staked after       ${staked + uncashed}`);
  console.log(`  profit reserve     ${pool.activeProfitReserve} -> 0`);
  console.log(`  wager reserve      ${pool.activeWagerReserve} -> 0`);
  console.log(`  payouts made       none; due auto cashouts are forfeited`);

  if (args.dryRun) {
    console.log("\ndry run: nothing was signed or submitted");
    return;
  }

  const transaction = await instructionsOf(program)
    .voidRound(new BN(roundId), [...revealedSeed])
    .accountsStrict({
      authority: authority.publicKey,
      housePool,
      round,
      roundTiming,
      clock: SYSVAR_CLOCK_PUBKEY
    })
    .transaction();
  // Anchor's rpc() helper confirms through signatureSubscribe, which many hosted
  // endpoints do not serve. Without this the transaction can land on chain while
  // the tool reports a failure, so confirmation is polled by signature status.
  transaction.feePayer = authority.publicKey;
  transaction.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  transaction.sign(authority);
  let signature;
  try {
    signature = await connection.sendRawTransaction(transaction.serialize(), {
      preflightCommitment: "confirmed"
    });
  } catch (error) {
    throw new Error(describeRejectedTransaction(error));
  }
  await confirmByStatus(connection, signature);
  console.log(`\nvoided in transaction ${signature}`);
};

main().catch((error) => {
  if (error instanceof Error && error.message.startsWith("Refusing to void:")) {
    process.exit(1);
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

export { USAGE };
