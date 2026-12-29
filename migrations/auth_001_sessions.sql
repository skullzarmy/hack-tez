-- Auth sessions table (Neon Postgres)
-- Every issued JWT gets a row keyed by `sid` for revocation and 90-day refresh grace.

CREATE TABLE IF NOT EXISTS auth_sessions (
  sid           TEXT PRIMARY KEY,
  address       TEXT NOT NULL,
  v             INTEGER NOT NULL,
  kid           TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  exp_at        TIMESTAMPTZ NOT NULL,
  ip            TEXT,
  user_agent    TEXT,
  revoked_at    TIMESTAMPTZ,
  revoked_by    TEXT,
  revoke_reason TEXT
);

CREATE INDEX IF NOT EXISTS auth_sessions_address_idx ON auth_sessions (address);
CREATE INDEX IF NOT EXISTS auth_sessions_exp_idx ON auth_sessions (exp_at);
CREATE INDEX IF NOT EXISTS auth_sessions_active_idx
  ON auth_sessions (address) WHERE revoked_at IS NULL;
