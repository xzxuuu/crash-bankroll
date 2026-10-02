#!/bin/zsh
# Shared by every chain suite runner, because the failure it catches is invisible otherwise.
#
# vitest exits zero when every test in a file is skipped, and each of these runners invokes a
# file that skips itself whenever its environment variables are missing. A runner that passes
# the exit status straight through therefore reports a green run having verified nothing. That
# is not hypothetical: a duplicated key in the devnet state file put a two line address into the
# environment, every test skipped, and the summary came back green and was read as a pass.
#
# So callers redirect the runner's own output into a file and call assert_suite_ran on it. The
# count is read from vitest's summary rather than hardcoded, so the check follows the suite as
# it grows, and both numbers are read out of the summary line without assuming an order, because
# "Tests  5 passed | 3 skipped" does not put them in a fixed sequence.
#
# A file that ran nothing at all and said nothing about it is treated the same as one that
# skipped, since neither produced evidence and both would otherwise pass.
assert_suite_ran() {
  local out=$1 label=${2:-the suite}
  local summary
  summary=$(sed -n '/Tests .*(/p' "$out" 2>/dev/null | tail -1)
  if [[ -z "$summary" ]]; then
    echo >&2
    echo "$label produced no test summary, so nothing was verified" >&2
    return 1
  fi
  local passed skipped
  passed=$(sed -n 's/.*[^0-9]\([0-9][0-9]*\) passed.*/\1/p' <<< "$summary")
  skipped=$(sed -n 's/.*[^0-9]\([0-9][0-9]*\) skipped.*/\1/p' <<< "$summary")
  passed=${passed:-0}
  skipped=${skipped:-0}
  if [[ "$skipped" -gt 0 && "$passed" -eq 0 ]]; then
    echo >&2
    echo "$label skipped all $skipped tests: nothing was verified" >&2
    echo "  check that its CHAIN_E2E_* or POSTGRES_E2E* variables reached the tests" >&2
    return 1
  fi
  if [[ "$skipped" -gt 0 ]]; then
    echo "note: $skipped test(s) skipped, so $label is not a full pass" >&2
  fi
  return 0
}