import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const committedPath = new URL(
  "../programs/crash-bankroll/idl/crash_bankroll.json",
  import.meta.url
);

function anchorAvailable() {
  try {
    execFileSync("anchor", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

if (!anchorAvailable()) {
  process.stdout.write("anchor CLI not found; skipping IDL drift verification\n");
  process.exit(0);
}

const workdir = mkdtempSync(join(tmpdir(), "crash-idl-"));
const generatedPath = join(workdir, "crash_bankroll.json");

try {
  execFileSync(
    "anchor",
    ["idl", "build", "--skip-lint", "-p", "crash_bankroll", "-o", generatedPath],
    { stdio: "inherit" }
  );
  const committed = JSON.parse(readFileSync(committedPath, "utf8"));
  const generated = JSON.parse(readFileSync(generatedPath, "utf8"));
  if (JSON.stringify(committed) !== JSON.stringify(generated)) {
    process.stderr.write(
      "committed IDL is stale; run `npm run idl:sync` and commit the result\n"
    );
    process.exit(1);
  }
  process.stdout.write("committed IDL matches the compiled program\n");
} finally {
  rmSync(workdir, { recursive: true, force: true });
}
