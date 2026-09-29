-- No BEGIN or COMMIT here. The migration is run inside a transaction the driver owns, so
-- the schema either lands whole or not at all, and the statements are free to run on a
-- pooled connection. A migration that opened its own transaction would be refused by
-- postgres.js on any pool larger than one connection, which is the default.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rounds (
  round_id BIGINT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('waiting', 'countdown', 'active', 'crashed', 'settled')),
  commitment TEXT NOT NULL,
  client_commitment TEXT NOT NULL,
  client_seed TEXT NOT NULL,
  revealed_seed TEXT,
  house_edge_bps INTEGER NOT NULL CHECK (house_edge_bps BETWEEN 1 AND 2000),
  crash_multiplier BIGINT,
  start_at TIMESTAMPTZ,
  crash_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  total_wagered BIGINT NOT NULL DEFAULT 0 CHECK (total_wagered >= 0),
  total_payout BIGINT NOT NULL DEFAULT 0 CHECK (total_payout >= 0),
  total_bets INTEGER NOT NULL DEFAULT 0 CHECK (total_bets >= 0)
);

CREATE TABLE IF NOT EXISTS bets (
  id TEXT PRIMARY KEY,
  round_id BIGINT NOT NULL REFERENCES rounds(round_id),
  player TEXT NOT NULL,
  player_label TEXT NOT NULL,
  amount BIGINT NOT NULL CHECK (amount > 0),
  auto_cashout BIGINT,
  reserved_profit BIGINT,
  cashed_out_multiplier BIGINT,
  payout BIGINT,
  claimed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT bets_round_player_unique UNIQUE (round_id, player),
  CONSTRAINT bets_settlement_identity_unique UNIQUE (id, round_id, player, amount)
);

CREATE TABLE IF NOT EXISTS settlements (
  id TEXT PRIMARY KEY,
  bet_id TEXT NOT NULL UNIQUE,
  round_id BIGINT NOT NULL REFERENCES rounds(round_id),
  player TEXT NOT NULL,
  multiplier BIGINT NOT NULL CHECK (multiplier >= 100),
  amount BIGINT NOT NULL CHECK (amount > 0),
  payout BIGINT NOT NULL CHECK (payout >= 0),
  transaction_id TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT settlements_bet_consistency_fk
    FOREIGN KEY (bet_id, round_id, player, amount)
    REFERENCES bets(id, round_id, player, amount)
);

CREATE TABLE IF NOT EXISTS bankroll_snapshots (
  id TEXT PRIMARY KEY,
  total_sol_staked BIGINT NOT NULL DEFAULT 0 CHECK (total_sol_staked >= 0),
  lp_supply BIGINT NOT NULL DEFAULT 0 CHECK (lp_supply >= 0),
  exchange_rate NUMERIC(30, 12) NOT NULL DEFAULT 1 CHECK (exchange_rate > 0),
  active_profit_reserve BIGINT NOT NULL DEFAULT 0 CHECK (active_profit_reserve >= 0),
  queued_withdrawals BIGINT NOT NULL DEFAULT 0 CHECK (queued_withdrawals >= 0),
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_chain_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::JSONB,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE rounds ADD COLUMN IF NOT EXISTS client_commitment TEXT;
ALTER TABLE bets ADD COLUMN IF NOT EXISTS auto_cashout BIGINT;
ALTER TABLE bets ADD COLUMN IF NOT EXISTS reserved_profit BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'bets_round_player_unique'
  ) THEN
    ALTER TABLE bets ADD CONSTRAINT bets_round_player_unique UNIQUE (round_id, player);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'bets_settlement_identity_unique'
  ) THEN
    ALTER TABLE bets ADD CONSTRAINT bets_settlement_identity_unique UNIQUE (id, round_id, player, amount);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'settlements_bet_consistency_fk'
  ) THEN
    ALTER TABLE settlements ADD CONSTRAINT settlements_bet_consistency_fk
      FOREIGN KEY (bet_id, round_id, player, amount)
      REFERENCES bets(id, round_id, player, amount);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS bets_round_player_unique_idx
  ON bets(round_id, player);
CREATE UNIQUE INDEX IF NOT EXISTS settlements_transaction_id_unique_idx
  ON settlements(transaction_id)
  WHERE transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS rounds_status_idx ON rounds(status);
CREATE INDEX IF NOT EXISTS rounds_created_at_idx ON rounds(created_at DESC);
CREATE INDEX IF NOT EXISTS bets_round_created_idx ON bets(round_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bets_player_idx ON bets(player);
CREATE INDEX IF NOT EXISTS settlements_round_idx ON settlements(round_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bankroll_created_idx ON bankroll_snapshots(created_at DESC);
CREATE INDEX IF NOT EXISTS processed_events_created_idx ON processed_chain_events(processed_at DESC);

INSERT INTO schema_migrations (version)
VALUES (1)
ON CONFLICT (version) DO NOTHING;

