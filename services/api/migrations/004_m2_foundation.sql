-- M2 institutional foundation: instrument master fields, content-addressed
-- bar sets, identity, server-side watchlists and saved workspaces.
-- Forward-only. Existing rows and migration history are preserved.

-- ---------------------------------------------------------------- instruments
ALTER TABLE instruments ADD COLUMN IF NOT EXISTS isin text;
ALTER TABLE instruments ADD COLUMN IF NOT EXISTS figi text;
ALTER TABLE instruments ADD COLUMN IF NOT EXISTS cusip text;
ALTER TABLE instruments ADD COLUMN IF NOT EXISTS country text;
ALTER TABLE instruments ADD COLUMN IF NOT EXISTS timezone text;
ALTER TABLE instruments ADD COLUMN IF NOT EXISTS trading_calendar text;
ALTER TABLE instruments ADD COLUMN IF NOT EXISTS instrument_type text;
ALTER TABLE instruments ADD COLUMN IF NOT EXISTS data_status text NOT NULL DEFAULT 'prototype_public';
ALTER TABLE instruments ADD COLUMN IF NOT EXISTS data_status_note text;
ALTER TABLE instruments ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE instruments DROP CONSTRAINT IF EXISTS instruments_data_status_check;
ALTER TABLE instruments ADD CONSTRAINT instruments_data_status_check
    CHECK (data_status IN ('prototype_public', 'licensed', 'delayed_licensed', 'unavailable'));

CREATE INDEX IF NOT EXISTS instruments_isin_idx ON instruments (isin) WHERE isin IS NOT NULL;
CREATE INDEX IF NOT EXISTS instruments_figi_idx ON instruments (figi) WHERE figi IS NOT NULL;
CREATE INDEX IF NOT EXISTS instruments_country_idx ON instruments (country) WHERE country IS NOT NULL;

-- ---------------------------------------------------------------- bar sets
-- SHA-256 over the canonical bar payload. Null for pre-M2 rows, which are kept
-- untouched; every new fetch is content-addressed.
ALTER TABLE bar_sets ADD COLUMN IF NOT EXISTS content_hash text;
CREATE INDEX IF NOT EXISTS bar_sets_content_hash_idx
    ON bar_sets (content_hash) WHERE content_hash IS NOT NULL;

-- -------------------------------------------------------------------- users
CREATE TABLE IF NOT EXISTS users (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email         text NOT NULL,
    display_name  text NOT NULL,
    password_hash text NOT NULL,
    role          text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
    is_active     boolean NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique_idx ON users (lower(email));

-- Opaque session tokens are stored as SHA-256 hashes; the raw token only ever
-- exists in the client cookie.
CREATE TABLE IF NOT EXISTS sessions (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash   text NOT NULL UNIQUE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz NOT NULL,
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    user_agent   text,
    revoked_at   timestamptz
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions (expires_at);

-- --------------------------------------------------------------- watchlists
CREATE TABLE IF NOT EXISTS watchlists (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       text NOT NULL,
    is_default boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS watchlists_user_idx ON watchlists (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS watchlists_one_default_idx
    ON watchlists (user_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS watchlist_items (
    watchlist_id uuid NOT NULL REFERENCES watchlists(id) ON DELETE CASCADE,
    symbol       text NOT NULL,
    position     integer NOT NULL DEFAULT 0,
    added_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (watchlist_id, symbol)
);

-- ---------------------------------------------------------- saved workspaces
CREATE TABLE IF NOT EXISTS saved_workspaces (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       text NOT NULL,
    layout     jsonb NOT NULL DEFAULT '{}'::jsonb,
    is_default boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saved_workspaces_user_idx ON saved_workspaces (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS saved_workspaces_one_default_idx
    ON saved_workspaces (user_id) WHERE is_default;
