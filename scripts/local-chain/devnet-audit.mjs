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
  const flag =
    BigInt(round.totalPayout) > BigInt(round.totalWagered) && round.crashMultiplier <= 100
      ? "  <-- payout above wager at 1x"
      : "";
  console.log(
    `round ${roundId}: ${status.padEnd(8)} crash=${String(round.crashMultiplier).padStart(4)} ` +
      `wagered=${String(round.totalWagered).padStart(9)} payout=${String(round.totalPayout).padStart(9)}` +
      `${flag}`
  );
}
const staked = BigInt(pool.totalSolStaked);
console.log(`sum of round profit = ${wagered - paid} lamports`);
const deposit = BigInt(process.env.DEVNET_DEPOSIT_LAMPORTS ?? 4_000_000_000);
console.log(`staked - deposit   = ${staked - deposit} lamports`);
console.log(
  `reconciles: ${staked - deposit === wagered - paid ? "yes" : "NO, investigate"}` +
    (process.env.DEVNET_DEPOSIT_LAMPORTS === undefined
      ? " (against an assumed 4 SOL deposit; set DEVNET_DEPOSIT_LAMPORTS to be exact)"
      : "")
);
