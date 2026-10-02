import web3 from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";

const { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, Transaction } = web3;
const { AnchorProvider, BN, Program, Wallet } = anchor;
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const locateIdl = () => {
  const relative = "programs/crash-bankroll/idl/crash_bankroll.json";
  const override = process.env.E2E_IDL_PATH;
  if (override !== undefined && override !== "") {
    return override;
  }
  let directory = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = resolve(directory, relative);
    if (existsSync(candidate)) {
      return candidate;
    }
    directory = resolve(directory, "..");
  }
  throw new Error(`could not locate ${relative} above ${dirname(fileURLToPath(import.meta.url))}`);
};

const idl = JSON.parse(
  readFileSync(locateIdl(), "utf8")
);
const connection = new Connection(process.env.E2E_RPC_URL ?? "http://127.0.0.1:9910", "confirmed");
const authority = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.E2E_AUTHORITY_KEYPAIR, "utf8")))
);
const provider = new AnchorProvider(connection, new Wallet(authority), { commitment: "confirmed" });
const program = new Program({ ...idl, address: process.env.E2E_PROGRAM_ID }, provider);
const programId = program.programId;

const pda = (seed, ...rest) => PublicKey.findProgramAddressSync([Buffer.from(seed), ...rest], programId)[0];
const housePool = pda("house-pool");
const bankrollVault = pda("house-vault", housePool.toBuffer());
const lpMint = pda("lp-mint", housePool.toBuffer());
const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], UPGRADEABLE_LOADER)[0];

const tickSignerPath = process.env.E2E_TICK_KEYPAIR;
if (tickSignerPath === undefined || tickSignerPath === "") {
  // Previously this generated a throwaway keypair instead, and the program wrote that into
  // the pool as its tick authority permanently. Nothing can cash out against such a pool
  // afterwards, and because the pool then looks initialised for that ephemeral signer, no
  // correct keypair ever matches it either: the mismatch reads as a configuration fault in
  // the gateway rather than as a signer that was thrown away on the floor. The tick signer
  // signs every cashout, so it has to be a key that still exists tomorrow.
  console.error("E2E_TICK_KEYPAIR is required: the tick signer signs every cashout and the");
  console.error("pool stores it permanently, so a generated key cannot be recovered from.");
  process.exit(1);
}
const tickSigner = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(tickSignerPath ?? "", "utf8")))
);
console.log(`TICK=${tickSigner.publicKey.toBase58()}`);
// the pool may already exist from an earlier run whose confirmation timed out
const existingPool = await connection.getAccountInfo(housePool, "confirmed");
const existingAuthorityTick = existingPool === null
  ? undefined
  : await program.account.housePool.fetch(housePool, "confirmed").then(
    (pool) => ({ authority: pool.authority.toBase58(), tick: pool.tickAuthority.toBase58() }),
    () => undefined
  );
const alreadyInitialised =
  existingAuthorityTick !== undefined &&
  existingAuthorityTick.authority === authority.publicKey.toBase58() &&
  existingAuthorityTick.tick === tickSigner.publicKey.toBase58();
if (existingAuthorityTick !== undefined && !alreadyInitialised) {
  // The pool exists under a different signer, and the one written into it is the only key that
  // can ever cash out against it. Say so here, because the symptom otherwise arrives much later
  // as a gateway refusing to start with the tick authority not matching.
  console.error(
    `this pool already exists under tick ${existingAuthorityTick.tick}, not ` +
      `${tickSigner.publicKey.toBase58()}; the stored one is the only key that can cash out`
  );
  process.exit(1);
}
// Checked before anything is sent rather than after, and on the rerun path as well as the
// first one. The seed below defaults to 100 SOL, and a wallet that can afford a deploy but not a
// rich test seed used to find that out as "custom program error: 0x1" from the system program,
// which reads like the protocol rejected the transaction. It did not: the transfer was simply
// more than the wallet held. This sat below the already initialised branch until a rerun
// against an existing pool proved it, which is the same one path tested as the whole story.
const depositLamports = Number(process.env.E2E_POOL_DEPOSIT_LAMPORTS ?? 50_000_000_000);
// Funding an intermediate player only happens when depositing as one. Depositing as the
// authority skips that account entirely, and charging for it refused a deployment that was
// entirely affordable: 4.58 SOL held, 4 SOL wanted, and 104 demanded.
const fundsAnIntermediatePlayer = !alreadyInitialised && process.env.E2E_DEPOSIT_AS_AUTHORITY !== "1";
const requiredLamports =
  (fundsAnIntermediatePlayer
    ? Number(process.env.E2E_POOL_FUNDING_LAMPORTS ?? 100_000_000_000)
    : 0) +
  depositLamports +
  10_000_000;
const affordable = await connection.getBalance(authority.publicKey, "confirmed");
if (affordable < requiredLamports) {
  console.error(
    `the authority holds ${affordable / 1e9} SOL but this needs ${requiredLamports / 1e9} SOL;` +
      " lower E2E_POOL_FUNDING_LAMPORTS or E2E_POOL_DEPOSIT_LAMPORTS"
  );
  process.exit(1);
}
if (alreadyInitialised) {
  console.log("POOL_ALREADY_INITIALISED=1");
  // How far the pool has been used, so a caller can tell a pool it just created from one that
  // survived a previous run. This branch succeeded before for a stale pool too, since the tick
  // signer is stable, so a runner that trusted it went on to test against rounds that were
  // already in flight and failed on RoundAlreadyActive and ActiveRoundInProgress. Reporting the
  // round count lets the runner refuse that instead of diagnosing it later.
  const live = await program.account.housePool
    .fetch(housePool, "confirmed")
    .then((pool) => Number(pool.nextRoundId))
    .catch(() => -1);
  console.log(`POOL_NEXT_ROUND_ID=${live}`);
  console.log(`CHAIN_E2E_HOUSE_POOL=${housePool.toBase58()}`);
  console.log(`CHAIN_E2E_LP_MINT=${lpMint.toBase58()}`);
  const depositOnly = program.methods
    .depositBankroll(new BN(Number(process.env.E2E_POOL_DEPOSIT_LAMPORTS ?? 50_000_000_000)))
    .accountsStrict({
      housePool,
      lpMint,
      player: authority.publicKey,
      playerLpTokenAccount: PublicKey.findProgramAddressSync(
        [authority.publicKey.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), lpMint.toBuffer()],
        new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID)
      )[0],
      bankrollVault,
      systemProgram: SystemProgram.programId,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
      rent: SYSVAR_RENT_PUBKEY
    })
    .signers([authority]);
  if (process.env.E2E_SIMULATE === "1") {
    const simulated = await depositOnly.simulate({ commitment: "confirmed" });
    console.log("SIMULATION", JSON.stringify({ err: simulated.value.err }));
    process.exit(0);
  }
  await depositOnly.rpc();
  console.log("DEPOSITED=1");
  process.exit(0);
}

// Initialization and funding are separate steps, and a run that fails part way leaves the
// pool created but the bankroll empty, which then refuses every bet with ReserveViolation
// and looks like a bug in the bet limits. If the pool is already there, carry on and fund
// it rather than failing on the account that already exists.
const poolAlreadyExists = (await connection.getAccountInfo(housePool, "confirmed")) !== null;
if (poolAlreadyExists) {
  console.log("POOL_ALREADY_INITIALIZED=1");
} else {
  const signature = await program.methods
    .initializeHousePool(500, tickSigner.publicKey)
    .accountsStrict({
      authority: authority.publicKey,
      program: programId,
      programData,
      housePool,
      bankrollVault,
      lpMint,
      systemProgram: SystemProgram.programId,
      tokenProgram: TOKEN_PROGRAM_ID,
      rent: SYSVAR_RENT_PUBKEY
    })
    .rpc();
  console.log(`INITIALIZED=${signature}`);
}

// Checked before anything is sent rather than after. The seed below defaults to 100 SOL, and a
// wallet that can afford a deploy but not a rich test seed used to find that out as
// "custom program error: 0x1" from the system program, which reads like the protocol rejected
// the transaction. It did not: the transfer was simply more than the wallet held.
// the deploy authority can deposit directly, which avoids an extra funding round trip
const player =
  process.env.E2E_DEPOSIT_AS_AUTHORITY === "1"
    ? authority
    : Keypair.generate();
if (player !== authority) {
  const funding = await connection.sendTransaction(
    new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: authority.publicKey,
        toPubkey: player.publicKey,
        lamports: Number(process.env.E2E_POOL_FUNDING_LAMPORTS ?? 100_000_000_000)
      })
    ),
    [authority]
  );
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  await connection.confirmTransaction({ signature: funding, blockhash, lastValidBlockHeight }, "confirmed");
}
const playerVault = PublicKey.findProgramAddressSync(
  [player.publicKey.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), lpMint.toBuffer()],
  new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID)
)[0];
const builder = program.methods
  .depositBankroll(new BN(Number(process.env.E2E_POOL_DEPOSIT_LAMPORTS ?? 50_000_000_000)))
  .accountsStrict({
    housePool,
    lpMint,
    player: player.publicKey,
    playerLpTokenAccount: playerVault,
    bankrollVault,
    systemProgram: SystemProgram.programId,
    tokenProgram: TOKEN_PROGRAM_ID,
    associatedTokenProgram: new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
    rent: SYSVAR_RENT_PUBKEY
  })
  .signers([player]);

if (process.env.E2E_SIMULATE === "1") {
  const result = await builder.simulate({ commitment: "confirmed" });
  console.log("SIMULATION", JSON.stringify({ err: result.value.err, units: result.value.unitsConsumed }));
  for (const line of result.logs ?? []) {
    console.log("LOG", line);
  }
  process.exit(0);
}
await builder.rpc();

console.log(`CHAIN_E2E_HOUSE_POOL=${housePool.toBase58()}`);
console.log(`CHAIN_E2E_LP_MINT=${lpMint.toBase58()}`);
void ComputeBudgetProgram;
