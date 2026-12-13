# 02 — Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│ Browser                                                             │
│  Next.js 16 App Router (apps/web)                                    │
│  ├─ Terminal.tsx        state: active symbol, interval, range,      │
│  │                      watchlist (localStorage), search overlay    │
│  ├─ ChartPanel          controls, stats, empty/error states          │
│  │   └─ ChartCanvas     Lightweight Charts 5 (client-only import)    │
│  ├─ ProvenancePanel     lineage, timestamps, quality, license        │
│  └─ StatusBar           API/DB/cache/provider health + attribution   │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ HTTP/JSON (CORS)
┌──────────────────────────────▼──────────────────────────────────────┐
│ FastAPI (services/api)                                              │
│                                                                     │
│  Routes            /health                                          │
│                    /api/v1/instruments[/{symbol}]                   │
│                    /api/v1/market/{ohlcv,quote,quotes,search}       │
│                    /api/v1/meta/providers                           │
│                                                                     │
│  MarketService     provider routing, fallback, caching, envelope    │
│                    assembly, fetch logging                          │
│                                                                     │
│  Providers         cnbc ── nasdaq ── yahoo ── binance                │
│                    (MarketDataProvider interface)                   │
│                                                                     │
│  Provenance        delay policy, license metadata, ISO-8601 UTC,    │
│                    quality summary                                  │
└──────────────┬───────────────────────────────┬──────────────────────┘
               │ SQLAlchemy                    │ optional
┌──────────────▼────────────────┐   ┌──────────▼──────────────────────┐
│ PostgreSQL 18                 │   │ Redis (optional)                │
│  instruments                  │   │  quote snapshots                │
│  bar_sets                     │   │  fallback: in-process TTL cache │
│  price_bars (hypertable-ready) │   └─────────────────────────────────┘
│  provider_fetches             │                │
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

## Failure behaviour

- A provider error is logged and the next provider is tried.
- If all fail, the last structured `ProviderError` is returned with its code,
  provider and HTTP status (e.g. 404 `no_data`, 429 `rate_limited`,
  502 `upstream_error`).
- The frontend shows an explicit error state with a retry action; it never
  draws placeholder candles.
- `/health` degrades when the database or cache is unhealthy or no provider is
  reachable; individual provider statuses are always listed.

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
