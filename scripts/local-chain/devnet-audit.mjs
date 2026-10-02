// Reads the whole bankroll and every round back off a cluster and checks the money adds up.
// The engine's accounting is the thing a player is trusting when the numbers do not look
// right, so it should be checkable against the chain rather than only against a mock.
//
// usage: node devnet-audit.mjs <programId> <authorityKeypair.json>
// DEVNET_RPC_URL for a private endpoint, DEVNET_DEPOSIT_LAMPORTS for what the pool was funded
// with.
import { readFileSync } from "node:fs";

import { Connection, PublicKey } from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";

const { Program, AnchorProvider, Wallet } = anchor;

const idl = JSON.parse(readFileSync("programs/crash-bankroll/idl/crash_bankroll.json", "utf8"));
const programId = new PublicKey(process.argv[2]);
const authority = JSON.parse(readFileSync(process.argv[3], "utf8"));
// The shared public endpoint rate limits hard once a suite starts pulling transactions back,
// so a private endpoint can be supplied in .chain-work/devnet-rpc.env as DEVNET_RPC_URL, which
// is where the deploy scripts already look for one.
// Taken from the environment with no default on purpose. A silent default turns every pool
// that was not seeded with exactly that amount into a MATERIAL discrepancy that reads as the
// protocol losing money, which is worse than not reconciling at all: this pool was topped up
// with a second deposit and the audit reported the second deposit as unaccounted, to the
// lamport. A pool funded more than once, or with any other seed, must state the total it was
// given, and refusing to guess means a wrong number cannot hide inside a right one.
const deposit = process.env.DEVNET_DEPOSIT_LAMPORTS === undefined
  ? undefined
  : BigInt(process.env.DEVNET_DEPOSIT_LAMPORTS);
if (deposit === undefined) {
  console.error("DEVNET_DEPOSIT_LAMPORTS is required: the total lamports seeded into the pool.");
  console.error("The audit cannot infer it, and guessing here reports protocol faults that are");
  console.error("really arithmetic about a number nobody told it.");
  process.exit(1);
}

const connection = new Connection(
  process.env.DEVNET_RPC_URL ?? "https://api.devnet.solana.com",
  "confirmed"
);
const program = new Program(
  { ...idl, address: programId },
  new AnchorProvider(connection, new Wallet(authority), { commitment: "confirmed" })
);

const seedOf = (roundId) => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(roundId), true);
  return Buffer.from(out);
};
const vault = (() => {
  const pool = PublicKey.findProgramAddressSync([Buffer.from("house-pool")], programId)[0];
  return PublicKey.findProgramAddressSync([Buffer.from("house-vault"), pool.toBuffer()], programId)[0];
})();

const pool = await program.account.housePool.fetch(
  PublicKey.findProgramAddressSync([Buffer.from("house-pool")], programId)[0],
  "confirmed"
);
const vaultLamports = await connection.getBalance(vault, "confirmed");
console.log(
  `pool: nextRoundId=${pool.nextRoundId} activeRound=${pool.hasActiveRound} ` +
    `paused=${pool.isPaused} wagerReserve=${pool.activeWagerReserve} ` +
    `profitReserve=${pool.activeProfitReserve} queued=${pool.totalQueuedWithdrawals}`
);
console.log(
  `staked=${pool.totalSolStaked} vault=${vaultLamports} ` +
    `headroom=${vaultLamports - Number(pool.totalSolStaked)} lamports of rent`
);

let wagered = 0n;
let paid = 0n;
for (let roundId = 0; roundId < Number(pool.nextRoundId); roundId += 1) {
  const pda = PublicKey.findProgramAddressSync(
    [Buffer.from("round"), seedOf(roundId)],
    programId
  )[0];
  const info = await connection.getAccountInfo(pda, "confirmed");
  if (info === null) {
    continue;
  }
  const round = await program.account.gameRound.fetch(pda, "confirmed");
  const status = Object.keys(round.status)[0];
  wagered += BigInt(round.totalWagered);
  paid += BigInt(round.totalPayout);
  const notes = [];
  if (BigInt(round.totalPayout) > BigInt(round.totalWagered) && round.crashMultiplier <= 100) {
    notes.push("payout above wager at 1x");
  }
  // A crashed round holding wagers is not reclaimable by the cleanup, which deliberately
  // refuses to void a round with player funds in it. It blocks the pool until an operator
  // settles it, so it is worth saying out loud rather than leaving in the table.
  if (status === "crashed" && round.totalWagered > 0) {
    // A crashed round that took wagers cannot be voided at all. The no grace void path is
    // gated on total wagered being zero outright, and that gate is not about money at risk: a
    // void returns wagered less cashed, so voiding a round whose payouts already went out
    // would be a second settlement. Finalizing is the only thing that closes one, so a
    // stranded round is finalized by an operator holding the revealed seed, never voided.
    // anchor hands back bigints, and a strict comparison against a number is always false,
    // which would read as "something is still owed" when nothing is
    const nothingLeft =
      round.totalCashedStaked !== undefined &&
      BigInt(round.totalCashedStaked) === BigInt(round.totalWagered);
    notes.push(
      nothingLeft
        ? "STRANDED: crashed holding wagers, so only finalizing closes it. Every stake is paid out, so finalizing pays nothing further; it needs the revealed seed"
        : `STRANDED: crashed holding ${round.totalWagered - round.totalCashedStaked} uncashed, and only finalizing closes it`
    );
  }
  if (status === "active" || status === "countdown") {
    notes.push("live round");
  }
  console.log(
    `round ${roundId}: ${status.padEnd(8)} crash=${String(round.crashMultiplier).padStart(4)} ` +
      `wagered=${String(round.totalWagered).padStart(9)} payout=${String(round.totalPayout).padStart(9)}` +
      (notes.length === 0 ? "" : `  <-- ${notes.join("; ")}`)
  );
}
const staked = BigInt(pool.totalSolStaked);
console.log(`sum of round profit = ${wagered - paid} lamports`);
const delta = staked - deposit - (wagered - paid);
const absolute = delta < 0n ? -delta : delta;

// Rounds are supposed to account for every lamport the bankroll gained or lost. A withdrawal
// is the one other thing that moves it, and a withdrawal amount is floored, so the remainder
// stays in the bankroll rather than being paid out. A small delta is therefore what a floored
// withdrawal looks like from here, and a large one is something no round accounts for.
const material = absolute > 1_000n;
console.log(`staked - deposit   = ${staked - deposit} lamports`);
console.log(`rounds account for = ${wagered - paid} lamports`);
console.log(`unaccounted        = ${delta} lamports`);
console.log(
  material
    ? `MATERIAL: ${absolute} lamports are not explained by any round, which is dust from rounding gone wrong`
    : `within dust: a floored withdrawal leaves its remainder behind, and that is ${absolute} lamports`
);
if (material) {
  process.exitCode = 1;
}
