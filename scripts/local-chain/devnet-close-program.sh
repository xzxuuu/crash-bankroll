#!/bin/zsh
# Reclaims the rent locked in a deployed program, in the only order the loader permits.
#
# Solana keeps a deployed program's rent in two accounts, and neither can simply be taken:
# the ProgramData account holds the program bytes, and its rent-exempt minimum scales with
# their size, so most of the cost of a deploy is sitting there. The loader will only release it
# in sequence, and the sequence matters, because an interrupted run leaves the program empty
# and therefore dead:
#
#   1. empty the code, which refunds the difference immediately and needs no round to finish
#   2. close the ProgramData account, which is only legal once the program is empty
#   3. close the Program account, which is only legal once it holds no data
#
# So this prints the plan and the addresses by default and does nothing, and only acts when
# given --confirm, because the failure mode is an unusable program rather than an error.
#
# This recovers rent only. Anything the pool itself holds is not in these accounts and cannot
# be reached this way: that leaves through the program's own withdrawal, which respects the
# unbonding period and will not run under a live round.
#
# DEVNET_PROGRAM_ID   required, the program to eject
# DEVNET_DEPLOY_KEYPAIR required, the upgrade authority, which must match the one on chain
set -uo pipefail
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"

REPO=${CHAIN_E2E_REPO:-$(cd ${0:A:h}/../.. && pwd)}
T=${CHAIN_E2E_WORKDIR:-$REPO/.chain-work}
PROGRAM_ID=${DEVNET_PROGRAM_ID:?DEVNET_PROGRAM_ID is required}
AUTHORITY=${DEVNET_DEPLOY_KEYPAIR:-$T/devnet-deploy-keypair.json}
RPC_URL=${DEVNET_RPC_URL:?DEVNET_RPC_URL is required, an ejection must not guess a cluster}
CONFIRM=${1:-}

if [[ "$RPC_URL" != *devnet* && "$RPC_URL" != *localhost* && "$RPC_URL" != *127.0.0.1* ]]; then
  echo "refusing: DEVNET_RPC_URL does not look like devnet or a local validator" >&2
  echo "  $RPC_URL" >&2
  echo "an ejection is irreversible, so it will not be attempted against an unnamed cluster" >&2
  exit 1
fi
if [[ ! -f "$AUTHORITY" ]]; then
  echo "refusing: the upgrade authority is not at $AUTHORITY" >&2
  exit 1
fi

LOADER=BPFLoaderUpgradeab1e11111111111111111111111
PROGRAMDATA=$(solana-keygen pubkey "$PROGRAM_ID" 2>/dev/null | head -1)
PROGRAM_DATA=$(node -e '
const {PublicKey} = require("@solana/web3.js");
const [pd] = PublicKey.findProgramAddressSync(
  [new PublicKey(process.argv[1]).toBuffer()],
  new PublicKey(process.argv[2])
);
process.stdout.write(pd.toBase58());
' "$PROGRAM_ID" "$LOADER")

program_balance=$(solana balance "$PROGRAM_ID" --url "$RPC_URL" 2>/dev/null || echo "absent")
data_balance=$(solana balance "$PROGRAM_DATA" --url "$RPC_URL" 2>/dev/null || echo "absent")

echo "program    $PROGRAM_ID     $program_balance"
echo "programdata $PROGRAM_DATA $data_balance"
echo "authority  $AUTHORITY"
echo

if [[ "$CONFIRM" != "--confirm" ]]; then
  cat <<PLAN
dry run, nothing was sent. The order below is the only one the loader accepts:

  1. empty the code in $PROGRAM_DATA, refunding the difference against a rent minimum
     that scales with program size
  2. close $PROGRAM_DATA
  3. close $PROGRAM_ID, which is only possible once it holds no data

If this is interrupted after step 1 the program is empty and therefore dead, and only
steps 2 and 3 remain available. That is recoverable, but it is not recoverable as a
working program.

Anything the pool holds is not in these two accounts and will not be touched.

Re-run with --confirm to execute.
PLAN
  exit 0
fi

echo "emptying $PROGRAM_DATA"
: > "$T/empty.so"
solana program deploy "$T/empty.so" --program-id "$PROGRAM_ID" --url "$RPC_URL" \
  --keypair "$AUTHORITY" --skip-confirmation || {
  echo "could not empty the program; nothing further was attempted" >&2
  exit 1
}
solana program close "$PROGRAM_DATA" --url "$RPC_URL" --keypair "$AUTHORITY" \
  --bypass-warning || echo "programdata close reported a problem; the program account may still hold data"
solana program close "$PROGRAM_ID" --url "$RPC_URL" --keypair "$AUTHORITY" \
  --bypass-warning || echo "program close reported a problem"

echo
echo "after:"
solana balance "$PROGRAM_ID" --url "$RPC_URL" 2>/dev/null || echo "  program: closed"
solana balance "$PROGRAM_DATA" --url "$RPC_URL" 2>/dev/null || echo "  programdata: closed"
solana balance "$(solana-keygen pubkey "$AUTHORITY")" --url "$RPC_URL"
rm -f "$T/empty.so"