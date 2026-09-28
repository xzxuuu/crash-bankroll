// Adjusts the pool's maximum payout ratio.
//
// The house edge is fixed for the life of the pool because players deposit against
// it, but the payout ratio is a risk limit that has to track the size of the
// bankroll. A pool created with a tight ratio can never accept an ordinary bet, and
// this is the only way to widen it. It cannot move while a round is live.
//
//   node scripts/set-payout-ratio.mjs --bps 1000 --dry-run
//   node scripts/set-payout-ratio.mjs --bps 1000
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import web3 from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";

const { Connection, Keypair, PublicKey } = web3;
const { AnchorProvider, BN, Program, Wallet } = anchor;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIN_BPS = 1;
const MAX_BPS = 5_000;

const parseArgs = (argv) => {
  const args = { bps: undefined, dryRun: false, pool: undefined, program: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--bps") {
      args.bps = Number(argv[index + 1]);
      index += 1;
    } else if (token === "--pool") {
      args.pool = argv[index + 1];
      index += 1;
    } else if (token === "--program") {
      args.program = argv[index + 1];
      index += 1;
    } else if (token === "--dry-run") {
      args.dryRun = true;
    } else {
      console.error(`unknown argument: ${token}`);
      process.exit(2);
    }
  }
  return args;
};

const requireOption = (value, flag, envName) => {
  const resolved = value ?? process.env[envName];
  if (resolved === undefined || resolved === "") {
    console.error(`Refusing to continue: ${flag} or ${envName} is required`);
    process.exit(2);
  }
  return resolved;
};

const fail = (message, detail) => {
  console.error(`Refusing to continue: ${message}`);
  if (detail !== undefined) {
    console.error(`  ${detail}`);
  }
  process.exit(1);
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.bps === undefined || !Number.isInteger(args.bps)) {
    fail("--bps is required and must be an integer", `allowed range is ${MIN_BPS} to ${MAX_BPS}`);
  }
  if (args.bps < MIN_BPS || args.bps > MAX_BPS) {
    fail(`--bps must be between ${MIN_BPS} and ${MAX_BPS}`, `received ${args.bps}`);
  }

  const rpcUrl = requireOption(undefined, "--rpc", "SOLANA_RPC_URL");
  const programId = new PublicKey(requireOption(args.program, "--program", "SOLANA_PROGRAM_ID"));
  const keypairPath = requireOption(undefined, "--keypair", "RELAYER_KEYPAIR_PATH");

  const idl = JSON.parse(
    fs.readFileSync(path.join(REPO, "programs/crash-bankroll/idl/crash_bankroll.json"), "utf8")
  );
  const connection = new Connection(rpcUrl, "confirmed");
  const authority = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(keypairPath, "utf8")))
  );
  const provider = new AnchorProvider(connection, new Wallet(authority), { commitment: "confirmed" });
  const program = new Program({ ...idl, address: programId.toBase58() }, provider);

  const housePool =
    args.pool === undefined
      ? PublicKey.findProgramAddressSync([Buffer.from("house-pool")], programId)[0]
      : new PublicKey(args.pool);

  const pool = await program.account.housePool.fetch(housePool, "confirmed");
  const staked = BigInt(pool.totalSolStaked.toString());
  const currentBps = Number(pool.maxPayoutRatioBps);
  const ceiling = (bps) => ((staked * BigInt(bps)) / 10_000n).toString();

  console.log(`pool               ${housePool.toBase58()}`);
  console.log(`authority          ${authority.publicKey.toBase58()}`);
  console.log(`staked             ${staked} lamports`);
  console.log(`payout ratio       ${currentBps} bps -> ${args.bps} bps`);
  console.log(`max single payout  ${ceiling(currentBps)} -> ${ceiling(args.bps)} lamports`);

  if (!pool.authority.equals(authority.publicKey)) {
    fail("the signing key is not the pool authority");
  }
  if (pool.hasActiveRound) {
    fail(
      `a round is live (${pool.activeRoundId.toString()}), the ratio cannot change mid round`,
      "wait for it to resolve, or void it if it is stranded"
    );
  }
  if (currentBps === args.bps) {
    console.log("\nthe ratio is already set, nothing to do");
    return;
  }

  if (args.dryRun) {
    console.log("\ndry run: nothing was signed or submitted");
    return;
  }

  const transaction = await program.methods
    .setMaxPayoutRatio(new BN(args.bps))
    .accountsStrict({ authority: authority.publicKey, housePool })
    .transaction();
  transaction.feePayer = authority.publicKey;
  transaction.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  transaction.sign(authority);
  const signature = await connection.sendRawTransaction(transaction.serialize(), {
    preflightCommitment: "confirmed"
  });
  await confirmSignature(connection, signature);
  console.log(`\npayout ratio updated in transaction ${signature}`);
};

const confirmSignature = async (connection, signature, timeoutMs = 90_000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { value } = await connection.getSignatureStatuses([signature], {
      searchTransactionHistory: true
    });
    const status = value[0];
    if (status !== null && status !== undefined) {
      if (status.err === null) {
        return;
      }
      throw new Error(`the chain rejected the change: ${JSON.stringify(status.err)}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out confirming ${signature}; check the signature before retrying`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000));
  }
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
