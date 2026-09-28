#!/bin/zsh
# Upgrades the wedged devnet program to the binary that includes void_round, then
# recovers the stranded round and re-runs the engine suite against the same pool.
set -uo pipefail
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
SCRIPT_DIR=${0:A:h}
REPO=${CHAIN_E2E_REPO:-$(cd $SCRIPT_DIR/../.. && pwd)}
T=${CHAIN_E2E_WORKDIR:-$REPO/.chain-work}
mkdir -p $T
PROGRAM_ID=${DEVNET_PROGRAM_ID:-6Ab6Wfh1A7cYady1Lqn8f3arKxtHQZfjaK5FqrHEWbcA}
DEPLOY_KEYPAIR=${DEVNET_DEPLOY_KEYPAIR:-$T/devnet-deploy-keypair.json}
VOID_ROUND_ID=${VOID_ROUND_ID:-1}
SKIP_VOID=${SKIP_VOID:-0}
set -a
source $T/devnet-rpc.env
set +a
RPC=$DEVNET_RPC_URL
cd $REPO

# A deploy of a binary this large goes through an ephemeral buffer account whose
# rent exemption is fronted by the deploy key, even though the buffer rent is
# returned when the deploy finishes. The peak requirement is therefore the buffer
# rent plus the programdata rent delta, not just the delta.
REQUIRED=$(node -e "
const fs = require('node:fs');
const { Connection, PublicKey } = require('@solana/web3.js');
const soBytes = fs.statSync('$REPO/target/deploy/crash_bankroll.so').size;
const name = 'crash_bankroll', version = '0.1.0';
const metadata = 4 + name.length + 4 + version.length + 4 + 32;
const newLen = 45 + 4 + metadata + soBytes;
(async () => {
  const c = new Connection(process.env.DEVNET_RPC_URL, 'confirmed');
  const pid = new PublicKey('$PROGRAM_ID');
  const info = await c.getAccountInfo(pid);
  const programdata = new PublicKey(info.data.subarray(4, 36));
  const pd = await c.getAccountInfo(programdata);
  const needed = await c.getMinimumBalanceForRentExemption(newLen);
  const bufferRent = (await c.getMinimumBalanceForRentExemption(soBytes)) / 1e9;
  const delta = Math.max(0, needed - pd.lamports) / 1e9;
  console.log((bufferRent + delta + 0.2).toFixed(4));
})();
")
BALANCE=$(solana -u "$RPC" balance $(solana-keygen pubkey $DEPLOY_KEYPAIR) | awk '{print $1}')
echo "deploy key balance: $BALANCE SOL (peak need $REQUIRED SOL: buffer rent + programdata delta + fees)"
if ! awk -v b="$BALANCE" -v r="$REQUIRED" 'BEGIN { exit !(b + 0 >= r + 0) }'; then
  echo "need at least $REQUIRED SOL available for the deploy" >&2
  exit 2
fi
cp programs/crash-bankroll/src/lib.rs $T/upgrade-lib.rs.bak
restore() {
  cp $T/upgrade-lib.rs.bak $REPO/programs/crash-bankroll/src/lib.rs
  grep -q 'declare_id!("73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ")' $REPO/programs/crash-bankroll/src/lib.rs || {
    echo "RESTORE FAILED" >&2
    return 1
  }
  cd $REPO && anchor build --skip-lint >/dev/null 2>&1
}
trap restore EXIT

python3 - "$PROGRAM_ID" <<PY
import pathlib, sys
p = pathlib.Path("$REPO/programs/crash-bankroll/src/lib.rs")
p.write_text(p.read_text().replace(
    'declare_id!("73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ");',
    'declare_id!("%s");' % sys.argv[1], 1))
PY
anchor build --skip-lint >/dev/null 2>&1 || { echo "build failed" >&2; exit 1; }

echo "upgrading program $PROGRAM_ID ..."
DEPLOY_LOG=$T/devnet-deploy-run.log
solana -u "$RPC" program deploy \
  --keypair "$DEPLOY_KEYPAIR" \
  --program-id "$PROGRAM_ID" \
  --upgrade-authority "$DEPLOY_KEYPAIR" \
  --use-rpc \
  --commitment confirmed \
  ${SKIP_FEATURE_VERIFY:+--skip-feature-verify} \
  $REPO/target/deploy/crash_bankroll.so > $DEPLOY_LOG 2>&1
DEPLOY_STATUS=$?

if [ $DEPLOY_STATUS != "0" ]; then
  echo "deploy failed:" >&2
  tail -3 $DEPLOY_LOG >&2
  # A failed upload leaves a rent exempt buffer holding the operator's whole
  # deposit. Retrying with the recovered buffer signer does not help, because a
  # fresh attempt allocates a new buffer, so close this one rather than stranding
  # it and stopping here.
  BUFFER=$(sed -n 's/^solana program close \([A-Za-z0-9]*\)$/\1/p' $DEPLOY_LOG | tail -1)
  # KEEP_BUFFER leaves the buffer and its recovery phrase in place so the upload can
  # be resumed or written in slower, individually paced steps
  if [ -n "$BUFFER" ] && [ "${KEEP_BUFFER:-0}" = "1" ]; then
    grep -aA 1 "seed phrase" $DEPLOY_LOG | tail -1 > $T/buffer-phrase.txt
    echo "buffer $BUFFER kept; recovery phrase in $T/buffer-phrase.txt" >&2
  elif [ -n "$BUFFER" ]; then
    echo "reclaiming the upload buffer $BUFFER" >&2
    solana -u "$RPC" program close "$BUFFER" --keypair "$DEPLOY_KEYPAIR" 2>&1 | tail -1 >&2
  else
    echo "no buffer was left behind, so there is nothing to reclaim" >&2
  fi
  echo "balance after the failed attempt: $(solana -u "$RPC" balance $(solana-keygen pubkey $DEPLOY_KEYPAIR) 2>/dev/null | awk '{print $1}') SOL" >&2
  exit 1
fi
tail -2 $DEPLOY_LOG
echo "balance after upgrade: $(solana -u "$RPC" balance $(solana-keygen pubkey $DEPLOY_KEYPAIR) | awk '{print $1}') SOL"

# the seed committed for the stranded round, recovered from the seeded test chain
SEED_JSON=$(node -e "
const { createHash } = require('node:crypto');
const root = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const seeds = [];
seeds[23] = root;
for (let i = 22; i >= 0; i -= 1) seeds[i] = createHash('sha256').update(seeds[i + 1]).digest();
console.log(JSON.stringify([...seeds[$VOID_ROUND_ID]]));
")
if [ "$SKIP_VOID" = "1" ]; then
  echo "skipping the void step"
  exit 0
fi
cp $T/void-round.mjs $REPO/void-round.local.mjs
E2E_ROUND_ID=$VOID_ROUND_ID E2E_PROGRAM_ID=$PROGRAM_ID E2E_SEED_JSON="$SEED_JSON" E2E_RPC_URL="$RPC" \
E2E_DEPLOY_KEYPAIR=$DEPLOY_KEYPAIR node $REPO/void-round.local.mjs
VOID_STATUS=$?
rm -f $REPO/void-round.local.mjs
exit $VOID_STATUS
