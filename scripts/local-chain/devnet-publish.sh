#!/bin/zsh
# Publishes the program to a cluster under a program id other than production.
#
# The program checks at runtime that the id it is executing as is the one compiled into
# it, so a binary built for the production id cannot be used at any other address and
# every instruction fails with DeclaredProgramIdMismatch. Publishing therefore means
# building for the target id, and the production lib.rs and IDL have to be put back
# afterwards, or the tree is left declaring an id that is not the one it ships.
#
# The upload itself is handled by devnet-paced-upload.sh, which is the part that has to
# cope with an endpoint that drops chunks of a bulk write.
#
# DEVNET_PROGRAM_ID        required, the address to publish under
# DEVNET_PROGRAM_ID_KEYPAIR required for a first deployment, absent for an upgrade
# DEVNET_DEPLOY_KEYPAIR    required, holds the upgrade authority
set -uo pipefail
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"

REPO=${CHAIN_E2E_REPO:-$(cd ${0:A:h}/../.. && pwd)}
T=${CHAIN_E2E_WORKDIR:-$REPO/.chain-work}
PROGRAM_ID=${DEVNET_PROGRAM_ID:?DEVNET_PROGRAM_ID is required}
DEPLOY_KEYPAIR=${DEVNET_DEPLOY_KEYPAIR:?DEVNET_DEPLOY_KEYPAIR is required}
PROD_ID=73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ
LIB=$REPO/programs/crash-bankroll/src/lib.rs
IDL=$REPO/programs/crash-bankroll/idl/crash_bankroll.json
cd $REPO
mkdir -p "$T"

if ! grep -q "declare_id!(\"$PROD_ID\")" $LIB; then
  echo "refusing to publish: lib.rs is not on the production program id" >&2
  echo "restore it first, or a previous run was interrupted" >&2
  exit 1
fi
cp $LIB $T/lib.rs.publish.bak
cp $IDL $T/idl.json.publish.bak

restore() {
  cd $REPO
  cp $T/lib.rs.publish.bak $LIB
  cp $T/idl.json.publish.bak $IDL
  anchor build --skip-lint > /dev/null 2>&1
  anchor idl build --skip-lint -p crash-bankroll -o $IDL > /dev/null 2>&1
  if ! grep -q "declare_id!(\"$PROD_ID\")" $LIB; then
    echo "RESTORE FAILED: lib.rs is not back on the production program id" >&2
    return 1
  fi
  if ! node scripts/verify-idl.mjs > /dev/null 2>&1; then
    echo "RESTORE FAILED: the IDL does not match the rebuilt program" >&2
    return 1
  fi
  return 0
}
trap 'restore || echo "the production program id was not restored" >&2' EXIT INT TERM

echo "building for $PROGRAM_ID"
python3 - "$LIB" "$PROD_ID" "$PROGRAM_ID" <<'PY'
import pathlib, sys
lib, prod, target = sys.argv[1], sys.argv[2], sys.argv[3]
p = pathlib.Path(lib)
s = p.read_text()
assert f'declare_id!("{prod}");' in s, "lib.rs is not on the production program id"
p.write_text(s.replace(f'declare_id!("{prod}");', f'declare_id!("{target}");', 1))
PY
anchor build --skip-lint > /dev/null 2>&1 || { echo "the build failed" >&2; exit 1; }
anchor idl build --skip-lint -p crash-bankroll -o $IDL > /dev/null 2>&1 || {
  echo "the idl build failed" >&2
  exit 1
}
node scripts/verify-idl.mjs > /dev/null 2>&1 || { echo "the idl does not match the build" >&2; exit 1; }
echo "  built and the idl agrees"

DEVNET_PROGRAM_ID=$PROGRAM_ID \
DEVNET_PROGRAM_ID_KEYPAIR=${DEVNET_PROGRAM_ID_KEYPAIR:-} \
DEVNET_DEPLOY_KEYPAIR=$DEPLOY_KEYPAIR \
"$REPO/scripts/local-chain/devnet-paced-upload.sh"
STATUS=$?

restore || exit 1
trap - EXIT INT TERM
if [ $STATUS = "0" ]; then
  echo "published $PROGRAM_ID and the production program id is back in the tree"
else
  echo "the upload did not finish; the production program id is back in the tree" >&2
fi
exit $STATUS
