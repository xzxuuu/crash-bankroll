#!/bin/zsh
# Runs the chain suite against devnet, and then audits the money on the cluster.
#
# The suite in gateway-e2e.sh starts a throwaway validator, which is the only way to get a
# clean chain to run the whole of it against. Devnet is here for the case that matters more:
# proving behaviour on the program that is actually deployed, rather than on a build. The
# price is that state accumulates, so this is not a substitute for the local harness.
#
# Everything it needs is already in .chain-work: the deployed program id, the pool, the tick
# signer, and a private RPC endpoint in devnet-rpc.env when the public one is rate limiting.
#
#   ./scripts/local-chain/devnet-e2e.sh                 # the whole gateway suite
#   ./scripts/local-chain/devnet-e2e.sh -t "after the crash"   # one test by name
#   ./scripts/local-chain/devnet-e2e.sh --audit-only
set -uo pipefail
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"

REPO=${CHAIN_E2E_REPO:-$(cd ${0:A:h}/../.. && pwd)}
source "$REPO/scripts/local-chain/assert-suite-ran.sh"
T=${CHAIN_E2E_WORKDIR:-$REPO/.chain-work}
cd $REPO

if [ ! -f "$T/devnet-state.env" ]; then
  echo "no $T/devnet-state.env; nothing has been published to devnet yet" >&2
  exit 1
fi
if [ -f "$T/devnet-rpc.env" ]; then
  source "$T/devnet-rpc.env"
fi
RPC_URL=${DEVNET_RPC_URL:-https://api.devnet.solana.com}
PROGRAM_ID=$(sed -n 's/^DEVNET_PROGRAM_ID=//p' "$T/devnet-state.env")
HOUSE_POOL=$(sed -n 's/^DEVNET_HOUSE_POOL=//p' "$T/devnet-state.env")
LP_MINT=$(sed -n 's/^DEVNET_LP_MINT=//p' "$T/devnet-state.env")

# Each value is read with sed and used unquoted, so a state file holding the same key twice
# hands the rest of the script a two line address. That surfaced as a base58 error from the
# audit, and, worse, as a vitest run that skipped every test and still reported success. One
# address per key is not a style rule here, it is the difference between a skipped suite and a
# real one, so it is checked rather than assumed.
state_value() {
  local key=$1 value
  value=$(sed -n "s/^${key}=//p" "$T/devnet-state.env")
  if [[ $(printf '%s\n' "$value" | grep -c .) -ne 1 ]]; then
    echo "$key must appear exactly once with a value in $T/devnet-state.env, found:" >&2
    printf '  %s\n' "$value" >&2
    exit 1
  fi
  printf '%s' "$value"
}
# The audit reconciles the pool against the total lamports seeded into it and refuses to guess
# that number, because a wrong guess reads as the protocol losing money. That makes the total a
# required input to a run rather than a detail of the audit, so it is read and checked here too:
# a state file without it would otherwise pass every check above and then fail at the last step.
DEPOSIT_LAMPORTS=$(sed -n 's/^DEVNET_DEPOSIT_LAMPORTS=//p' "$T/devnet-state.env")
if [[ ! "$DEPOSIT_LAMPORTS" =~ ^[0-9]+$ ]]; then
  echo "DEVNET_DEPOSIT_LAMPORTS must be the total lamports seeded into the pool, got:" >&2
  echo "  ${DEPOSIT_LAMPORTS:-<unset>}" >&2
  exit 1
fi
for key in DEVNET_PROGRAM_ID DEVNET_HOUSE_POOL DEVNET_LP_MINT; do
  value=$(state_value "$key")
  if [[ ! "$value" =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]]; then
    echo "$key is not a base58 address: $value" >&2
    exit 1
  fi
done
AUTHORITY=$T/devnet-deploy-keypair.json
TICK=$T/devnet-tick-signer.json

if [ "$RPC_URL" = "https://api.devnet.solana.com" ]; then
  echo "using the public devnet endpoint; set DEVNET_RPC_URL in $T/devnet-rpc.env for a private one" >&2
fi

authority_balance() {
  local address
  address=$(solana-keygen pubkey "$AUTHORITY" 2>/dev/null) || { echo 0; return; }
  solana balance "$address" --url "$RPC_URL" 2>/dev/null | awk '{print $1}' | sed 's/SOL//'
}

run_audit() {
  echo "auditing the bankroll on $RPC_URL"
  DEVNET_RPC_URL=$RPC_URL DEVNET_DEPOSIT_LAMPORTS=$DEPOSIT_LAMPORTS \
    node scripts/local-chain/devnet-audit.mjs "$PROGRAM_ID" "$AUTHORITY"
}

if [ "${1:-}" = "--audit-only" ]; then
  run_audit
  exit $?
fi

# The suite funds every player wallet out of the authority, so a dry authority fails part way
# through with a system program error that looks nothing like running out of money.
BALANCE=$(authority_balance)
echo "authority holds ${BALANCE:-unknown} SOL"
case "$BALANCE" in
  "" | 0 | 0.0 | 0.00*)
    echo "the authority cannot fund the suite; top it up or run with --audit-only" >&2
    exit 1
    ;;
esac

# Against the measured cost of a run, not against zero. The suite funds every player wallet out
# of the authority and a full local run was measured at 3.3 SOL, so an authority holding 2 SOL
# starts happily and then fails part way through with a system program error on whichever test
# happened to need the transfer, which reads as a protocol fault rather than as a dry wallet.
# Roughly a sixth is left for transaction fees on top.
NEEDED=4
if [[ "$(awk -v have="$BALANCE" -v need="$NEEDED" 'BEGIN{print (have < need) ? 1 : 0}')" == "1" ]]; then
  echo "the authority holds ${BALANCE} SOL and a full run has been measured at 3.3 SOL of" >&2
  echo "player funding before fees, so this will run out part way through" >&2
  echo "  top up to at least ${NEEDED} SOL, or run with --audit-only" >&2
  exit 1
fi

CHAIN_E2E=1 \
CHAIN_E2E_RPC=$RPC_URL \
CHAIN_E2E_PROGRAM_ID=$PROGRAM_ID \
CHAIN_E2E_RELAYER_KEYPAIR=$AUTHORITY \
CHAIN_E2E_HOUSE_POOL=$HOUSE_POOL \
CHAIN_E2E_LP_MINT=$LP_MINT \
CHAIN_E2E_TICK_SIGNER_KEYPAIR=$TICK \
  npx vitest run test/anchor-gateway.integration.test.ts --root apps/api "$@" 2>&1 | tee "$T/vitest.out"
STATUS=${pipestatus[1]:-${PIPESTATUS[0]}}

assert_suite_ran "$T/vitest.out" the devnet suite || exit 1

echo "the authority now holds $(authority_balance) SOL"
[[ "$skipped" -gt 0 ]] && echo "note: $skipped test(s) skipped, so this run is not a full pass"
run_audit
exit $STATUS
