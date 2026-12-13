-- Klurien Terminal — initial schema (forward-only migration).
-- Works on plain PostgreSQL 16+ and on TimescaleDB (hypertable is created when
-- the extension is present).

CREATE TABLE IF NOT EXISTS instruments (
    symbol           text PRIMARY KEY,
    name             text NOT NULL,
    asset_class      text NOT NULL CHECK (asset_class IN
                        ('equity', 'etf', 'index', 'fx', 'commodity', 'crypto', 'fixed_income', 'derivative')),
    exchange         text,
    currency         text NOT NULL DEFAULT 'USD',
    units            text NOT NULL DEFAULT 'price',
    provider         text NOT NULL DEFAULT 'yahoo',
    provider_symbol  text NOT NULL,
    active           boolean NOT NULL DEFAULT true,
    sort_order       integer NOT NULL DEFAULT 100,
    created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS instruments_asset_class_idx ON instruments (asset_class);
CREATE INDEX IF NOT EXISTS instruments_name_idx ON instruments (lower(name));

-- One row per provider fetch. This is the provenance record for a bar series.
-- Bars are never silently overwritten: a refresh creates a new bar_set.
CREATE TABLE IF NOT EXISTS bar_sets (
    id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    symbol             text NOT NULL,
    interval           text NOT NULL,
    range              text NOT NULL,
    provider           text NOT NULL,
    retrieved_at       timestamptz NOT NULL,
    observation_start  timestamptz NOT NULL,
    observation_end    timestamptz NOT NULL,
    row_count          integer NOT NULL,
    meta               jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS bar_sets_lookup_idx
    ON bar_sets (symbol, interval, range, retrieved_at DESC);

CREATE TABLE IF NOT EXISTS price_bars (
    set_id     bigint NOT NULL REFERENCES bar_sets(id) ON DELETE CASCADE,
    ts         timestamptz NOT NULL,
    open       numeric(20, 8) NOT NULL,
    high       numeric(20, 8) NOT NULL,
    low        numeric(20, 8) NOT NULL,
    close      numeric(20, 8) NOT NULL,
    adj_close  numeric(20, 8),
    volume     numeric(28, 8),
    PRIMARY KEY (set_id, ts)
);

CREATE INDEX IF NOT EXISTS price_bars_set_ts_idx ON price_bars (set_id, ts);

-- Operational log for every outbound provider call. Failures are first-class data.
CREATE TABLE IF NOT EXISTS provider_fetches (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider     text NOT NULL,
    dataset      text NOT NULL,
    symbol       text,
    status       text NOT NULL CHECK (status IN ('ok', 'error')),
    latency_ms   integer,
    error_code   text,
    error_detail text,
    requested_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS provider_fetches_recent_idx ON provider_fetches (requested_at DESC);

DO $klurien$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
        PERFORM create_hypertable('price_bars', 'ts', if_not_exists => TRUE, migrate_data => TRUE);
    END IF;
END
$klurien$;
