// Checks that the program deployed on a cluster is the program in this tree.
//
// The engine builds every transaction against the program's instruction set, and the program
// refuses to act as an id other than the one it was compiled for, so "which binary is
// actually deployed" is not a question to answer from memory. A binary built here can be
// compared to the bytes on chain directly.
//
// Two local builds are byte identical, so a difference against a cluster is a real difference
// in the program rather than build noise. The bytes that do differ between two builds of
// differently formatted but token identical sources are panic location metadata, which moves
// when a file is reflowed; this script reports the token comparison separately so that case is
// visible rather than being read as a behavioural difference.
//
// usage: node devnet-verify-binary.mjs <programId> <local.so> <sourceRefA> [sourceRefB]
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

import { Connection, PublicKey } from "@solana/web3.js";

const [programIdArg, localSoPath, refA, refB] = process.argv.slice(2);
if (programIdArg === undefined || localSoPath === undefined) {
  console.error(
    "usage: node devnet-verify-binary.mjs <programId> <local.so> <sourceRefA> [sourceRefB]"
  );
  process.exit(2);
}
const url = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const programId = new PublicKey(programIdArg);
const [programDataAddress] = PublicKey.findProgramAddressSync(
  [programId.toBuffer()],
  new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111")
);
const connection = new Connection(url, "confirmed");
const account = await connection.getAccountInfo(programDataAddress);
if (account === null) {
  console.log(`no program data account at ${programDataAddress.toBase58()}`);
  process.exit(1);
}
// Upgradeable loader ProgramData: u32 enum, u64 slot, Option<Pubkey> authority, then the
// program itself. The authority is present on a deployed program, so it is always 33 bytes.
const deployed = Buffer.from(account.data).subarray(4 + 8 + 1 + 32);
const local = readFileSync(localSoPath);
console.log(`deployed bytes: ${deployed.length} | local bytes: ${local.length}`);
if (deployed.length !== local.length) {
  console.log("the deployed program is a different size, so it is a different build");
  process.exitCode = 1;
} else {
  const diffs = [];
  for (let index = 0; index < deployed.length; index += 1) {
    if (deployed[index] !== local[index]) {
      diffs.push(index);
    }
  }
  console.log(`differing bytes: ${diffs.length}`);
  if (diffs.length === 0) {
    console.log("the deployed program is byte identical to the local build");
  }
}

// Comparing the source behind a reference against the working tree says whether a difference
// in the bytes can be explained by the sources being the same program written differently.
// rustfmt reflows a call or an enum onto one line and drops the trailing comma with it, so a
// comma immediately before a closing bracket is formatting rather than a token difference.
const normalize = (text) =>
  text.replace(/\s+/g, "").replace(/,+(?=[)\]}])/g, "");
if (refA !== undefined) {
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", refA, "programs/crash-bankroll/src"], {
    encoding: "utf8"
  })
    .split("\n")
    .filter((line) => line.length > 0);
  // Only the code before the first test module is the program. Tests are compiled out of a
  // deployed binary, so a difference confined to them cannot explain a difference in the
  // bytes and must not be reported as if it could.
  const programOnly = (text) => text.split("#[cfg(test)]")[0];
  const differingProgram = [];
  const differingTest = [];
  for (const file of files) {
    const a = execFileSync("git", ["show", `${refA}:${file}`], { encoding: "utf8" });
    const b = refB === undefined
      ? readFileSync(file, "utf8")
      : execFileSync("git", ["show", `${refB}:${file}`], { encoding: "utf8" });
    const programDiffers = normalize(programOnly(a)) !== normalize(programOnly(b));
    if (programDiffers) {
      differingProgram.push(file);
    } else if (normalize(a) !== normalize(b)) {
      differingTest.push(file);
    }
  }
  const against = refB === undefined ? "the working tree" : refB;
  if (differingProgram.length === 0) {
    console.log(
      `the program code is token identical between ${refA} and ${against}, so a byte ` +
        "difference in the deployed program is not a behavioural change"
    );
  } else {
    console.log(`the program code itself changed in: ${differingProgram.join(", ")}`);
    console.log("the deployed program is not the program in this tree");
    process.exitCode = 1;
  }
  if (differingTest.length > 0) {
    console.log(
      `test only changes since ${refA}, which a deployed binary does not contain: ` +
        differingTest.join(", ")
    );
  }
}
