-- Admin-assigned badges schema (Neon Postgres)
--
-- Badges are keyed strictly by wallet_address (NOT domain name and NOT TED
-- profile data). Transfers automatically follow the wallet, and a wallet can
-- receive badges before claiming a hack.tez name. Repeat awards of the same
-- badge and tied winners are both supported.
--
-- Awards are fully mutable: admins can edit fields, revoke/restore, or delete
-- entries. Every mutation is recorded in badge_audit_log.

CREATE TABLE IF NOT EXISTS badge_definitions (
  slug          TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  short_name    TEXT NOT NULL,
  event_slug    TEXT,
  event_name    TEXT,
  issuer        TEXT NOT NULL DEFAULT 'hack.tez',
  issuer_url    TEXT,
  description   TEXT NOT NULL DEFAULT '',
  icon          TEXT NOT NULL DEFAULT 'star',
  accent_color  TEXT NOT NULL DEFAULT '#00ffc8',
  artwork_key   TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 100,
  created_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS badge_awards (
  id              TEXT PRIMARY KEY,
  badge_slug      TEXT NOT NULL REFERENCES badge_definitions(slug) ON UPDATE CASCADE,
  wallet_address  TEXT NOT NULL,
  awarded_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note            TEXT,
  work_title      TEXT,
  work_url        TEXT,
  awarded_by      TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at      TIMESTAMPTZ,
  revoked_by      TEXT,
  revoke_reason   TEXT
);

CREATE TABLE IF NOT EXISTS badge_audit_log (
  id          SERIAL PRIMARY KEY,
  action      TEXT NOT NULL,
  target      TEXT NOT NULL,
  actor       TEXT NOT NULL,
  details     JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_badge_definitions_event
  ON badge_definitions(event_slug, sort_order ASC);
CREATE INDEX IF NOT EXISTS idx_badge_awards_wallet_active
  ON badge_awards(wallet_address) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_badge_awards_slug_active
  ON badge_awards(badge_slug) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_badge_audit_created
  ON badge_audit_log(created_at DESC);

-- Seed initial Genuary 2027 badges (Aleatory)
INSERT INTO badge_definitions (
  slug, name, short_name, event_slug, event_name, issuer, issuer_url,
  description, icon, accent_color, sort_order, created_by
) VALUES
  (
    'genuary-2027-grand-honor',
    'Genuary Honors 2027: Grand Honor',
    'Grand Honor ''27',
    'genuary-2027',
    'Genuary 2027',
    'Aleatory',
    'https://aleatory.art',
    'Awarded to the grand prize winner of Genuary 2027 on Aleatory.',
    'grand-honor',
    '#ffd166',
    10,
    'system'
  ),
  (
    'genuary-2027-weekly-honor',
    'Genuary Honors 2027: Weekly Honor',
    'Weekly Honor ''27',
    'genuary-2027',
    'Genuary 2027',
    'Aleatory',
    'https://aleatory.art',
    'Awarded to weekly jury winners during Genuary 2027 on Aleatory.',
    'weekly-honor',
    '#00ffc8',
    20,
    'system'
  ),
  (
    'collectors-cup-2027',
    'Collector''s Cup 2027',
    'Collector''s Cup ''27',
    'genuary-2027',
    'Genuary 2027',
    'Aleatory',
    'https://aleatory.art',
    'Awarded to the winner of the Collector''s Cup during Genuary 2027 on Aleatory.',
    'collectors-cup',
    '#d4a5ff',
    30,
    'system'
  )
ON CONFLICT (slug) DO NOTHING;
