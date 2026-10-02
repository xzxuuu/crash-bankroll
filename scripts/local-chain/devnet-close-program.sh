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

# How much code the ProgramData account holds, or "absent" when there is no such account.
# Read through the size, never the chunk count: account.data is an array of base64 chunks, so its
# length is how many chunks there are and has nothing to do with the program. Two chunks of a
# large program read as "2", which looks more empty than any real empty program ever is.
programdata_bytes() {
  solana account "$PROGRAM_DATA" --url "$RPC_URL" --output json 2>/dev/null \
    | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
        try {
          const a = JSON.parse(d).account.data;
          const total = (Array.isArray(a) ? a : [a]).reduce((n,c)=>n+Buffer.from(c,"base64").length,0);
          process.stdout.write(String(total));
        } catch { process.stdout.write("absent"); }
      })'
}

# An account that is not there holds no code, which is the whole point of this check, and neither
# does one holding no more than the empty program. Reading either as "still holding code" turns a
# completed recovery into a refusal to act on it.
code_is_gone() {
  local remaining=$1 ceiling=$2
  [[ "$remaining" == "absent" || ( "$remaining" =~ ^[0-9]+$ && $remaining -le $ceiling ) ]]
}

# --pending reports what a program is holding and whether its recovery has landed, and stops.
# Re-running with --confirm against a program whose shrink already applied is safe but needlessly
# uploads an empty program again, which after a long wait for an epoch boundary is a confusing
# thing to watch happen for no reason.
if [[ "$CONFIRM" == "--pending" ]]; then
  EMPTY_SO_PENDING="$REPO/scripts/local-chain/empty-program/target/deploy/emptysb.so"
  if [[ -f "$EMPTY_SO_PENDING" ]]; then
    pending_ceiling=$(( $(wc -c < "$EMPTY_SO_PENDING" | tr -d ' ') + 45 ))
  else
    pending_ceiling=45
  fi
  probe=$(programdata_bytes)
  echo "programdata holds: $probe"
  if code_is_gone "$probe" "$pending_ceiling"; then
    echo "code is gone, so --confirm now only has the two closes left to run"
  else
    echo "code is still resident; an upgrade has to land at the epoch boundary first"
  fi
  exit 0
fi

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
# The loader will not accept a zero byte file as an upload, only as a result: it demands a
# valid ELF and answers an empty one with an ELF error, leaving the program untouched. So this
EMPTY_DIR="$REPO/scripts/local-chain/empty-program"
EMPTY_SO="$EMPTY_DIR/target/deploy/emptysb.so"
if [[ ! -f "$EMPTY_SO" ]]; then
  echo "building the empty program once"
  (cd "$EMPTY_DIR" && cargo-build-sbf >/dev/null) || {
    echo "could not build the empty program; nothing was attempted" >&2
    exit 1
  }
fi
# The account carries 45 bytes of loader metadata plus whatever ELF was uploaded, so after a
# successful shrink it is the empty program's size and not 45 or 77. Accepting only those two
# numbers is what made a completed empty read as a failure.
CEILING=$(( $(wc -c < "$EMPTY_SO" | tr -d ' ') + 45 ))

if code_is_gone "$(programdata_bytes)" "$CEILING"; then
  # The normal state for a rerun, and for any program whose shrink already released its rent.
  # Uploading again is not merely wasted effort: it asks the cluster to rewrite a program that no
  # longer exists, and that failed outright against an endpoint which would not answer
  # getSlotLeaders, which has nothing to do with recovering anything.
  echo "  the program is already empty, nothing to upload"
else
  echo "emptying $PROGRAM_DATA"
  # A zero byte upload is refused as a malformed ELF and empties nothing, so this deploys a real
  # program with no instructions. There is no skip-confirmation flag in this CLI and asking for
  # one stopped the first run dead at step one, so the deploy is waited on rather than assumed.
  solana program deploy "$EMPTY_SO" --program-id "$PROGRAM_ID" --url "$RPC_URL" \
    --keypair "$AUTHORITY" || {
    echo "could not empty the program; nothing further was attempted" >&2
    exit 1
  }
  emptied=false
  for wait_i in $(seq 1 30); do
    if code_is_gone "$(programdata_bytes)" "$CEILING"; then
      emptied=true; break
    fi
    sleep 2
  done
  if [[ "$emptied" != true ]]; then
    # Rare, and worth explaining rather than reporting as a broken recovery: the loader defers a
    # program upgrade to the next epoch, so a signed empty program is correct and simply not
    # resident yet, and waiting a minute for it is waiting for nothing.
    epoch_line=$(solana epoch-info --url "$RPC_URL" 2>/dev/null)
    current_slot=$(sed -n 's/^Slot: //p' <<< "$epoch_line")
    range=$(sed -n 's/^Epoch Slot Range: \[\([0-9]*\)\.\.\([0-9]*\))/\1 \2/p' <<< "$epoch_line")
    read -r range_start range_end <<< "$range"
    if [[ -n "${current_slot:-}" && -n "${range_end:-}" ]]; then
      remaining_slots=$(( range_end - current_slot ))
      echo >&2
      echo "the empty program is signed and waiting for the epoch to turn over" >&2
      echo "  epoch $range_start..$range_end, $remaining_slots slots from the boundary" >&2
      echo "  about $(( remaining_slots * 400 / 3600000 )) hours at a devnet slot of 400ms" >&2
      exit 1
    fi
    echo "the program is still holding code after waiting; not attempting to close it" >&2
    exit 1
  fi
  echo "  code emptied"
fi

solana program close "$PROGRAM_DATA" --url "$RPC_URL" --keypair "$AUTHORITY" \
  --bypass-warning 2>/dev/null || echo "  programdata already closed"
solana program close "$PROGRAM_ID" --url "$RPC_URL" --keypair "$AUTHORITY" \
  --bypass-warning || echo "  program close reported a problem"

echo
echo "after:"
solana balance "$PROGRAM_ID" --url "$RPC_URL" 2>/dev/null || echo "  program: closed"
solana balance "$PROGRAM_DATA" --url "$RPC_URL" 2>/dev/null || echo "  programdata: closed"
solana balance "$(solana-keygen pubkey "$AUTHORITY")" --url "$RPC_URL"
