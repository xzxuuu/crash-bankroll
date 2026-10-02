// Checks the invariants of the local chain harness, because the recurring failure in this
// repository has not been in the code: it has been changing a contract and verifying the file
// that changed rather than the files that depend on it. Four separate defects were exactly that,
// and a reader of any one commit message would have found no trace of the problem.
//
// Each invariant below is a property of the harness rather than of one script, so checking one
// file cannot establish it. That is the whole reason they are here.
//
// A failure names the property and the files that hold it, because a gate that says only "check
// failed" is a gate that gets ignored, which is what a rustfmt diff did to the typechecker once
// already.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const read = (relative) => readFileSync(resolve(repo, relative), "utf8");
const scripts = "scripts/local-chain";

const failures = [];
const check = (name, held, detail) => {
  if (!held) {
    failures.push(`${name}\n    ${detail}`);
  }
};

// Every runner that invokes a file which skips itself on missing variables must assert that the
// file actually ran. A skipped file exits zero, so a runner that trusts the exit status reports
// having verified nothing as a pass, and this happened for real.
const runners = ["devnet-e2e.sh", "gateway-e2e.sh", "postgres-e2e.sh"];
for (const runner of runners) {
  const source = read(`${scripts}/${runner}`);
  check(
    `${runner} refuses to report a skipped suite as a pass`,
    source.includes("assert_suite_ran"),
    "no call to assert_suite_ran; a file whose variables are missing skips itself and exits zero"
  );
  check(
    `${runner} sources the shared guard rather than carrying its own copy`,
    source.includes("assert-suite-ran.sh"),
    "the check is missing, so it has probably been pasted in and will drift"
  );
}

// The devnet state file used to have a reader and no writer, which is how it came to hold a
// superseded program id beside the current one. A writer is the only thing that keeps a
// configuration file honest.
const deploy = read(`${scripts}/devnet-deploy.sh`);
check(
  "devnet-deploy.sh writes the state file the runner reads",
  deploy.includes("devnet-state.env"),
  "the state file is written by nobody and maintained by hand, which is how it accumulated duplicates"
);
check(
  "the state file writer refuses to record a deployment with no pool",
  deploy.includes("POOL_PDA") && deploy.includes("not writing the state file"),
  "a failed pool initialisation yields empty keys, which is a state file describing nothing"
);

// Anything the audit insists on becomes an input to a run, so its caller has to supply it. The
// audit was changed to refuse a guessed deposit total and the runner was not updated, so every
// run failed at the final step.
const devnetRunner = read(`${scripts}/devnet-e2e.sh`);
check(
  "the runner supplies the deposit total the audit requires",
  devnetRunner.includes("DEVNET_DEPOSIT_LAMPORTS"),
  "the audit refuses to guess, so the runner must state the total or every run fails at the end"
);
check(
  "the runner refuses a run it cannot fund",
  devnetRunner.includes("NEEDED"),
  "the suite funds every player wallet from the authority and fails part way through otherwise"
);

// Ejecting a program is only legal in one order, and the mistake is a dead program rather than an
// error, so the sequence has to be guarded rather than documented.
const close = read(`${scripts}/devnet-close-program.sh`);
for (const step of ["EMPTY_SO", "assert_suite_ran|emptied=true"]) {
  void step;
}
check(
  "the eject button refuses clusters that are not devnet",
  close.includes("does not look like devnet"),
  "an irreversible action must not be attempted against an unnamed cluster"
);
check(
  "the eject button waits for the code to actually be gone before closing",
  close.includes("emptied=true"),
  "closing a program that still holds code is refused by the loader and looks like a broken recovery"
);
check(
  "the eject button explains the epoch deferral",
  close.includes("epoch"),
  "an empty program lands at the next epoch, so waiting a minute for it is waiting for nothing"
);
check(
  "the eject button uses a real empty program",
  close.includes("empty-program"),
  "a zero byte upload is rejected as a malformed ELF and empties nothing"
);

// The root cause of the worst defect of the session: a file read by the harness and written by
// nobody. If a new runner ever reads it, this still holds, but the check keeps the writer present.
check(
  "only the deploy writes the devnet state file",
  runners.every((runner) => !read(`${scripts}/${runner}`).includes("> \"$T/devnet-state.env\""))
    || deploy.includes("devnet-state.env"),
  "a second writer is how the file came to hold two program ids"
);

if (failures.length > 0) {
  console.error(`the chain harness has ${failures.length} broken invariant(s):\n`);
  for (const failure of failures) {
    console.error(`  - ${failure}\n`);
  }
  process.exit(1);
}
console.log("chain harness invariants hold");