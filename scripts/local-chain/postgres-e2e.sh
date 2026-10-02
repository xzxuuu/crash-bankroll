#!/bin/zsh
# Runs the postgres persistence tests against a real database, on a throwaway cluster of
# its own so it cannot disturb anything already running.
#
# The value of these tests is that postgres really executes the statements: whether the
# migration is accepted, whether a constraint refuses a bad write, whether a transaction
# really rolls back, whether two connections racing one bet produce one bet. A stubbed
# client can only show that the strings look right.
#
# brew install postgresql@16   # or point TEST_DATABASE_URL at a database you already have
# ./scripts/local-chain/postgres-e2e.sh
set -eu

SELF_DIR=${0:A:h}
ROOT_DIR=${SELF_DIR:h:h}
PG_BIN=${PG_BIN:-/opt/homebrew/opt/postgresql@16/bin}
PGDATA_DIR=${PGDATA_DIR:-$(mktemp -d -t crash-pg.XXXXXX)}
PG_PORT=${PG_PORT:-}
if [ -z "$PG_PORT" ]; then
  # A fixed port is not worth a mysterious failure, so ask the kernel for a free one and
  # wait for the server to be listening on it before connecting.
  PG_PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')
fi

cleanup() {
  if [ -n "${STARTED_PG:-}" ]; then
    "$PG_BIN/pg_ctl" -D "$PGDATA_DIR" -m immediate -w stop >/dev/null 2>&1 || true
  fi
  if [ "${KEEP_CLUSTER:-0}" != "1" ]; then
    rm -rf "$PGDATA_DIR"
  else
    echo "cluster kept at $PGDATA_DIR" >&2
  fi
}
trap cleanup EXIT

if [ ! -x "$PG_BIN/initdb" ]; then
  echo "no postgres at $PG_BIN; set PG_BIN, or run: brew install postgresql@16" >&2
  exit 1
fi

if [ -n "${TEST_DATABASE_URL:-}" ]; then
  # An existing database was handed to us, so it is the caller's to clean and the
  # integration test empties it. Worth saying out loud, because it is a real database.
  echo "running against the supplied TEST_DATABASE_URL" >&2
else
  echo "starting a throwaway postgres on port $PG_PORT" >&2
  initdb_out=$(initdb --locale=C -E UTF-8 -D "$PGDATA_DIR" 2>&1) || {
    echo "$initdb_out" >&2
    exit 1
  }
  # Durability is turned off deliberately. This cluster is thrown away, and a test suite
  # that fsyncs every commit spends its time proving the disk is fast.
  "$PG_BIN/pg_ctl" -D "$PGDATA_DIR" \
    -o "-p $PG_PORT -c listen_addresses=127.0.0.1 -c fsync=off -c full_page_writes=off -c synchronous_commit=off" \
    -l "$PGDATA_DIR/server.log" -w start >/dev/null || {
    cat "$PGDATA_DIR/server.log" >&2
    exit 1
  }
  STARTED_PG=1
  "$PG_BIN/createdb" -h 127.0.0.1 -p "$PG_PORT" crash_test
  for _ in $(seq 1 60); do
    "$PG_BIN/pg_isready" -h 127.0.0.1 -p "$PG_PORT" -q && break
    sleep 0.5
  done
  export TEST_DATABASE_URL="postgres://127.0.0.1:$PG_PORT/crash_test"
fi

cd "$ROOT_DIR"
source "$ROOT_DIR/scripts/local-chain/assert-suite-ran.sh"
POSTGRES_E2E=1 npx vitest run test/postgres-persistence.integration.test.ts --root apps/api 2>&1 | tee "$PGDATA_DIR/vitest.out"
assert_suite_ran "$PGDATA_DIR/vitest.out" the postgres suite || exit 1
