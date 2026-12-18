# 02 — Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│ Browser                                                             │
│  Next.js 16 App Router (apps/web)                                    │
│  ├─ Terminal.tsx        state: active symbol, interval, range,      │
│  │                      watchlist (localStorage), search overlay    │
│  ├─ ChartPanel          controls, stats, empty/error states          │
│  │   └─ ChartCanvas     Apache ECharts 6 (client-only import)        │
│  ├─ ProvenancePanel     lineage, timestamps, quality, license        │
│  └─ StatusBar           API/DB/cache/provider health + attribution   │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ HTTP/JSON (CORS)
┌──────────────────────────────▼──────────────────────────────────────┐
│ FastAPI (services/api)                                              │
│                                                                     │
│  Routes            /health                                          │
│                    /api/v1/auth/{register,login,logout,me}          │
│                    /api/v1/watchlists[/{id}/items]                  │
│                    /api/v1/workspaces[/{id}]                        │
│                    /api/v1/instruments[/{symbol}]                   │
│                    /api/v1/market/{ohlcv,quote,quotes,search}       │
│                    /api/v1/meta/providers                           │
│                    /api/v1/wallets[/challenges]                     │
│                    /api/v1/execution/{capabilities,order-intents}   │
│                                                                     │
│  Execution         wallet-link ownership proof (EIP-191), immutable │
│                    order intents, risk checks, reconciliation       │
│                    (see 12-execution-architecture.md); no signing   │
│                    or submission on the server; mainnet locked      │
│                                                                     │
│  Identity          scrypt password hashes, SHA-256 session tokens,  │
│                    httpOnly cookies, owner-scoped queries           │
│                                                                     │
│  MarketService     provider routing, fallback, caching, envelope    │
│                    assembly, content hashing, fetch logging         │
│                                                                     │
│  Providers         cnbc ── nasdaq ── yahoo ── binance ── sec_edgar   │
│                    (MarketDataProvider interface)                   │
│                                                                     │
│  Provenance        delay policy, license metadata, ISO-8601 UTC,    │
│                    quality summary                                  │
└──────────────┬───────────────────────────────┬──────────────────────┘
               │ SQLAlchemy                    │ optional
┌──────────────▼────────────────┐   ┌──────────▼──────────────────────┐
│ PostgreSQL 18                 │   │ Redis (optional)                │
│  instruments                  │   │  quote snapshots                │
│  bar_sets (+ content_hash)     │   │  fallback: in-process TTL cache │
│  price_bars (hypertable-ready) │   └─────────────────────────────────┘
│  provider_fetches             │                │
│  users / sessions             │                │
│  watchlists / workspaces      │                │
└───────────────────────────────┘                │
               │                                 │
               └──────── public HTTP upstreams ──┘
                 CNBC · Nasdaq · Yahoo · Binance
```

## Request flow: OHLCV

1. `GET /api/v1/market/ohlcv?symbol=AAPL&interval=1d&range=3mo`
2. `MarketService._resolve` canonicalises the symbol against the catalog.
3. The bar-set cache is checked in PostgreSQL (`interval`-specific TTL,
   15 min for daily bars).
4. On a miss, providers are tried in order. For US equities:
   Nasdaq → CNBC → Yahoo. For crypto: Binance → CNBC → Yahoo. For indices,
   FX, commodities: CNBC → Nasdaq → Yahoo.
5. The adapter validates rows (positive prices, OHLC consistency, unique
   timestamps), reports rejected/duplicate counts, and returns an
   `OHLCVResult`.
6. The result is persisted as a new `bar_sets` row plus `price_bars` rows
   (never overwritten), a `provider_fetches` row records latency/status, and
   the provenance envelope is returned.
7. The UI renders candles only from `data.bars`; `meta` drives the badges,
   stats and provenance rail.

## Request flow: identity and user state (M2)

1. `POST /api/v1/auth/register` or `/login` validates input, throttles by
   IP + identity, and verifies a scrypt hash.
2. A random 32-byte token is returned in an httpOnly, SameSite=Lax cookie.
   Only its SHA-256 hash is stored in `sessions`, with an expiry. A companion
   readable cookie carries a session-bound CSRF token; state-changing requests
   authenticated by that cookie must echo it in `X-CSRF-Token`, and a browser
   `Origin` must match the request host or the configured CORS origins.
3. `get_current_user` resolves cookie or bearer token, rejects revoked/expired
   sessions and inactive users. API keys are bearer credentials and are exempt
   from the CSRF check; they remain subject to scope checks.
4. Watchlist and workspace queries are filtered by `user_id`; a foreign id
   returns 404 rather than leaking existence.
5. `GET /auth/me` distinguishes signed-in from signed-out without an error, so
   the UI can fall back to local storage silently. It also provisions or
   reissues the CSRF companion cookie for pre-existing sessions.
6. Programmatic clients send `Authorization: Bearer klk_...`. Keys are stored
   hashed with scopes; read-only keys cannot mutate user state (403), and the
   admin center additionally requires the `admin` role. Administrative
   mutations are written to the append-only `admin_audit_events` log.

The frontend keeps watchlist and layout state in `localStorage` when signed out,
and reconciles to the server watchlist on sign-in (server wins; edits are
debounced back). The Data Center reads the provider capability/freshness
directory from `/api/v1/meta/providers`.

## Company intelligence (M3)

`CompanyService` resolves a symbol to a CIK through SEC EDGAR's ticker
directory, caches the submissions profile for 24 hours, upserts the filing
index and stores an immutable XBRL company-facts snapshot with a content hash.
Statements are normalised on read from that snapshot (as reported, no
estimates, missing values left blank). The workspace COMPANY tab consumes the
same provenance envelope as market data.

## Alert evaluation (M2)

A background task in the API lifespan evaluates active rules every ~30 s in a
worker thread. Each cycle takes a PostgreSQL advisory lock (so multiple
processes cannot double-fire), fetches one real quote per distinct symbol, and
appends `alert_events` when a threshold is crossed outside its cooldown. The
browser only creates rules and reads history; closing the tab does not stop
evaluation. Delivery is in-app only until an email/webhook transport exists.

## Non-custodial execution (P1)

Wallet connectivity, authentication, transaction authorization, execution
infrastructure, account intelligence and the execution interface are six
separate systems (detail in
[12-execution-architecture.md](12-execution-architecture.md)).

- Wallet links prove control of a public EVM address with a single-use EIP-191
  challenge (`eth_account` recovery). No signature, seed phrase or private key
  is stored; only the public address and link metadata/audit events are kept.
- Sessions authenticate the Klurien user; API keys are rejected on wallet and
  execution routes (`get_session_user`).
- Order intents freeze a previewed limit order with deterministic risk checks
  and a server-generated cloid. They are immutable except for lifecycle and
  reconciliation fields.
- The browser wallet is the only signer. The frontend uses
  `@nktkas/hyperliquid` to request EIP-712 typed data and submit a **testnet**
  limit order directly to Hyperliquid; the API never signs or submits.
- The API records the browser-reported outcome (`ok`/`error`/`unknown`) and
  reconciles by cloid against Hyperliquid's public `orderStatus` read. Reported
  and venue-confirmed states are labelled separately.
- Mainnet/real-money execution is hard-locked in `services/execution/guard.py`
  (`MAINNET_EXECUTION_APPROVED = False`) and by the `order_intents.network =
  'testnet'` database constraint; no setting can unlock it.

## Failure behaviour

- A provider error is logged and the next provider is tried. Transient errors
  (`timeout`, connection/provider/upstream errors) get a bounded retry with
  exponential backoff; `rate_limited` and invalid requests do not.
- A process-local circuit breaker opens after repeated failures for one
  provider and skips it for a cooldown, then allows one half-open probe. It is
  an operational guard only; durable data stays in PostgreSQL.
- When every provider fails, the API returns the last stored OHLCV snapshot
  with `cache: "stale"`, `stale: true`, degraded quality and the original
  retrieval timestamp. If no snapshot exists, the last structured
  `ProviderError` is returned with its code, provider and HTTP status (e.g.
  404 `no_data`, 429 `rate_limited`, 502 `upstream_error`).
- A response that used a fallback provider carries
  `meta.provider_selection` and an explicit warning. Substitution is never
  silent.
- The frontend shows an explicit error state with a retry action; it never
  draws placeholder candles.
- `/health` degrades when the database or cache is unhealthy or no provider is
  reachable; individual provider statuses are always listed.

## Retention

Intraday polling appends immutable bar sets. `python -m app.admin_cli
prune-intraday --days 7` deletes unreferenced intraday sets older than the
window in bounded batches. Sets referenced by `research_run_sources` are
excluded, so pruning cannot break a stored research run. Daily and higher
intervals are never pruned.

## Why this shape

- **Provider adapters** isolate each upstream's quirks (CNBC's range over-fetch,
  Nasdaq's row limits, Yahoo's rate limiting, Binance's pair naming).
- **Provenance is assembled once** in `services/provenance.py`, so no route can
  return market data without lineage.
- **Persistence is append-only** for bar sets, which keeps historical
  provenance auditable and makes a later TimescaleDB migration mechanical.
- **No hidden mock layer**: there is no fixture provider registered in the
  running app. Tests use fakes explicitly.

## Deployment posture (M1)

Single-machine development deployment: Next.js dev/production server on
`127.0.0.1:3000`, FastAPI on `127.0.0.1:8000`, local PostgreSQL. No auth, no
multi-user isolation, no Celery workers. Those arrive with later milestones.
