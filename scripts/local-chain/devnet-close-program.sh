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
# The loader will not accept a zero byte file as an upload, only as a result: it demands a
# valid ELF and answers an empty one with an ELF error, leaving the program untouched. So this
# deploys a real program with no instructions, which is what actually empties the code.
EMPTY_DIR="$REPO/scripts/local-chain/empty-program"
EMPTY_SO="$EMPTY_DIR/target/deploy/emptysb.so"
if [[ ! -f "$EMPTY_SO" ]]; then
  echo "building the empty program once"
  (cd "$EMPTY_DIR" && cargo-build-sbf >/dev/null) || {
    echo "could not build the empty program; nothing was attempted" >&2
    exit 1
  }
fi
# No skip-confirmation flag: it does not exist in this CLI, and asking for it stopped the
# first run dead at step one. The loop waits for the code to actually be gone instead of
# assuming the deploy landed, because closing ProgramData before that is refused by the
# loader and closing Program before ProgramData is refused too, and the failure would then
# look like a problem with the recovery rather than with the ordering.
EMPTY_ELF_BYTES=$(wc -c < "$EMPTY_SO" | tr -d ' ')
solana program deploy "$EMPTY_SO" --program-id "$PROGRAM_ID" --url "$RPC_URL" \
  --keypair "$AUTHORITY" || {
  echo "could not empty the program; nothing further was attempted" >&2
  exit 1
}
emptied=false
for wait_i in $(seq 1 30); do
  remaining=$(solana account "$PROGRAM_DATA" --url "$RPC_URL" --output json 2>/dev/null \
    | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
        try {
          const a = JSON.parse(d).account.data;
          // an array of base64 chunks, so its length is the chunk count and nothing to do with
          // how much code is still resident. Two chunks of a large program read as "2" and look
          // like a program that had emptied itself.
          const total = (Array.isArray(a) ? a : [a]).reduce((n,c)=>n+Buffer.from(c,"base64").length,0);
          process.stdout.write(String(total));
        } catch { process.stdout.write("absent"); }
      })')
  # An account that is not there holds no code, which is the state this whole check exists to
  # establish. Reading "absent" as "still holding code" is what stopped a run whose program had
  # already emptied successfully: the account was closed, the size could not be read, and the
  # refusal to guess kept the closes from happening on a program that was already empty.
  # The account carries 45 bytes of loader metadata plus whatever ELF was uploaded, so after
  # deploying the empty program it is that program's size and not 45 or 77. Treating those two
  # numbers as the only acceptable outcomes is what made a completed shrink read as a failure,
  # and it is why a run against an already emptied program refused to close it: the size was
  # correct and the check was wrong.
  local ceiling=$(( EMPTY_ELF_BYTES + 45 ))
  if [[ "$remaining" == "absent" || ( "$remaining" =~ ^[0-9]+$ && $remaining -le $ceiling ) ]]; then
    emptied=true; break
  fi
  sleep 2
done
if [[ "$emptied" != true ]]; then
  # This is almost never a failure. The loader defers a program upgrade to the next epoch
  # boundary, so a signed empty program is correct and simply not resident yet, and waiting a
  # minute for it is waiting for nothing. Say when it will land, because "not attempting to
  # close it" on its own reads as a broken script rather than as a program with a date on it.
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
    echo "  re-run this command after that; the code empties and the two closes then succeed" >&2
  else
    echo "the program is still holding code after waiting; not attempting to close it" >&2
  fi
  exit 1
fi
echo "  code emptied, nothing resident"
solana program close "$PROGRAM_DATA" --url "$RPC_URL" --keypair "$AUTHORITY" \
  --bypass-warning || echo "programdata close reported a problem; the program account may still hold data"
solana program close "$PROGRAM_ID" --url "$RPC_URL" --keypair "$AUTHORITY" \
  --bypass-warning || echo "program close reported a problem"

echo
echo "after:"
solana balance "$PROGRAM_ID" --url "$RPC_URL" 2>/dev/null || echo "  program: closed"
solana balance "$PROGRAM_DATA" --url "$RPC_URL" 2>/dev/null || echo "  programdata: closed"
solana balance "$(solana-keygen pubkey "$AUTHORITY")" --url "$RPC_URL"