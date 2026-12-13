# 09 — Deployment

## Production

| Item | Value |
|---|---|
| Terminal (production) | **https://klurien-terminal.vercel.app** |
| Private repository | https://github.com/Klurien/klurien-terminal |
| Vercel project | `klurien-terminal` (team `kluriens-projects`, Hobby) |
| Database | Neon Postgres (free plan, Vercel Marketplace), connected to the project |
| Deployment model | Vercel Services: Next.js `web` + FastAPI `api` in one project, one domain |

Verified in production (2026-12-13):

- `GET /health` → `status: ok`, `env: production`, database `ok` (~10 ms to Neon),
  CNBC/Nasdaq/SEC EDGAR reachable (Binance is geo-restricted from the deployment
  region and is reported as an error; crypto falls back to CNBC).
- `GET /api/v1/market/quote?symbol=AAPL` → real delayed CNBC quote.
- Browser: candles render, watchlist and provenance rail populate, sign-up works
  with an httpOnly/Secure/SameSite=Lax session cookie, server watchlist syncs,
  company research loads Apple's SEC profile, 20 filings and XBRL statements.
- No console errors on the market or company flows.

## How it is structured

`vercel.json` at the repository root:

```json
{
  "services": {
    "web": { "root": "apps/web/" },
    "api": { "root": "services/api/", "entrypoint": "app.main:app" }
  },
  "rewrites": [
    { "source": "/api/(.*)", "destination": { "service": "api" } },
    { "source": "/health", "destination": { "service": "api" } },
    { "source": "/docs", "destination": { "service": "api" } },
    { "source": "/openapi.json", "destination": { "service": "api" } },
    { "source": "/(.*)", "destination": { "service": "web" } }
  ]
}
```

The frontend calls relative URLs in production (`NEXT_PUBLIC_KLURIEN_API` is
unset), so the browser talks to the same origin: no CORS, and session cookies
stay first-party. In local development it calls `http://127.0.0.1:8000`.

## Required production environment variables

Set on the Vercel project (Neon injects the database ones):

| Variable | Value | Why |
|---|---|---|
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED` | injected by Neon | API database (pooled / direct) |
| `AUTO_MIGRATE` | `false` | Serverless cold starts must not run DDL |
| `ALERTS_ENABLED` | `false` | No long-running background loop on Vercel Functions |
| `DB_POOL_SIZE` | `2` | Small pool per function instance |
| `DB_MAX_OVERFLOW` | `2` | |
| `KLURIEN_ENV` | `production` | Enables Secure cookies and production semantics |
| `CORS_ORIGINS` | production origin(s) | Only needed for cross-origin API clients |
| `SEC_USER_AGENT` | descriptive UA with contact | SEC fair-access policy |
| `ALLOW_OPEN_REGISTRATION` | `true` (current) | Set `false` for invite-only deployments |

No provider secret is exposed to the browser: all provider calls happen in the
FastAPI service.

## Deploying

```bash
# from the repository root
vercel link --project klurien-terminal
vercel deploy --prod --yes
```

Git-connected production deploys use the same root (`master` branch).

## Database operations

Migrations are forward-only and run from an operator machine, never from
serverless cold starts:

```bash
# pull the linked project's env (contains DATABASE_URL_UNPOOLED)
vercel env pull .env.local

# apply migrations + seed the instrument catalog
cd services/api
DATABASE_URL="<unpooled url>" AUTO_MIGRATE=true .venv/bin/python -m app.seed
```

`schema_migrations` records the applied versions. Never edit an applied
migration; add the next numbered file.

**Order matters:** apply new migrations to Neon *before* the new API code
serves traffic. With `AUTO_MIGRATE=false`, a deployed endpoint that queries a
table from an unapplied migration returns a 500 (observed once with
`research_runs`). The verification step after every deploy is therefore:
apply migrations, then smoke-test the new endpoint against production.

Administrative bootstrap:

```bash
cd services/api
python -m app.admin_cli promote analyst@example.com
```

## Operational limitations (honest)

- **Alerts** are stored but not evaluated in production while
  `ALERTS_ENABLED=false`; a cron-driven evaluation endpoint or a queue worker is
  the next step.
- **Rate limiting** and the in-process TTL cache are per function instance;
  Redis is not configured in production.
- **Market data** still comes from unofficial public endpoints without
  redistribution rights (see [03-licensing.md](03-licensing.md)).
- **Binance** is blocked from the deployment region; crypto uses the CNBC
  fallback and the failure is visible in `/health`.
- There is no automated browser E2E in CI yet; `scripts/verify.sh` covers lint,
  types, tests and build.
