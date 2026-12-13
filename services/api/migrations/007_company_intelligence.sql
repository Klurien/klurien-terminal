-- M3 increment 1: SEC EDGAR company intelligence.
-- Reference data and immutable XBRL snapshots. Values are never derived or
-- filled in; statements are normalised from the stored SEC payload.

CREATE TABLE IF NOT EXISTS company_profiles (
    symbol                  text PRIMARY KEY,
    cik                     text NOT NULL,
    name                    text NOT NULL,
    tickers                 text[] NOT NULL DEFAULT '{}',
    exchanges               text[] NOT NULL DEFAULT '{}',
    sic                     text,
    sic_description         text,
    state_of_incorporation  text,
    fiscal_year_end         text,
    category                text,
    entity_type             text,
    website                 text,
    source_url              text NOT NULL,
    retrieved_at            timestamptz NOT NULL,
    updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS company_profiles_cik_idx ON company_profiles (cik);

CREATE TABLE IF NOT EXISTS company_filings (
    accession_number text PRIMARY KEY,
    cik              text NOT NULL,
    symbol           text,
    form             text NOT NULL,
    filed_date       date NOT NULL,
    report_date      date,
    primary_document text,
    description      text,
    source_url       text NOT NULL,
    retrieved_at     timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS company_filings_cik_idx
    ON company_filings (cik, filed_date DESC);
CREATE INDEX IF NOT EXISTS company_filings_symbol_idx
    ON company_filings (symbol, filed_date DESC);

CREATE TABLE IF NOT EXISTS company_fact_snapshots (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    cik          text NOT NULL,
    symbol       text,
    retrieved_at timestamptz NOT NULL,
    content_hash text NOT NULL,
    source_url   text NOT NULL,
    payload      jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS company_fact_snapshots_cik_idx
    ON company_fact_snapshots (cik, retrieved_at DESC);
CREATE INDEX IF NOT EXISTS company_fact_snapshots_hash_idx
    ON company_fact_snapshots (content_hash);
