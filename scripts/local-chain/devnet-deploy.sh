#!/bin/zsh
# Deploys crash-bankroll to devnet and runs the chain integration tests against it.
# Keys are generated locally; no key material needs to leave this machine.
set -uo pipefail
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
SCRIPT_DIR=${0:A:h}
REPO=${CHAIN_E2E_REPO:-$(cd $SCRIPT_DIR/../.. && pwd)}
T=${CHAIN_E2E_WORKDIR:-$REPO/.chain-work}
mkdir -p $T
CLUSTER=${DEVNET_CLUSTER:-devnet}
# an optional RPC override file keeps provider keys out of the repo and out of shell history
if [ -f "$T/devnet-rpc.env" ]; then
  set -a
  source "$T/devnet-rpc.env"
  set +a
fi
RPC=${DEVNET_RPC_URL:-https://api.devnet.solana.com}
DEPLOY_KEYPAIR=$T/devnet-deploy-keypair.json
PROGRAM_KEYPAIR=$T/devnet-program-id.json
TICK_KEYPAIR=$T/devnet-tick-signer.json
cd $REPO

if [ ! -f "$DEPLOY_KEYPAIR" ]; then
  solana-keygen new --no-bip39-passphrase -o "$DEPLOY_KEYPAIR" >/dev/null 2>&1
fi
if [ ! -f "$PROGRAM_KEYPAIR" ]; then
  solana-keygen new --no-bip39-passphrase -o "$PROGRAM_KEYPAIR" >/dev/null 2>&1
fi
DEPLOY_PUB=$(solana-keygen pubkey "$DEPLOY_KEYPAIR")
PROGRAM_PUB=$(solana-keygen pubkey "$PROGRAM_KEYPAIR")
BALANCE_SOL=$(solana -u "$RPC" balance "$DEPLOY_PUB" 2>/dev/null | awk '{print $1}' | tr -d ',')
BALANCE_SOL=${BALANCE_SOL:-0}
echo "cluster:      $CLUSTER"
echo "deploy key:   $DEPLOY_PUB"
echo "program id:   $PROGRAM_PUB"
echo "balance sol:  $BALANCE_SOL"
if ! awk -v b="$BALANCE_SOL" 'BEGIN { exit !(b + 0 >= 0.5) }'; then
  echo ""
  echo "Program account rent alone is ~3.45 SOL. Airdrop until the deploy key holds at least 4.6 SOL:"
  echo "  solana -u $RPC airdrop 2 $DEPLOY_PUB"
  echo ""
  exit 2
fi

cp programs/crash-bankroll/src/lib.rs $T/devnet-lib.rs.bak
restore() {
  cp $T/devnet-lib.rs.bak $REPO/programs/crash-bankroll/src/lib.rs
  if ! grep -q 'declare_id!("73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ")' $REPO/programs/crash-bankroll/src/lib.rs; then
    echo "RESTORE FAILED" >&2
    return 1
  fi
  cd $REPO && anchor build --skip-lint >/dev/null 2>&1
  return 0
}
trap 'restore' EXIT

python3 - "$PROGRAM_PUB" <<PY
import pathlib, sys
p = pathlib.Path("$REPO/programs/crash-bankroll/src/lib.rs")
s = p.read_text().replace(
    'declare_id!("73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ");',
    'declare_id!("%s");' % sys.argv[1],
    1,
)
p.write_text(s)
PY
anchor build --skip-lint >/dev/null 2>&1
if solana -u "$RPC" account "$PROGRAM_PUB" >/dev/null 2>&1; then
  echo "program account already exists; skipping deploy"
else
echo "deploying program to $CLUSTER..."
solana -u "$RPC" program deploy \
  --keypair "$DEPLOY_KEYPAIR" \
  --program-id "$PROGRAM_KEYPAIR" \
  --upgrade-authority "$DEPLOY_KEYPAIR" \
  --use-rpc \
  --commitment confirmed \
  $REPO/target/deploy/crash_bankroll.so 2>&1 | tail -6
fi

if ! solana -u "$RPC" program show "$PROGRAM_PUB" --keypair "$DEPLOY_KEYPAIR" >/dev/null 2>&1; then
  echo "program is not deployed yet at $PROGRAM_PUB" >&2
  exit 3
fi

[ -f "$TICK_KEYPAIR" ] || solana-keygen new --no-bip39-passphrase -o "$TICK_KEYPAIR" >/dev/null 2>&1
chmod 600 "$TICK_KEYPAIR"
cp $SCRIPT_DIR/init-pool.mjs $REPO/init-pool.local.mjs
E2E_PROGRAM_ID=$PROGRAM_PUB \
E2E_AUTHORITY_KEYPAIR=$DEPLOY_KEYPAIR \
E2E_TICK_KEYPAIR=$TICK_KEYPAIR \
E2E_RPC_URL=$RPC \
E2E_DEPOSIT_AS_AUTHORITY=1 \
E2E_POOL_DEPOSIT_LAMPORTS=100000000 \
  node $REPO/init-pool.local.mjs > $T/devnet-pool.env
rm -f $REPO/init-pool.local.mjs

# The runner reads its configuration out of the state file, and until now nothing wrote it: it
# was maintained by hand, which is how it came to hold a program id from a previous deployment
# alongside the current one. A duplicated key there does not fail loudly, it silently skips the
# whole suite and still reports success, which is the worst failure this harness has. Written
# whole, from the values this script actually used, so it cannot drift from the deployment.
# Refuse to write a state file with a hole in it. If the pool failed to initialise, its output
# holds nothing worth extracting and sed yields an empty value, which is how a file that
# describes nothing gets left behind for the next run to trust. An empty key is caught by the
# runner later, but only after a deployment has already been reported as finished.
POOL_PDA=$(sed -n 's/^CHAIN_E2E_HOUSE_POOL=//p' $T/devnet-pool.env)
LP=$(sed -n 's/^CHAIN_E2E_LP_MINT=//p' $T/devnet-pool.env)
if [[ -z "$POOL_PDA" || -z "$LP" ]]; then
  echo "the pool did not initialise, so there is nothing to record; not writing the state file" >&2
  echo "  $T/devnet-pool.env holds:" >&2
  sed -n '1,10p' "$T/devnet-pool.env" >&2
  exit 1
fi
{
  echo "DEVNET_PROGRAM_ID=$PROGRAM_PUB"
  echo "DEVNET_HOUSE_POOL=$POOL_PDA"
  echo "DEVNET_LP_MINT=$LP"
  echo "DEVNET_DEPLOY_KEYPAIR=$DEPLOY_KEYPAIR"
  echo "DEVNET_TICK_KEYPAIR=$TICK_KEYPAIR"
  echo "DEVNET_DEPOSIT_LAMPORTS=100000000"
} > "$T/devnet-state.env"
echo "wrote $T/devnet-state.env"
cat $T/devnet-pool.env

HOUSE_POOL=$(sed -n 's/CHAIN_E2E_HOUSE_POOL=//p' $T/devnet-pool.env)
LP_MINT=$(sed -n 's/CHAIN_E2E_LP_MINT=//p' $T/devnet-pool.env)
[ -n "$HOUSE_POOL" ] || { echo "pool init failed" >&2; exit 1; }

cd $REPO/apps/api
CHAIN_E2E=1 \
CHAIN_E2E_RPC=$RPC \
CHAIN_E2E_PROGRAM_ID=$PROGRAM_PUB \
CHAIN_E2E_RELAYER_KEYPAIR=$DEPLOY_KEYPAIR \
CHAIN_E2E_HOUSE_POOL=$HOUSE_POOL \
CHAIN_E2E_LP_MINT=$LP_MINT \
CHAIN_E2E_TICK_SIGNER_KEYPAIR=$TICK_KEYPAIR \
CHAIN_E2E_PLAYER_FUNDING_LAMPORTS=100000000 \
CHAIN_E2E_START_ROUND_ID=${CHAIN_E2E_START_ROUND_ID:-0} \
E2E_VERBOSE=1 \
  npx vitest run --testTimeout=900000 test/anchor-gateway.integration.test.ts test/engine-anchor.integration.test.ts
status=$?
exit $status
