# 05 — Database schema

PostgreSQL 18, forward-only SQL migrations in `services/api/migrations/`,
tracked in `schema_migrations` and applied under a PostgreSQL advisory lock.

```
users 1──* sessions
users 1──* watchlists 1──* watchlist_items
users 1──* saved_workspaces

instruments                        (reference data)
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
| `isin`, `figi`, `cusip` | text, nullable | M2 identity fields. Only populated from a verified source; currently `null`. |
| `country`, `timezone`, `trading_calendar` | text, nullable | Venue metadata (e.g. `US`, `America/New_York`, `XNYS`). |
| `instrument_type` | text, nullable | e.g. `EQUITY`, `ETF`, `INDEX`, `FUTURE`, `YIELD_INDEX`. |
| `data_status` | text NOT NULL | CHECK: `prototype_public`, `licensed`, `delayed_licensed`, `unavailable`. |
| `data_status_note` | text | Human-readable explanation of the data rights. |
| `updated_at` | timestamptz NOT NULL | Maintained on seed/update. |

Indexes: `asset_class`, `lower(name)`, partial indexes on `isin`, `figi`, `country`.

## `bar_sets`

One row per provider fetch of a bar series. Append-only: a refresh inserts a new
set rather than updating the old one.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint identity PK | |
| `symbol` | text NOT NULL | Canonical symbol. |
| `interval` | text NOT NULL | `1d`, `1wk`, `1mo`, `1h`, `15m`, `5m`, `1m`, `45s`, `15s`, `10s` (sub-minute requires a second-level provider, currently Binance). |
| `range` | text NOT NULL | Requested range (`1mo`, `3mo`, `1y`, `1d`, `5d`…). |
| `provider` | text NOT NULL | Adapter that produced the bars. |
| `retrieved_at` | timestamptz NOT NULL | Provider fetch time. |
| `observation_start` / `observation_end` | timestamptz NOT NULL | Span of returned bars. |
| `row_count` | integer NOT NULL | Rows stored; a mismatch with `price_bars` degrades the cached response. |
| `meta` | jsonb NOT NULL | Full provenance envelope metadata. |
| `content_hash` | text | M2: `sha256:` over the canonical bar payload, for reproducibility. Partial index. |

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

## Identity and user state (M2)

### `users`

`id uuid PK`, `email text NOT NULL` (unique on `lower(email)`),
`display_name`, `password_hash` (scrypt with parameters), `role`
(`member`/`admin`), `is_active`, `created_at`, `updated_at`.

### `sessions`

`id uuid PK`, `user_id FK → users ON DELETE CASCADE`, `token_hash text UNIQUE`
(SHA-256 of the opaque cookie token; the raw token is never stored),
`csrf_token` (session-bound token echoed in `X-CSRF-Token`; provisioned on first
safe request for pre-existing sessions), `created_at`, `expires_at`,
`last_seen_at`, `user_agent`, `revoked_at`. Indexes: `user_id`, `expires_at`.

### `admin_audit_events`

Append-only trail of administrative mutations (role and active-status changes
from the API or the operator CLI). `id bigserial PK`, `actor_user_id FK → users`
(nullable), `actor_email` (snapshotted), `action`, `target_user_id FK → users`
(nullable), `target_email` (snapshotted), `payload jsonb`, `request_id`,
`created_at`. A trigger rejects `UPDATE`, `DELETE` and `TRUNCATE`; the API only
inserts. Indexes: `(created_at DESC, id DESC)`, `(target_user_id, created_at DESC)`.

### `watchlists` / `watchlist_items`

`watchlists`: `id uuid PK`, `user_id FK`, `name`, `is_default` (one default per
user via partial unique index), timestamps. `watchlist_items`: composite PK
`(watchlist_id, symbol)`, `position`, `added_at`, FK cascade. Symbols are
validated at the API boundary; the table does not require catalog membership so
ad-hoc instruments can be watched.

### `saved_workspaces`

`id uuid PK`, `user_id FK`, `name`, `layout jsonb`, `is_default`, timestamps.
Layouts are capped at 64 KB by the API.

## Alerts (M2)

### `alerts`

`id uuid PK`, `user_id FK → users`, `symbol`, `kind` (CHECK: `price_above`,
`price_below`, `pct_change_above`, `pct_change_below`), `threshold
numeric(20,8) > 0`, `cooldown_s` (30–86400), `is_active`, `last_triggered_at`,
timestamps. Indexes on `user_id` and active rows.

### `alert_events`

Append-only trigger history: `id bigint identity PK`, `alert_id FK`,
`user_id FK`, `triggered_at`, `observed_value`, `quote_price`, `change_pct`,
`provider`, `message`, `delivered`. Indexed by user/time and alert/time.
Evaluation is server-side under a PostgreSQL advisory lock; delivery is
in-app only in M2.

## Company intelligence (M3)

- `company_profiles`: symbol PK, CIK, name, tickers/exchanges arrays, SIC,
  state of incorporation, fiscal year end, category, entity type, website,
  source URL, retrieval time.
- `company_filings`: accession number PK, CIK, symbol, form, filed/report
  dates, primary document, description, archive URL, retrieval time.
- `company_fact_snapshots`: immutable JSONB SEC XBRL payloads with
  `sha256:` content hash, source URL and retrieval time.

## Research reproducibility (M3)

- `research_runs`: user-owned runs with kind (`quant_analysis`, `quant_lab`,
  `company_snapshot`, `ai_research`), title, question, status, engine and
  version, model metadata, assumptions/inputs/calculations/result JSONB,
  dataset hashes, result hash, report, timestamps, verification status/hash and
  full verification detail.
- `research_run_sources`: dataset references per run (provider, content hash,
  retrieval time and pinned `bar_set_id`).

## API keys (M2)

`api_keys`: `id uuid PK`, `user_id FK`, `name`, `prefix` (public lookup),
`key_hash` (SHA-256, unique), `scopes text[]` (`read`/`write`), `created_at`,
`last_used_at`, `expires_at`, `revoked_at`. Only the hash is stored; the raw
`klk_<prefix>_<secret>` value is returned once at creation. Indexes on
`user_id` and active prefixes.

## Migrations

| Version | Purpose |
| --- | --- |
| `001_init` | Tables, indexes and the conditional Timescale hypertable. |
| `002_deactivate_derivatives` | Deactivates `ES=F`/`NQ=F` until a derivatives feed exists. |
| `003_instrument_provider_default` | Changes the catalog provider default to `multi` (routing is decided per asset class). |
| `004_m2_foundation` | Instrument master fields, `bar_sets.content_hash`, users/sessions/watchlists/saved workspaces. |
| `005_alerts` | Server-evaluated alert rules and append-only trigger events. |
| `006_api_keys` | Programmatic API keys with hashed secrets, scopes and revocation. |
| `007_company_intelligence` | SEC company profiles, filing index and XBRL fact snapshots. |
| `008_research_runs` | Reproducible research runs and their dataset sources. |
| `009_research_snapshots` | Pins research sources to immutable bar sets and stores full verification detail. |
| `010_quant_lab` | Extends the research-run kind check forward-only to include `quant_lab`. |
| `011_execution` | Wallet-link challenges/links/events, immutable testnet order intents and their audit events (`order_intents.network = 'testnet'`). |
| `012_auth_hardening` | `sessions.csrf_token` and the append-only `admin_audit_events` table (trigger rejects update/delete/truncate). |

## Non-custodial execution (P1)

Forward-only workflow for previewing, risk-checking and signing testnet limit
orders from the user's own wallet. Mainnet/real-money execution is hard-locked
until the legal/regulatory, independent security audit, transaction
authorization, operational readiness and venue/commercial-terms gates are met
(see [12-execution-architecture.md](12-execution-architecture.md)).

### `wallet_link_challenges`

`id uuid PK`, `user_id FK → users`, `address` (20-byte hex, lower-case),
`chain_id`, `nonce UNIQUE`, `message`, `expires_at`, `consumed_at`, `created_at`.
Single-use EIP-191 ownership proof; no signature is stored.

### `wallet_links`

`id uuid PK`, `user_id FK`, `address`, `chain_id`, `label`, `source`,
`verified_at`, `revoked_at`, `metadata jsonb` (verification method and message
hash), timestamps. Partial unique index on active `address`. EIP-1271
smart-contract wallets are disclosed as not yet supported.

### `wallet_link_events`

Append-only audit of challenge creation, link verification/re-verification and
revocation.

### `order_intents`

Immutable previewed order request: `id uuid PK`, `user_id`, `wallet_link_id`,
`venue`, `network` (CHECK `network = 'testnet'`), `wallet_address`, `symbol`,
`venue_asset`, `asset_index`, `side`, `order_type`, `time_in_force`, `size`,
`limit_price`, `requested_notional_usd`, `notional_usd`, `leverage`,
`reduce_only`, `cloid`, `status`, `risk_passed`, `risk_checks jsonb`,
`rejection_code`, `rejection_message`, `venue_metadata`, `action_preview`,
`venue_response`, `reconciliation`, `expires_at`, `submitted_at`,
`reconciled_at`, `venue_oid`, timestamps. Unique `(wallet_address, cloid)`.

### `order_intent_events`

Append-only lifecycle audit (`intent_created`, risk outcome, submission
reported/unknown/failed, reconcile outcomes, cancel/expire).

## Deliberately deferred

- Organizations, team workspaces, enforced RBAC (M6). Email verification and
  password reset remain pending P0 hardening; CSRF-protected session writes and
  the admin audit log are implemented.
- Mainnet/real-money execution, portfolio routing and venue commercial terms
  (hard-locked pending review gates; see 12-execution-architecture.md).
- Economic series, estimates, news and fixed income (M3).
- Embeddings and AI artifacts (M9).
- WebSocket streams and scheduled automation beyond advisory-locked alerts (M6).
