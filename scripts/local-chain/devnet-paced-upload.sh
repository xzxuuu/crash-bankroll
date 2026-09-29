#!/bin/zsh
# Uploads a program to a public cluster that rate limits the bulk of the write.
#
# solana's own deploy writes the binary into a rent exempt buffer and then moves
# it into the programdata account. On a rate limited endpoint the buffer write
# exhausts the client's retry budget, but the write itself has usually completed
# by then, so the last step can be finished from the buffer. The buffer's signer
# is only printed once, at creation, and solana-keygen can only read a phrase from
# a terminal, so it is recovered through expect.
#
# SKIP_FEATURE_VERIFY=1  skip the whole binary feature upload, which size capped
#                         endpoints reject with 413 before any chunk is written
# KEEP_BUFFER=1          leave the buffer behind on failure instead of closing it
set -uo pipefail
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"

REPO=${CHAIN_E2E_REPO:-$(cd ${0:A:h}/../.. && pwd)}
T=${CHAIN_E2E_WORKDIR:-$REPO/.chain-work}
PROGRAM_ID=${DEVNET_PROGRAM_ID:?DEVNET_PROGRAM_ID is required}
# An initial deployment needs the program id keypair; an upgrade only needs the
# address, because the account already exists.
PROGRAM_ID_KEYPAIR=${DEVNET_PROGRAM_ID_KEYPAIR:-}
DEPLOY_KEYPAIR=${DEVNET_DEPLOY_KEYPAIR:?DEVNET_DEPLOY_KEYPAIR is required}
BINARY=${PROGRAM_BINARY:-$REPO/target/deploy/crash_bankroll.so}
UPLOAD_LOG=$T/upload.log
PHRASE_FILE=$T/buffer-phrase.txt
SIGNER_FILE=$T/buffer-signer.json

set -a
[ -f "$T/devnet-rpc.env" ] && source $T/devnet-rpc.env
set +a
RPC=${DEVNET_RPC_URL:?DEVNET_RPC_URL is required}

cd $REPO
mkdir -p "$T"
if ! command -v expect > /dev/null 2>&1; then
  echo "expect is required to read the buffer seed phrase from a terminal" >&2
  exit 2
fi
rm -f "$SIGNER_FILE" "$PHRASE_FILE"

publish() {
  if [ "$1" = "yes" ]; then
    echo "  (with --skip-feature-verify)"
  fi
}

echo "uploading $BINARY to $PROGRAM_ID"
echo "  $(stat -f%z "$BINARY") bytes"
[ "${SKIP_FEATURE_VERIFY:-0}" = "1" ] && publish yes

program_id_arg=(--program-id "$PROGRAM_ID")
[ -n "$PROGRAM_ID_KEYPAIR" ] && program_id_arg=(--program-id "$PROGRAM_ID_KEYPAIR")

solana -u "$RPC" program deploy \
  --keypair "$DEPLOY_KEYPAIR" \
  "${program_id_arg[@]}" \
  --upgrade-authority "$DEPLOY_KEYPAIR" \
  --use-rpc \
  --commitment confirmed \
  ${SKIP_FEATURE_VERIFY:+--skip-feature-verify} \
  "$BINARY" > $UPLOAD_LOG 2>&1
STATUS=$?

if [ $STATUS = "0" ]; then
  tail -2 $UPLOAD_LOG
  echo "uploaded in one attempt"
  exit 0
fi

BUFFER=$(sed -n 's/^solana program close \([A-Za-z0-9]*\)$/\1/p' $UPLOAD_LOG | tail -1)
PHRASE=$(grep -aA 3 "seed phrase" $UPLOAD_LOG | sed -n '3p')
# tr removes the padding zsh keeps around command substitution output
PHRASE_WORDS=$(printf '%s' "$PHRASE" | wc -w | tr -d ' ')
if [ -z "$BUFFER" ] || [ "$PHRASE_WORDS" != "12" ]; then
  echo "the upload failed before it allocated a resumable buffer:" >&2
  tail -3 $UPLOAD_LOG >&2
  exit 1
fi

echo "the bulk write stopped early at buffer $BUFFER; finishing from it"
printf '%s\n' "$PHRASE" > $PHRASE_FILE

# solana-keygen recover only reads a phrase from a terminal
expect -c "
set timeout 60
spawn solana-keygen recover --skip-seed-phrase-validation --force -o $SIGNER_FILE
expect \"seed phrase:\"
send \"$PHRASE\\r\"
expect -re {passphrase|Passphrase}
send \"\r\"
expect -re {Continue\\?}
send \"y\\r\"
expect eof
" > /dev/null 2>&1
chmod 600 "$SIGNER_FILE" 2>/dev/null

RECOVERED=$(solana-keygen pubkey "$SIGNER_FILE" 2>/dev/null)
if [ "$RECOVERED" != "$BUFFER" ]; then
  echo "recovered signer $RECOVERED does not match the buffer $BUFFER" >&2
  exit 1
fi
echo "  recovered the buffer signer and it matches"

# The bulk write above is what the rate limit interrupts, and it can leave the
# buffer the right length but with chunks missing, which the loader only reports
# much later as a relocation error. write-buffer resumes from the buffer's current
# length, so calling it repeatedly makes real progress instead of restarting.
TARGET=$(( $(stat -f%z "$BINARY") + 37 ))
buffer_length() {
  solana -u "$RPC" account "$BUFFER" 2>/dev/null |
    sed -n 's/^Length: \([0-9]*\).*/\1/p'
}
LENGTH=$(buffer_length)
echo "  buffer holds ${LENGTH:-0} of $TARGET bytes, finishing the write in steps"
for step in $(seq 1 ${WRITE_STEPS:-12}); do
  if [ "${LENGTH:-0}" -ge "$TARGET" ]; then
    echo "  buffer is full after $((step - 1)) steps"
    break
  fi
  solana -u "$RPC" program write-buffer "$BINARY" \
    --buffer "$SIGNER_FILE" \
    --keypair "$DEPLOY_KEYPAIR" \
    --url "$RPC" >> $UPLOAD_LOG 2>&1
  LENGTH=$(buffer_length)
  echo "  step $step: ${LENGTH:-0} of $TARGET bytes"
  sleep ${WRITE_STEP_SLEEP:-5}
done
if [ "${LENGTH:-0}" -lt "$TARGET" ]; then
  echo "the buffer never reached full length; last length ${LENGTH:-0}" >&2
  [ "${KEEP_BUFFER:-0}" = "1" ] || solana -u "$RPC" program close "$BUFFER" --keypair "$DEPLOY_KEYPAIR" >/dev/null 2>&1
  exit 1
fi

# A rate limited bulk write can leave the buffer the right length with chunks missing, and
# the loader only reports that as a relocation error once the program is already being
# deployed. Comparing the bytes first turns an opaque loader failure into a diagnosable
# one, and stops a corrupt buffer from being deployed at all.
verify_buffer() {
  local dump=$T/buffer-dump.so
  rm -f "$dump"
  if ! solana -u "$RPC" program dump "$BUFFER" "$dump" > /dev/null 2>&1; then
    echo "  could not read the buffer back to compare it" >&2
    return 1
  fi
  if cmp -s "$dump" "$BINARY"; then
    echo "  the buffer matches the binary byte for byte"
    return 0
  fi
  local offset
  # macOS reports "char N" and GNU reports "byte N", and either may instead report an EOF
  # when the lengths differ, so all three are handled
  offset=$(cmp "$dump" "$BINARY" 2>&1 |
    sed -n '1s/.*[bc]har \([0-9][0-9]*\).*/\1/p; 1s/.*byte \([0-9][0-9]*\).*/\1/p')
  echo "  the buffer is the right length but its bytes differ at offset ${offset:-unknown}" >&2
  return 1
}

if ! verify_buffer; then
  # write-buffer has no offset, so a hole cannot be patched in place. The buffer is
  # reclaimed and a fresh attempt writes it again from the start.
  echo "the buffer is incomplete; reclaiming it so a fresh upload can start clean" >&2
  [ "${KEEP_BUFFER:-0}" = "1" ] || solana -u "$RPC" program close "$BUFFER" --keypair "$DEPLOY_KEYPAIR" > /dev/null 2>&1
  exit 3
fi

solana -u "$RPC" program deploy \
  --buffer "$SIGNER_FILE" \
  --keypair "$DEPLOY_KEYPAIR" \
  --program-id "$PROGRAM_ID" \
  --upgrade-authority "$DEPLOY_KEYPAIR" \
  --use-rpc \
  --commitment confirmed \
  ${SKIP_FEATURE_VERIFY:+--skip-feature-verify} \
  >> $UPLOAD_LOG 2>&1
STATUS=$?

if [ $STATUS = "0" ]; then
  echo "uploaded from the buffer"
  exit 0
fi

echo "the final step still failed:" >&2
tail -3 $UPLOAD_LOG >&2
if [ "${KEEP_BUFFER:-0}" = "1" ]; then
  echo "buffer $BUFFER kept" >&2
else
  echo "reclaiming buffer $BUFFER" >&2
  solana -u "$RPC" program close "$BUFFER" --keypair "$DEPLOY_KEYPAIR" 2>&1 | tail -1 >&2
fi
exit 1
