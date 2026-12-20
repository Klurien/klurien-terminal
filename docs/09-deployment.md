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

Re-verified in production (2026-12-18, P1 execution commit `7e621a8`):

- `011_execution` applied to Neon before deploy; `/health` database `ok`;
  `/api/v1/execution/capabilities` reports testnet enabled and mainnet
  hard-locked with five pending gates; `/api/v1/execution/venues/hyperliquid/testnet/mid?symbol=BTC-USD`
  returns a provenance-tagged testnet mid.
- API keys (even with `write` scope) get `403 session_required` on wallet and
  execution routes; unauthenticated requests get 401.
- Browser E2E on a signed-in test account: wallet link via `personal_sign`,
  9/9 risk preview, mismatch preflight error, cancel, two-step revoke, sign-out,
  **zero console/page errors and zero failed requests** (details in
  [12-execution-architecture.md](12-execution-architecture.md)).

Re-verified in production (2026-12-18, P0 auth hardening `86838db`):

- `012_auth_hardening` applied to Neon before deploy (`sessions.csrf_token`,
  `admin_audit_events` plus its no-mutation/no-truncate triggers).
- Sign-in sets the readable `klurien_csrf` cookie alongside the httpOnly
  session cookie. A workspace `POST` without `X-CSRF-Token` → `403 csrf_failed`;
  with an untrusted `Origin` → `403 csrf_origin_rejected`; with both → `201`,
  and the follow-up `DELETE` → `200`.
- Browser E2E on the production domain (wallet link, 9/9 testnet preview,
  mismatch preflight, unsigned-intent cancel, two-step revoke, sign-out):
  **0 console errors, 0 page errors, 0 unexpected API responses, 0 failed
  requests**.

Re-verified in production (2026-12-19, mainnet authorization `107a0a9`,
deployment `klurien-terminal-ntimxpixc-kluriens-projects.vercel.app`):

- `013_mainnet_authorization` applied to Neon **before** deploy;
  `schema_migrations` contains it, `mainnet_authorizations` exists and
  `order_intents_network_check` is `network IN ('testnet','mainnet')`.
- `/health` database `ok`. `/api/v1/execution/capabilities` reports
  `custody: non_custodial`, `server_can_sign: false`, testnet enabled, mainnet
  `enabled: false` with `authorization_required: true`, and
  `config_can_unlock_mainnet: false`; the mainnet venue path is wired with a
  `direct_wallet_l1_action` signing mode.
- Public reference mids: mainnet `BTC 46882.5` (`funds: real`) and testnet
  `BTC 45817` (`funds: mock`).
- Session-only routes (`/execution/mainnet-authorization`,
  `/execution/account`, `/execution/order-intents`,
  `/admin/mainnet-authorizations`) return `401 unauthenticated` without a
  session.
- Signed-in smoke on the production test account: mainnet authorization
  `authorized: false`, deployment enabled, five gates, $1000 cap; a throwaway
  verified wallet link read the mainnet and testnet venue account through
  `/api/v1/execution/account` (real clearinghouse/spot/open-order/fill data,
  empty account) and was revoked afterwards.
- Not run for this deployment: a funded mainnet order (requires the owner's
  wallet and an owner authorization), and a browser E2E of the new ticket
  controls. Backend and frontend build/lint checks are recorded in
  [12-execution-architecture.md](12-execution-architecture.md).

Re-verified in production (2026-12-19, second-stage execution audit `8e85b44`,
deployment `klurien-terminal-7puorey05-kluriens-projects.vercel.app`):

- `014_execution_reliability` applied to Neon before deploy;
  `schema_migrations` contains it, `execution_alerts` exists and the
  `cancel_status` constraint includes `filled_before_cancel`.
- `/health` ok; capabilities still report mainnet `enabled: false` with
  `authorization_required` and `config_can_unlock_mainnet: false`; real
  mainnet mid returned.
- `POST /api/v1/internal/execution/reconcile` without the scheduler secret →
  `503 cron_not_configured` (production has no `CRON_SECRET` set, so the
  endpoint refuses to run); `GET /api/v1/admin/execution-alerts` → 401.
- No mainnet authorization was granted and no real-money order was placed.
- Audit report: [13-execution-audit.md](13-execution-audit.md).

Operational tooling added by the execution audit:

- `scripts/backup.sh` writes a verified custom-format dump with retention.
- `scripts/restore_verify.sh` restores into an empty scratch database and runs
  integrity checks; it refuses any target whose name does not end in
  `_restore_test` or `_scratch`.
- Reconciliation is scheduled by calling
  `POST /api/v1/internal/execution/reconcile` with the `CRON_SECRET` bearer.
- The audit report lives at [13-execution-audit.md](13-execution-audit.md).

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
| `CRON_SECRET` | random 16+ char secret | Guards `GET/POST /api/v1/internal/alerts/evaluate`; unset disables it |

Non-custodial execution defaults. Mainnet is granted per user in Admin Center
and audited; no environment setting can grant it (only disable it):

| Variable | Default | Purpose |
|---|---|---|
| `EXECUTION_TESTNET_ENABLED` | `true` | Kill switch for creating/submitting testnet intents and venue reads |
| `EXECUTION_MAINNET_ENABLED` | `true` | Disable-only kill switch for an already authorized mainnet deployment |
| `EXECUTION_HYPERLIQUID_TESTNET_URL` | `https://api.hyperliquid-testnet.xyz` | Hyperliquid testnet `/info` base URL |
| `EXECUTION_HYPERLIQUID_MAINNET_URL` | `https://api.hyperliquid.xyz` | Hyperliquid mainnet `/info` base URL |
| `EXECUTION_HTTP_TIMEOUT_S` | `10` | Venue read timeout |
| `EXECUTION_INTENT_TTL_S` | `300` | Unsigned order-intent lifetime |
| `EXECUTION_TESTNET_MAX_NOTIONAL_USD` | `10000` | Testnet safety cap |
| `EXECUTION_MAINNET_MAX_NOTIONAL_USD` | `1000` | Mainnet safety cap per order |
| `EXECUTION_MAX_SLIPPAGE_BPS` | `100` | Server-side market-order slippage bound |
| `EXECUTION_MAX_INTENTS_PER_MINUTE` | `20` | Per-user intent velocity cap |
| `EXECUTION_RECONCILE_ENABLED` | `false` | In-process reconciliation loop (use the scheduler endpoint on Vercel) |
| `EXECUTION_RECONCILE_MIN_AGE_S` | `60` | Minimum age before an unresolved intent is reconciled |
| `EXECUTION_UNKNOWN_ALERT_AFTER_S` | `300` | Alert threshold for unresolved submissions |
| `REDIS_URL` | unset | Enables cross-instance rate limiting when set |
| `WALLET_CHALLENGE_TTL_S` | `600` | Wallet ownership challenge lifetime |

The `@nktkas/hyperliquid` SDK is bundled only in the browser bundle and talks to
the selected Hyperliquid network directly when the user signs; the API never
signs or submits. Real-money mainnet execution additionally requires an
explicit per-user owner authorization recorded in `mainnet_authorizations`;
the environment can only disable it. The external review gates remain listed in
[12-execution-architecture.md](12-execution-architecture.md).

No provider secret is exposed to the browser: all provider calls happen in the
FastAPI service.

## Deploying

```bash
# from the repository root
vercel link --project klurien-terminal
vercel deploy --prod --yes
```

Git-connected production deploys use the same root (`master` branch).

## AI assistant (optional, self-hostable)

The assistant is a server-side proxy to any OpenAI-compatible
`POST /chat/completions` endpoint. The browser never sees the model
credentials, and the assistant is advisory only: it cannot place, sign or
cancel orders. It can call read-only research tools (catalog search, quotes,
candles, public news, the user's account summary) and propose navigation
actions that only run when the user clicks them.

| Variable | Default | Purpose |
|---|---|---|
| `ASSISTANT_API_KEY` | unset | Bearer key for the model endpoint (legacy alias: `DEEPSEEK_API_KEY`) |
| `ASSISTANT_BASE_URL` | `https://api.deepseek.com` | Any OpenAI-compatible base URL (legacy alias: `DEEPSEEK_BASE_URL`) |
| `ASSISTANT_MODEL` | `deepseek-chat` | Model name sent to the endpoint (legacy alias: `DEEPSEEK_MODEL`) |
| `ASSISTANT_TIMEOUT_S` | `45` | Upstream request timeout |

Hugging Face Inference Providers serve DeepSeek models through an
OpenAI-compatible router. Set `HF_TOKEN` in the server environment (it is used
only when the base URL host is `router.huggingface.co`) or pass it as
`ASSISTANT_API_KEY`; browse https://huggingface.co/inference/models for the
current model id:

```bash
ASSISTANT_BASE_URL=https://router.huggingface.co/v1
ASSISTANT_MODEL=deepseek-ai/DeepSeek-V4.1-Flash
ASSISTANT_API_KEY=hf_...
```

A keyless endpoint on `localhost`, `127.0.0.1`, `::1` or
`host.docker.internal` counts as configured, so a local model server works
without a dummy key:

```bash
# Ollama on the same machine as the API
ASSISTANT_BASE_URL=http://127.0.0.1:11434/v1
ASSISTANT_MODEL=llama3.1
```

Unset leaves the assistant disabled: the route returns `503
assistant_not_configured` instead of inventing an answer. Models without tool
calling still answer; they just cannot read live data or propose actions.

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

Current migration check: `014_execution_reliability.sql` (cancel-status
honesty, execution alert inbox) on top of `013_mainnet_authorization.sql`
(mainnet authorizations, network/order-type constraints, venue-cancel columns,
append-only execution events) and `012_auth_hardening.sql`
(`sessions.csrf_token` and `admin_audit_events`) and `011_execution.sql` (wallet links, order
intents). Apply both from an operator machine with the unpooled URL before
deploying the API code:

```bash
cd services/api
DATABASE_URL="<unpooled url>" AUTO_MIGRATE=true .venv/bin/python -m app.seed
# then confirm:
psql "$DATABASE_URL_UNPOOLED" -c "select version from schema_migrations where version in ('011_execution','012_auth_hardening','013_mainnet_authorization','014_execution_reliability')"
```

Then verify in production:

```bash
curl -fsS https://klurien-terminal.vercel.app/api/v1/execution/capabilities
curl -fsS "https://klurien-terminal.vercel.app/api/v1/execution/venues/hyperliquid/testnet/mid?symbol=BTC-USD"
```

`capabilities` must report `custody: non_custodial`, `server_can_sign: false`,
a `testnet` network entry with `enabled: true`, and a `mainnet` entry with
`enabled: false` plus the five `pending` review gates
(`guard.mainnet_approved: false`); no setting can unlock mainnet. Browser
verification must cover the signed-out Wallet/Trade gates, wallet link/challenge
flow (with a real EIP-1193 wallet), testnet ticket preview and errors, and zero
console errors.

CSRF/auth verification: signing in sets a readable `klurien_csrf` cookie next
to the httpOnly session cookie. A cookie-authenticated `POST`/`PUT`/`PATCH`/
`DELETE` without the matching `X-CSRF-Token` header returns
`403 csrf_failed`; one with an untrusted `Origin` returns
`403 csrf_origin_rejected`; the same request with both returns normally.
Because the API starts enforcing immediately, a browser still running an older
frontend bundle must be refreshed once after the deploy. Bearer API keys are
unaffected. The admin center's role/status changes appear in `GET
/api/v1/admin/audit` and cannot be updated or deleted (database trigger).

Administrative bootstrap:

```bash
cd services/api
python -m app.admin_cli promote analyst@example.com
```

## Scheduling alert evaluation

The in-process loop stays off in production. Instead, a scheduler can call:

```bash
curl -fsS -X POST https://klurien-terminal.vercel.app/api/v1/internal/alerts/evaluate \
  -H "Authorization: Bearer $CRON_SECRET"
```

With `CRON_SECRET` set on the Vercel project, a Vercel Cron entry works too
(Vercel sends `Authorization: Bearer $CRON_SECRET` and uses GET):

```json
{ "crons": [{ "path": "/api/v1/internal/alerts/evaluate", "schedule": "*/5 * * * *" }] }
```

Without `CRON_SECRET` the route returns `503 cron_not_configured`; with a wrong
secret it returns `401`. Events are still in-app only: delivery (email/webhook)
is a separate gap.

## Operational limitations (honest)

- **Alerts** are evaluated only if a scheduler calls the internal endpoint.
  `ALERTS_ENABLED=false` keeps the in-process loop off in production, and the
  current deployment does not yet configure a cron trigger.
- **Rate limiting** and the in-process TTL cache are per function instance;
  Redis is not configured in production.
- **Market data** still comes from unofficial public endpoints without
  redistribution rights (see [03-licensing.md](03-licensing.md)).
- **Binance** is blocked from the deployment region; crypto uses the CNBC
  fallback and the failure is visible in `/health`.
- There is no automated browser E2E in CI yet; `scripts/verify.sh` covers lint,
  types, tests and build.
- **Testnet execution:** live funded testnet order acceptance has not been
  demonstrated because the faucet requires a mainnet deposit from the same
  address; Klurien cannot fund or custody accounts. Submission/reconciliation
  paths against the real venue are exercised with an unfunded address (where the
  venue returns a structured rejection). Mainnet/real-money execution is
  hard-locked in code and the database; unlock requires legal/regulatory,
  independent-audit, authorization, operational-readiness and venue-terms gates
  (see [12-execution-architecture.md](12-execution-architecture.md)).
- **Wallet support:** EOA ownership proof (EIP-191) and browser-wallet EIP-712
  signing only; EIP-1271 smart-contract wallets are disclosed as not yet
  supported. No private key, seed phrase or signature is stored.
- **Background jobs:** research/auth rate limits and the in-process venue
  metadata cache are per-function-instance; Redis is not configured.
