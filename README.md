# KLURIEN TERMINAL

[![CI](https://github.com/Klurien/klurien-terminal/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/Klurien/klurien-terminal/actions/workflows/ci.yml)
[![Live](https://img.shields.io/badge/live-klurien--terminal.vercel.app-0f766e?style=flat-square)](https://klurien-terminal.vercel.app)

A provenance-first market terminal for research: real quotes, real OHLCV
history, instrument search and an explicit data-lineage rail. Built as an
original project after auditing the open-source financial stack; no project was
copied wholesale and every dataset names its provider.

Current milestone: **M3 — Financial intelligence** (M2 institutional foundation is working), plus the P1 non-custodial wallet-link, deposits/on-ramp and testnet execution foundation. Mainnet/real-money execution is hard-locked pending review gates.

**Live:** https://klurien-terminal.vercel.app · **Code:** [Klurien/klurien-terminal](https://github.com/Klurien/klurien-terminal)
See [docs/07-m2-foundation.md](docs/07-m2-foundation.md) for the M2 audit/scope and
[docs/12-execution-architecture.md](docs/12-execution-architecture.md) for the execution architecture, custody invariants, testnet workflow and mainnet review gates.

## What is actually implemented

| Capability | Status | Notes |
| --- | --- | --- |
| Instrument catalog + search | Working | 59 curated instruments in PostgreSQL; external search via Yahoo when the provider allows it |
| Batch quotes | Working | CNBC first for non-crypto, Binance first for crypto, Nasdaq/Yahoo fallbacks |
| OHLCV charting | Working | TradingView Lightweight Charts 5.4.0, daily/weekly/monthly and intraday (1h/15m/5m/1m; 45s/15s/10s on crypto where second-level data exists) with auto-refresh |
| Provenance rail | Working | Provider, timestamps, currency, units, frequency, delay, quality, license per response |
| Watchlist + preferences | Working | Server-side per user when signed in; `localStorage` fallback when signed out |
| Accounts + sessions | Working | scrypt password hashes, hashed opaque tokens, httpOnly cookie sessions, session-bound CSRF tokens and trusted-Origin checks on writes |
| API keys + admin center | Working | Scoped `klk_` keys (hashed at rest), role-gated operational admin panel, append-only admin audit log |
| Saved workspaces | Working | Per-user layout JSON (symbol, interval, range, watchlist, panels, split) |
| Multi-panel workspace | Working | Two focused/linked chart panels with a resizable split |
| Non-custodial wallet links | Working | Single-use EIP-191 ownership proof (`eth_account` recovery), active-address uniqueness, two-step revocation; no keys/signatures stored, EIP-1271 disclosed unsupported |
| Testnet order execution | Working (testnet only) | Immutable risk-checked order intents; user's browser wallet signs EIP-712 orders via `@nktkas/hyperliquid`; API records browser-reported outcome and reconciles by cloid against Hyperliquid testnet; reported vs venue-confirmed states separated; mainnet hard-locked pending review gates |
| Wallet/account inspector | Working | Public read-only Hyperliquid account state for any pasted address (mainnet/testnet toggle), no signature |
| Klurien Wallet + deposits | Working | Optional browser-local encrypted EVM wallet (keys never reach servers); network-aware Deposit screen with address, QR, wrong-network checks and Hyperliquid funding guidance; no transfer signing or broadcasting |
| Fiat on-ramp (Coinbase Onramp) | Integration ready; off until keys are set | Signed-in server-created single-use hosted checkout link; Coinbase delivers crypto on-chain to the user's own address; Klurien never processes payments, holds funds or receives wallet keys; reports `not_configured` when `CDP_API_KEY_ID` / `CDP_API_KEY_SECRET` are absent |
| Company research | Working | SEC EDGAR profile, filings, as-reported XBRL statements and traceable financial ratios |
| Research reproducibility | Working | Pinned point-in-time snapshots, deterministic replay, live-drift checks, versioned quant engines and full run provenance |
| Alerts | Working | Server-evaluated price and %-change rules, cooldown, trigger history; in-app delivery only |
| Data Center | Working | Provider capabilities, health, freshness, latency, licensing and redistribution |
| Reproducibility | Foundation | `sha256:` content hash on every new bar set, exposed in provenance |
| Backend persistence | Working | Bar sets, provider fetches, users, sessions, watchlists and workspaces in PostgreSQL |
| Health reporting | Working | DB, cache, per-provider status and data freshness |
| Tests | Working | 229 backend tests (parsers, provenance, market service, resilience, retention, identity, CSRF/audit hardening, data foundation, alerts, research, company ratios/comparison/reports/screener/comparability, execution/wallet links/risk/reconciliation/mainnet lock, on-ramp config/JWT/session validation, API smoke); browser E2E run locally with Playwright |

There are no mock prices anywhere in the product. When a provider fails, the UI
shows the failure and the API returns a structured error.

## Stack

- **Web:** Next.js 16.5.1 (App Router, Turbopack), React 19.3.1, TypeScript 5,
  Tailwind CSS 4.3.3, TradingView Lightweight Charts 5.4.0, ECharts 6,
  `@nktkas/hyperliquid` 0.33.3 for browser-wallet testnet signing.
- **API:** Python 3.12, FastAPI, SQLAlchemy 2, Pydantic Settings, httpx,
  `eth-account` for wallet ownership-proof recovery, `PyJWT[crypto]` for
  short-lived CDP request JWTs.
- **Data:** PostgreSQL 18 (TimescaleDB-ready hypertable created when the
  extension exists), optional Redis (in-process TTL cache otherwise).
- **Tooling:** `uv` for Python, npm for the web app, pytest, ruff, eslint.

### UI layers and responsive behavior

The terminal UI is styled by three ordered layers imported in
`apps/web/src/app/layout.tsx`:

1. `globals.css` — legacy terminal theme and component styles.
2. `ux-polish.css` — shared design tokens and the earlier polish pass.
3. `ux-upgrade.css` — final override layer for the readable type floor,
   40–44px mobile touch targets, single-row scrollable workspace tabs, mobile
   view switchers, and consistent dialog close controls.

`ux-upgrade.css` loads last so it can override legacy breakpoints without
editing the 25k-line `globals.css`. When adding responsive rules, prefer
extending `ux-upgrade.css` and keep existing routes, data provenance, wallet
and execution safety strings unchanged. See
[docs/14-ui-upgrade.md](docs/14-ui-upgrade.md) for the full responsive behavior
and status vocabulary notes.

Verify web changes with:

```bash
cd apps/web
npm run lint
npx tsc --noEmit
npm run build
```

## Repository layout

```
klurien-terminal/
├── apps/web/                  Next.js terminal UI
│   └── src/
│       ├── app/               layout, page, global terminal theme
│       ├── components/        Terminal, ChartPanel, ChartCanvas, Watchlist, …
│       └── lib/               typed API client, hooks, formatting
├── services/api/              FastAPI service
│   ├── app/
│   │   ├── api/routes/        health, instruments, market, meta
│   │   ├── providers/         Yahoo, Binance, CNBC, Nasdaq adapters
│   │   ├── services/          market orchestration + provenance
│   │   └── instruments_seed.py
│   ├── migrations/            forward-only SQL migrations
│   └── tests/                 backend test suite
└── docs/                      audit, architecture, licensing, schema, roadmap
```

## Running locally

Prerequisites: PostgreSQL running locally, Python 3.12, Node 26+, `uv`.

```bash
# 1. Database
createdb klurien            # once
createdb klurien_test       # once, for tests

# 2. API
cd services/api
cp .env.example .env        # adjust DATABASE_URL if needed
uv sync
.venv/bin/python -m app.seed # optional: catalog is also seeded at startup
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000

# 3. Web
cd apps/web
npm install
npm run dev                 # http://127.0.0.1:3000
```

The web app talks to `http://127.0.0.1:8000` by default; override with
`NEXT_PUBLIC_KLURIEN_API`.

The AI assistant is optional and self-hostable: it speaks to any
OpenAI-compatible endpoint, including a local Ollama, vLLM or llama.cpp
server. Configure `ASSISTANT_BASE_URL`/`ASSISTANT_MODEL` (and a key only if
your endpoint needs one) as described in
[docs/09-deployment.md](docs/09-deployment.md).

Create an account from the terminal's **SIGN IN → CREATE ACCOUNT** panel to get
server-side watchlists and saved layouts. Sessions are httpOnly cookies, so the
API and web origin must be listed in `CORS_ORIGINS`. Open registration is a
development default; set `ALLOW_OPEN_REGISTRATION=false` in a production
deployment.

### Deposits and fiat on-ramp (Coinbase Onramp)

The Wallet → **Deposit** tab always shows the selected network (Base, Ethereum,
Optimism, Polygon or Arbitrum), the public address, a locally generated QR code,
wrong-network warnings and official Hyperliquid funding guidance. Card and bank
purchases use **Coinbase Onramp** as a third-party hosted checkout. Klurien's
server only creates a single-use checkout URL for a signed-in user and never
sees card details, holds funds, receives wallet keys or signs transfers; only
the public destination address, chosen network and asset are sent to Coinbase.
Coinbase handles payment methods, identity checks, limits, fees and country or
state availability.

The integration stays off and the UI reports "not configured" until both
server-side credentials exist. To activate it:

1. Create a Coinbase Developer Platform account and Secret API Key (Ed25519
   recommended; ECDSA PEM is also accepted). Copy the key ID and secret once.
2. In the CDP Portal, enable Onramp under **Payments → Onramp & Offramp**,
   allowlist the web origin(s) that will host checkout, and complete onboarding
   for production access (new integrations start in trial mode).
3. Set `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET` in the API environment
   (`services/api/.env.example` documents the optional settings:
   `ONRAMP_ENABLED`, `COINBASE_ONRAMP_REDIRECT_URL`,
   `COINBASE_ONRAMP_API_BASE`, `COINBASE_ONRAMP_TIMEOUT_S`,
   `ONRAMP_SESSIONS_PER_MINUTE`). Restart the API.

`GET /api/v1/onramp/config` reports `ready`, `not_configured`, `misconfigured`
or `disabled` and never returns key material. `POST /api/v1/onramp/sessions`
requires a signed-in session with CSRF protection, validates address, network
and asset, throttles per user, and fails closed if the provider errors. Without
credentials the page shows exactly which server settings are missing and
suggests using an exchange to fund the displayed address.

## Verification

```bash
cd services/api && .venv/bin/python -m pytest && .venv/bin/ruff check app tests
cd apps/web && npm run lint && npx tsc --noEmit && npm run build
```

## Data and licensing (read this)

M1 uses **public, undocumented website endpoints** from CNBC, Nasdaq, Yahoo
Finance and Binance. They are suitable for research and prototyping only; their
terms prohibit redistribution and they have no SLA. Every API response carries
the provider's license metadata and the UI displays it. See
[docs/03-licensing.md](docs/03-licensing.md) and
[docs/04-data-provenance.md](docs/04-data-provenance.md).

This is not investment advice and not a production trading system.

## Documentation

- [00 — Open-source audit](docs/00-audit.md)
- [01 — Feature comparison](docs/01-feature-matrix.md)
- [02 — Architecture](docs/02-architecture.md)
- [03 — Licensing constraints](docs/03-licensing.md)
- [04 — Data provenance](docs/04-data-provenance.md)
- [05 — Database schema](docs/05-schema.md)
- [06 — Roadmap](docs/06-roadmap.md)
- [07 — M2 institutional foundation](docs/07-m2-foundation.md)
- [08 — Company intelligence (SEC EDGAR)](docs/08-company-intelligence.md)
- [09 — Deployment](docs/09-deployment.md)
- [10 — Research Reproducibility Engine](docs/10-research-reproducibility.md)
- [11 — Quant Lab](docs/11-quant-lab.md)
- [12 — Execution architecture](docs/12-execution-architecture.md)
