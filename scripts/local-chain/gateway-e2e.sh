#!/bin/zsh
set -uo pipefail
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
SCRIPT_DIR=${0:A:h}
REPO=${CHAIN_E2E_REPO:-$(cd $SCRIPT_DIR/../.. && pwd)}
source "$REPO/scripts/local-chain/assert-suite-ran.sh"
T=${CHAIN_E2E_WORKDIR:-$REPO/.chain-work}
mkdir -p $T
cd $REPO
if [ ! -f $T/pid.env ]; then
  solana-keygen new --no-bip39-passphrase --force -o $T/program-id.json >/dev/null 2>&1 || {
    echo "could not create a local test program id in $T" >&2
    exit 1
  }
  echo "export E2E_PROGRAM_ID=$(solana-keygen pubkey $T/program-id.json)" > $T/pid.env
  echo "created a local test program id: $(solana-keygen pubkey $T/program-id.json)"
fi
source $T/pid.env
if ! grep -q 'declare_id!("73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ")' programs/crash-bankroll/src/lib.rs; then
  echo "refusing to run: lib.rs is not on the production program id" >&2
  exit 1
fi
ATTEMPT=${CHAIN_E2E_ATTEMPT:-1}

retry_or_die() {
  echo "retryable: ${1:-local validator problem}" >&2
  exit 75
}

foreign_validators() {
  pgrep -fl "solana-test-validator" | grep -v "ledger $T/ledger" | grep -v "retry_or_die" || true
}

PROD_LIB=$T/lib.rs.production
PROD_IDL=$T/idl.json.production
# heal a tree left on the test program id by an earlier aborted run
if ! grep -q 'declare_id!("73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ")' programs/crash-bankroll/src/lib.rs && [ -f $PROD_LIB ]; then
  echo "healing: restoring production program id from $PROD_LIB"
  cp $PROD_LIB programs/crash-bankroll/src/lib.rs
  cp $PROD_IDL programs/crash-bankroll/idl/crash_bankroll.json
fi
if ! grep -q 'declare_id!("73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ")' programs/crash-bankroll/src/lib.rs; then
  echo "refusing to run: lib.rs is not on the production program id and no production copy is available" >&2
  exit 1
fi
cp programs/crash-bankroll/src/lib.rs $T/lib.rs.bak
cp programs/crash-bankroll/idl/crash_bankroll.json $T/idl.json.bak
cp programs/crash-bankroll/src/lib.rs $PROD_LIB
cp programs/crash-bankroll/idl/crash_bankroll.json $PROD_IDL

restore() {
  cd $REPO
  cp $T/lib.rs.bak programs/crash-bankroll/src/lib.rs
  anchor build --skip-lint >/dev/null 2>&1
  anchor idl build --skip-lint -p crash_bankroll -o programs/crash-bankroll/idl/crash_bankroll.json >/dev/null 2>&1
  local ok=0
  grep -q 'declare_id!("73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ")' programs/crash-bankroll/src/lib.rs || { echo "RESTORE FAILED" >&2; ok=1; }
  grep -qE '"value": ?"3600000"' programs/crash-bankroll/idl/crash_bankroll.json || { echo "IDL RESTORE FAILED" >&2; ok=1; }
  pkill -f "ledger $T/ledger" >/dev/null 2>&1
  return $ok
}
cleanup() {
  local rc=$?
  pkill -f "ledger $T/ledger" >/dev/null 2>&1
  restore || echo "restore reported a problem" >&2
  exit $rc
}
trap cleanup EXIT INT TERM

python3 - <<PY
import pathlib
p = pathlib.Path("$REPO/programs/crash-bankroll/src/lib.rs")
s = p.read_text().replace('declare_id!("73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ");', 'declare_id!("$E2E_PROGRAM_ID");', 1)
p.write_text(s)
PY
anchor build --skip-lint -- --features test-void-grace >/dev/null 2>&1
anchor idl build --skip-lint -p crash_bankroll -o programs/crash-bankroll/idl/crash_bankroll.json -- --features test-void-grace >/dev/null 2>&1

run_phase() {
  local test_file=$1
  local phase_ok=0
  pkill -f "ledger $T/ledger" || true
  # the previous validator must be gone before the next one starts, otherwise the
  # new process cannot bind the rpc port, the deploy lands on the dying process,
  # and the fresh ledger answers with a program that is suddenly not deployed
  local drained=0
  for i in $(seq 1 30); do
    if ! pgrep -f "ledger $T/ledger" >/dev/null 2>&1 && ! lsof -nP -iTCP:9910 -sTCP:LISTEN >/dev/null 2>&1; then
      drained=1
      break
    fi
    sleep 1
  done
  if [ "$drained" != "1" ]; then
    echo "previous validator still holds rpc 9910; retrying" >&2
    retry_or_die "rpc port 9910 is still held"
  fi
  rm -rf $T/ledger
  local RPC_PORT=${CHAIN_E2E_RPC_PORT:-9910}
  local FAUCET_PORT=${CHAIN_E2E_FAUCET_PORT:-9902}
  # Only the ports this cli accepts are given. solana-test-validator derives the pubsub
  # and tpu ranges itself and exposes no flags for them, so pinning every port is not
  # possible here and passing the ones it does not know makes it refuse to start.
  solana-test-validator --reset --quiet \
    --ledger $T/ledger \
    --rpc-port $RPC_PORT \
    --faucet-port $FAUCET_PORT \
    --mint $(solana-keygen pubkey $AUTH) > $T/validator.log 2>&1 &
  local vpid=$!
  local healthy=0
  for i in $(seq 1 90); do
    H=$(curl -s -X POST -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' http://127.0.0.1:$RPC_PORT 2>/dev/null | grep -c '"ok"' || true)
    if [ "$H" = "1" ]; then
      healthy=1
      break
    fi
    sleep 1
  done
  if [ "$healthy" != "1" ]; then
    kill -0 $vpid 2>/dev/null || retry_or_die
    echo "validator never became healthy on $RPC_PORT; see $T/validator.log" >&2
    tail -20 $T/validator.log >&2
    exit 1
  fi
  local MINT=$(solana-keygen pubkey $AUTH)
  local mine=0
  for i in $(seq 1 30); do
    if curl -s -X POST -H "Content-Type: application/json" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getBalance\",\"params\":[\"$MINT\"]}" http://127.0.0.1:$RPC_PORT 2>/dev/null | grep -qE '"value":5[0-9]{17}'; then
      mine=1
      break
    fi
    sleep 1
  done
  if [ "$mine" != "1" ]; then
    echo "port $RPC_PORT is not serving our validator; retrying" >&2
    retry_or_die
  fi
  solana -u http://127.0.0.1:$RPC_PORT airdrop 100 $(solana-keygen pubkey $AUTH) >/dev/null 2>&1 || true
  sleep 1
  foreign=$(foreign_validators)
  if [ -n "$foreign" ]; then
    echo "warning: other validators are running and may kill ours:" >&2
    echo "$foreign" | head -3 >&2
  fi
  solana -u http://127.0.0.1:$RPC_PORT program deploy --keypair $AUTH --program-id $T/program-id.json $REPO/target/deploy/crash_bankroll.so > $T/deploy.log 2>&1
  if [ $? != 0 ]; then
    echo "program deploy failed; see $T/deploy.log" >&2
    tail -20 $T/deploy.log >&2
    exit 1
  fi
  local deployed=0
  for i in $(seq 1 60); do
    if solana -u http://127.0.0.1:$RPC_PORT account $E2E_PROGRAM_ID 2>/dev/null | grep -qi 'Executable: true'; then
      deployed=1
      break
    fi
    sleep 1
  done
  if [ "$deployed" != "1" ]; then
    kill -0 $vpid 2>/dev/null || retry_or_die
    echo "program did not become deployed on the local validator" >&2
    tail -5 $T/deploy.log >&2
    solana -u http://127.0.0.1:$RPC_PORT account $E2E_PROGRAM_ID >&2 || true
    exit 1
  fi
  rm -f $T/tick-signer.json
  node -e "const {Keypair}=require('@solana/web3.js');const fs=require('fs');const k=Keypair.generate();fs.writeFileSync('$T/tick-signer.json', JSON.stringify(Array.from(k.secretKey)));" >/dev/null
  chmod 600 $T/tick-signer.json
  cp $SCRIPT_DIR/init-pool.mjs $REPO/init-pool.local.mjs
  local pool_env pool_status=1
  local attempt_i
  for attempt_i in 1 2 3 4 5; do
    pool_env=$(E2E_RPC_URL=http://127.0.0.1:$RPC_PORT E2E_PROGRAM_ID=$E2E_PROGRAM_ID E2E_AUTHORITY_KEYPAIR=$AUTH E2E_TICK_KEYPAIR=$T/tick-signer.json node $REPO/init-pool.local.mjs 2> $T/pool-init.log)
    pool_status=$?
    [ "$pool_status" = "0" ] && [ -n "$pool_env" ] && break
    sleep 3
  done
  if [ "$pool_status" != "0" ] || [ -z "$pool_env" ]; then
    echo "--- pool init diagnostics ---" >&2
    grep -aE "not deployed|Unsupported|DeclaredProgramId|Error" $T/pool-init.log | head -4 >&2
    solana -u http://127.0.0.1:$RPC_PORT account $E2E_PROGRAM_ID 2>&1 | head -6 >&2
    ls -l $T/ledger 2>&1 | head -4 >&2
  fi
  rm -f $REPO/init-pool.local.mjs
  if [ "$pool_status" != "0" ] || [ -z "$pool_env" ]; then
    kill -0 $vpid 2>/dev/null || retry_or_die
    echo "pool init failed (status $pool_status); refusing to run tests without a funded pool" >&2
    foreign_validators | head -3 >&2
    exit 1
  fi
  # A pool that has already played rounds is not the one this phase was meant to test against.
  # The cause is a validator from a previous run still holding the port when the fresh one was
  # started, which is why the suite was reliably 11 of 11 or 4 of 11 and never anything between.
  pool_next_round=$(echo "$pool_env" | sed -n 's/POOL_NEXT_ROUND_ID=//p')
  if [[ -n "$pool_next_round" && "$pool_next_round" != "0" && "${ALLOW_DIRTY_POOL:-0}" != "1" ]]; then
    echo "the pool at $RPC_PORT has already played $pool_next_round round(s), so this is not a" >&2
    echo "fresh validator and the suite would fail on rounds already in flight" >&2
    kill $vpid 2>/dev/null || true
    echo "set ALLOW_DIRTY_POOL=1 to run against it anyway" >&2
    exit 1
  fi
  phase_name=$(basename "$test_file" .ts)
  echo "[$test_file] pool ready"
  (cd $REPO/apps/api && \
    CHAIN_E2E=1 \
    CHAIN_E2E_RPC=http://127.0.0.1:$RPC_PORT \
    CHAIN_E2E_PROGRAM_ID=$E2E_PROGRAM_ID \
    CHAIN_E2E_RELAYER_KEYPAIR=$AUTH \
    CHAIN_E2E_HOUSE_POOL=$(echo "$pool_env" | sed -n 's/CHAIN_E2E_HOUSE_POOL=//p') \
    CHAIN_E2E_LP_MINT=$(echo "$pool_env" | sed -n 's/CHAIN_E2E_LP_MINT=//p') \
    CHAIN_E2E_TICK_SIGNER_KEYPAIR=$T/tick-signer.json \
    npx vitest run "$test_file" 2>&1 | tee "$T/vitest-$phase_name.out") && phase_ok=0 || phase_ok=$?
  # Each phase runs one file, and a file whose variables are missing skips itself and exits
  # zero. Without this the phase reports success having checked nothing, which is why the local
  # runner needed the same guard as the other two.
  assert_suite_ran "$T/vitest-$phase_name.out" "$test_file" || phase_ok=1
  kill $vpid 2>/dev/null || true
  return $phase_ok
}

rm -f $T/fresh-authority.json
solana-keygen new --no-bip39-passphrase -o $T/fresh-authority.json >/dev/null 2>&1 || exit 1
AUTH=$T/fresh-authority.json

failed=0
run_phase test/anchor-gateway.integration.test.ts || failed=1
run_phase test/engine-anchor.integration.test.ts || failed=1
run_phase test/engine-realtime.integration.test.ts || failed=1
restore || failed=1
if [ "$failed" = "0" ]; then
  echo "both chain phases passed"
else
  echo "chain phases FAILED" >&2
fi
exit $failed
