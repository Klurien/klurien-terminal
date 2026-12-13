# 05 — Database schema

PostgreSQL 18, forward-only SQL migrations in `services/api/migrations/`,
tracked in `schema_migrations` and applied under a PostgreSQL advisory lock.

```
instruments 1──* (symbol, logical reference only)
bar_sets    1──* price_bars        (ON DELETE CASCADE)
provider_fetches                   (operational log, no FK)
```

## `instruments`

Curated catalog. Also the local search source.

| Column | Type | Notes |
| --- | --- | --- |
| `symbol` | text PK | Canonical Klurien symbol (e.g. `AAPL`, `^GSPC`, `EURUSD=X`). |
| `name` | text NOT NULL | Display name. |
| `asset_class` | text NOT NULL | CHECK: equity, etf, index, fx, commodity, crypto, fixed_income, derivative. |
| `exchange` | text | MIC-like short name (NASDAQ, CBOE, FX, COMEX…). |
| `currency` | text NOT NULL | Quote currency of the instrument. |
| `units` | text NOT NULL | `price`, `exchange_rate`, `index_points`, `percent`. |
| `provider` | text NOT NULL | Routing hint; `multi` means the API decides per asset class. |
| `provider_symbol` | text NOT NULL | Upstream symbol for the hint provider. |
| `active` | boolean NOT NULL | Inactive rows stay for history (e.g. deactivated futures). |
| `sort_order` | integer NOT NULL | Curated ordering. |
| `created_at` | timestamptz NOT NULL | Default `now()`. |

Indexes: `asset_class`, `lower(name)`.

## `bar_sets`

One row per provider fetch of a bar series. Append-only: a refresh inserts a new
set rather than updating the old one.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint identity PK | |
| `symbol` | text NOT NULL | Canonical symbol. |
| `interval` | text NOT NULL | `1d`, `1wk`, `1mo`, `1h`, `15m`, `5m`. |
| `range` | text NOT NULL | Requested range (`1mo`, `3mo`, `1y`, `1d`, `5d`…). |
| `provider` | text NOT NULL | Adapter that produced the bars. |
| `retrieved_at` | timestamptz NOT NULL | Provider fetch time. |
| `observation_start` / `observation_end` | timestamptz NOT NULL | Span of returned bars. |
| `row_count` | integer NOT NULL | Rows stored; a mismatch with `price_bars` degrades the cached response. |
| `meta` | jsonb NOT NULL | Full provenance envelope metadata. |

Index: `(symbol, interval, range, retrieved_at DESC)` for the cache lookup.

## `price_bars`

| Column | Type | Notes |
| --- | --- | --- |
| `set_id` | bigint PK/FK | References `bar_sets(id)` ON DELETE CASCADE. |
| `ts` | timestamptz PK | Bar timestamp (UTC midnight for daily bars). |
| `open` / `high` / `low` / `close` | numeric(20,8) NOT NULL | Provider values. |
| `adj_close` | numeric(20,8) | When the provider supplies it. |
| `volume` | numeric(28,8) | When the provider supplies it. |

Primary key `(set_id, ts)`; index `(set_id, ts)`.

On TimescaleDB installations migration 001 converts `price_bars` into a
hypertable on `ts` (`create_hypertable(..., migrate_data => TRUE)`); on plain
PostgreSQL it remains a normal table. The API behaves identically either way.

## `provider_fetches`

Operational provenance for every outbound provider call.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint identity PK | |
| `provider` | text NOT NULL | Adapter id. |
| `dataset` | text NOT NULL | `market.ohlcv`, `market.quote`, … |
| `symbol` | text | Requested symbol. |
| `status` | text NOT NULL | CHECK `ok` / `error`. |
| `latency_ms` | integer | Wall-clock latency. |
| `error_code` / `error_detail` | text | Structured failure reason. |
| `requested_at` | timestamptz NOT NULL | Default `now()`. |

Index: `requested_at DESC`.

## Migrations

| Version | Purpose |
| --- | --- |
| `001_init` | Tables, indexes and the conditional Timescale hypertable. |
| `002_deactivate_derivatives` | Deactivates `ES=F`/`NQ=F` until a derivatives feed exists. |
| `003_instrument_provider_default` | Changes the catalog provider default to `multi` (routing is decided per asset class). |

## Deliberately deferred

- Users, sessions, roles, permissions (M5).
- Watchlists and preferences in the database (M1 keeps them in `localStorage`).
- Economic series, company fundamentals, filings, news (M2).
- Portfolio, orders, backtests (M3).
- Embeddings and AI research artifacts (M4).
