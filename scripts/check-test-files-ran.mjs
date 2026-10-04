// Fails when a test file reports success without having executed anything.
//
// vitest exits zero when every test in a file is skipped, and each of these runners passes that
// exit status straight through. So a suite can be green having verified nothing, which is the one
// outcome that must never be reported as a pass, and it has happened here: a duplicated key in
// the devnet state file put a two line address into the environment, every chain test skipped on a
// missing variable, and the run printed a green summary that was read as a pass.
//
// This reads vitest's own per-file numbers rather than inferring anything from the exit status or
// from a summary line, so it notices a file that ran and a file that did not. A project whose tests
// are legitimately all skipped is named in ALLOWED_ALL_SKIPPED, because "everything is skipped on
// purpose" is a decision somebody has to write down rather than one to infer from silence.
import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Projects whose tests are all skipped without a cluster they are not connected to. Each one is
// run for real by the chain and postgres harnesses, which is why skipping them here is correct
// rather than a symptom, and naming them is the point: a file silently executing nothing has been
// indistinguishable from a file executing nothing because it was not told to.
const ALLOWED_ALL_SKIPPED = new Set([
  "postgres-persistence.integration.test.ts",
  // run by scripts/local-chain/gateway-e2e.sh against a validator it starts itself
  "anchor-gateway.integration.test.ts",
  "engine-anchor.integration.test.ts",
  "engine-realtime.integration.test.ts"
]);

const root = process.argv[2] ?? "apps/api";
const workspace = mkdtempSync(join(tmpdir(), "crash-vitest-"));
const reportPath = join(workspace, "report.json");

try {
  const run = spawnSync(
    "npx",
    ["vitest", "run", "--root", root, "--reporter=json", "--outputFile", reportPath],
    { encoding: "utf8" }
  );
  // The suite's own result is reported separately by the runner that invoked it. This exists to
  // look at per file numbers, so a non zero here is not on its own a failure of this check.
  void run.status;

  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch {
    console.error("no vitest report was written, so nothing can be checked");
    process.exit(1);
  }

  const files = Array.isArray(report.testResults) ? report.testResults : [];
  const silent = [];
  for (const file of files) {
    const name = String(file.name ?? "").split("/").pop() ?? String(file.name);
    if (name === "" || file.status === undefined) {
      continue;
    }
    // "passed" with no assertions at all is what a wholly skipped file looks like.
    const assertions = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    const executed = assertions.filter((a) => a.status === "passed").length;
    if (executed === 0 && !ALLOWED_ALL_SKIPPED.has(name)) {
      silent.push(name);
    }
  }

  if (silent.length > 0) {
    console.error(`these files reported success without executing a single assertion:\n`);
    for (const name of silent) {
      console.error(`  - ${name}`);
    }
    console.error("\nadd the project to ALLOWED_ALL_SKIPPED if skipping every test is intended");
    process.exit(1);
  }
  console.log(`per file check: ${files.length} file(s), none silent`);
} finally {
  rmSync(workspace, { recursive: true, force: true });
}