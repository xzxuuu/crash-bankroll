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
  DEVNET_RPC_URL=$RPC_URL node scripts/local-chain/devnet-audit.mjs "$PROGRAM_ID" "$AUTHORITY"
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

CHAIN_E2E=1 \
CHAIN_E2E_RPC=$RPC_URL \
CHAIN_E2E_PROGRAM_ID=$PROGRAM_ID \
CHAIN_E2E_RELAYER_KEYPAIR=$AUTHORITY \
CHAIN_E2E_HOUSE_POOL=$HOUSE_POOL \
CHAIN_E2E_LP_MINT=$LP_MINT \
CHAIN_E2E_TICK_SIGNER_KEYPAIR=$TICK \
  npx vitest run test/anchor-gateway.integration.test.ts --root apps/api "$@"
STATUS=$?

echo
echo "the authority now holds $(authority_balance) SOL"
run_audit
exit $STATUS
