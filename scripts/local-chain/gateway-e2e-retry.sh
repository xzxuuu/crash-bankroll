#!/bin/zsh
# Retries the chain harness when another project's broad pkill reaps our validator.
SELF_DIR=${0:A:h}
for attempt in 1 2 3 4; do
  "$SELF_DIR/gateway-e2e.sh"
  rc=$?
  if [ $rc -eq 0 ]; then
    exit 0
  fi
  if [ $rc -ne 75 ]; then
    exit $rc
  fi
  echo "attempt $attempt lost the validator; waiting for a quiet window before retry $((attempt + 1))" >&2
  for wait_i in $(seq 1 60); do
    if ! pgrep -f "solana-test-validator" >/dev/null 2>&1; then
      break
    fi
    [ $((wait_i % 6)) -eq 0 ] && echo "waiting for other validators to stop ($((wait_i * 10))s)" >&2
    sleep 10
  done
done
echo "gave up after 4 attempts; another project keeps killing local validators" >&2
exit 1
