# 07 — M2 Institutional Foundation

Master directive: turn Klurien from a working M1 market dashboard into dependable,
extensible institutional infrastructure. This document is the audit record and the
M2 plan. It is updated as work lands; only verified items are marked done.

## 1. Repository audit (verified 2026-12-13, HEAD `f03d110`)

### Genuinely working

- FastAPI service with health, instruments, market and meta routes.
- Provider adapters (CNBC, Nasdaq, Yahoo, Binance) with fallback, validation,
  explicit errors and provider health checks.
- OHLCV daily/weekly/monthly and 1h/15m/5m/1m intraday (45s/15s/10s on
  crypto from 1-second bars); quote and batch quote.
- Append-only `bar_sets`/`price_bars`, `provider_fetches` log, forward-only
  migrations under an advisory lock.
- Provenance envelope on every market response.
- Next.js terminal: charting, command search, watchlist (local), provenance rail,
  status bar, responsive layout.
- 47 backend tests; eslint, `tsc --noEmit` and `next build` clean.

### Partially implemented

- **Search** — local catalog works; external Yahoo search is rate-limited from
  this network and surfaces a warning.
- **Provider health** — live checks exist, but no data-freshness record, no
  capability matrix, no per-provider license/coverage surface.
- **Multi-asset catalog** — metadata exists, actual coverage depends on the
  provider; derivatives are deactivated.
- **Fixed income** — bond ETFs and the 10Y yield index only.
- **Health** — first call can take ~5 s because providers are probed inline;
  results are cached for 300 s.

### Placeholder / absent

- **Auth, users, RBAC** — none. All state is anonymous.
- **Server-side watchlists / saved workspaces** — none; `localStorage` only.
- **Instrument master** beyond symbol/name/class/exchange/currency/units.
- **Data snapshots / reproducibility** — no content hashes or saved research runs.
- **Data Center UI** and provider capability registry.
- Navigation entries for M2/M3 modules are static labels, not fake screens.

### Architecturally weak

- No identity boundary: any future per-user feature has nothing to attach to.
- Provider metadata says what a provider *is*, not what it *supports*; routing is
  hard-coded in `MarketService`.
- No freshness signal: health says "reachable", not "data is current".
- `provider_fetches` grows without retention policy.
- Rate limiting is per-process (documented).
- No CI, no browser E2E suite, no dependency scanning, no backup procedure.

### Security / reliability / licensing risks

1. Unofficial public market-data endpoints with no redistribution rights
   (documented in every response; production requires a licensed feed).
2. No authentication or authorization surface yet.
3. Session/secret handling must be designed before any user state is stored.
4. No database backup/restore procedure documented.
5. Provider rate limits can stall a request; timeouts are bounded but visible.

### Retain

Provenance contract, provider abstraction, append-only bar storage, forward-only
migrations, explicit failure states, the terminal UI language and the M1 tests.

## 2. M2 scope for this increment (prioritized)

Ordered by dependency; each item must be end-to-end (schema → service → route →
validation → UI → states → tests → docs).

| # | Workstream | Depends on | Acceptance criteria |
|---|---|---|---|
| 1 | Git checkpoint + audit | M1 | HEAD is the M1 commit; tree clean |
| 2 | Instrument master fields | 1 | Migration adds nullable identity fields (ISIN/FIGI/CUSIP/country/timezone/calendar/type/data status); catalog rows carry verified exchange metadata; no invented identifiers |
| 3 | Provider capability registry | 1 | Every provider declares datasets, asset classes, intervals, real-time capability, redistribution and authentication needs; exposed by `/api/v1/meta/providers` |
| 4 | Data freshness | 3 | Last success/attempt/error per provider read from `provider_fetches`; surfaced in the Data Center |
| 5 | Content-addressed bar sets | 1 | New bar sets store a SHA-256 of the canonical bar payload; provenance exposes `content_hash`; cached responses preserve it |
| 6 | Identity foundation | 2 | `users`, `sessions` tables; scrypt password hashing; opaque httpOnly cookie sessions (hashed at rest); register/login/logout/me; authorization dependency |
| 7 | Server-side watchlists | 6 | Default watchlist per user; item CRUD; cross-user access returns 404; frontend syncs when signed in and falls back to local storage when signed out |
| 8 | Saved workspaces | 6 | Layout JSON CRUD per user; cross-user access returns 404; frontend can save/load the active layout |
| 9 | Data Center UI | 3, 4 | Provider cards show capabilities, health, freshness, latency, license and redistribution; no fabricated provider entries |
| 10 | Documentation + verification | all | Tests, lint, type-check, build; schema and architecture docs updated; commit made |

## 3. Explicitly deferred from this increment

- Server-side alerts/automation, WebSockets, research documents, fundamentals,
  macro, fixed-income analytics, Quant Lab, portfolio/risk, AI agents, RBAC
  organizations, API keys, admin center, reporting/export.
- Multi-panel dockable workspace (foundation only if the above land cleanly).
- Licensed production data feed (external commercial dependency).

These stay visible in the roadmap as not implemented; no placeholder screen will
pretend otherwise.

## 4. Design decisions

- **Sessions are cookies, not localStorage tokens.** The API sets an httpOnly,
  SameSite=Lax cookie; only a SHA-256 hash of the token is stored. A companion
  readable `klurien_csrf` cookie carries a session-bound token that the web
  client echoes in `X-CSRF-Token` on state-changing requests, and unsafe
  requests with a browser `Origin` must come from a trusted origin. Bearer
  tokens remain accepted for programmatic clients and are not subject to CSRF
  (they are not ambient credentials). CORS credentials are enabled for the
  explicit dev origins.
- **Passwords use scrypt** (stdlib, per-user salt, stored with parameters) so no
  new dependency is required. Password length and email normalization are
  validated server-side.
- **Authorization is enforced in the query**, not just the UI: every watchlist
  and workspace read is scoped by `user_id`; foreign ids return 404.
- **Instrument identity is never guessed.** New identifier columns are nullable
  and only verified values are populated.
- **Content hashes** are computed over canonical JSON (sorted keys, explicit
  UTC timestamps) of the stored bars, so a dataset can be re-verified later.
- **Provider capabilities are declarations reviewed by a test**: a provider
  cannot silently claim a capability it does not implement.

## 5. Status

### Landed and verified (commit for this increment)

| Workstream | Result |
|---|---|
| Instrument master | Migration 004 adds nullable `isin`/`figi`/`cusip`, `country`, `timezone`, `trading_calendar`, `instrument_type`, `data_status` + note, `updated_at`. Catalog rows carry verified venue metadata. Identifiers remain `null` because no verified source is in the repository; nothing was invented. |
| Provider capability registry | Every adapter declares asset classes, intervals, real-time class, authentication, redistribution, historical depth and notes. `/api/v1/meta/providers` exposes them. A test asserts no provider claims licensed real-time data or a redistribution policy inconsistent with its license. |
| Data freshness | `provider_freshness()` derives last attempt, last success, age and fresh/stale/unknown from `provider_fetches`. Exposed in the Data Center and `/health`. |
| Content-addressed bar sets | New bar sets store `sha256:` hashes of the canonical bar payload (values at DB scale, second-precision UTC). Provenance exposes `content_hash`. A test verifies the hash survives the float → NUMERIC → Decimal round trip. Pre-M2 rows stay `null` and are labelled unavailable rather than re-hashed. |
| Identity | `users` + `sessions`. scrypt password hashing with stored parameters; opaque tokens stored only as SHA-256; httpOnly SameSite=Lax cookie sessions; session-bound CSRF token on unsafe cookie-authenticated requests; trusted-Origin check; bearer tokens accepted for API clients; per-IP/identity throttle on login/registration. |
| Watchlists | Default watchlist created per user; replace-items API; 50-symbol cap and symbol validation; cross-user access returns 404. Frontend syncs when signed in and falls back to `localStorage` when signed out. |
| Workspaces | Saved layout JSON per user (64 KB cap); CRUD; cross-user 404. Frontend saves/loads the active symbol, interval, range and watchlist. |
| Data Center UI | Provider cards with health, freshness, capabilities, latency, license/redistribution and terms links. No fabricated providers. |

### Verification evidence

- Backend: **57 tests pass** (`pytest`), `ruff check app tests` clean.
- Frontend: `eslint` clean, `tsc --noEmit` clean, `next build` succeeds.
- Browser E2E (Playwright, local): register → session chip; default watchlist pushed to the server; Data Center shows CNBC/NASDAQ/BINANCE/YAHOO with honest health/freshness; save + load workspace; sign out; **no console errors**, no horizontal overflow at 1600 px.
- Live API smoke: instrument master, provider directory, register/me/logout, watchlist replace, workspace create/list/delete, and a fresh OHLCV response with a `sha256:` content hash.

### Known limitations of this increment

- Session writes now require a session-bound CSRF token (`X-CSRF-Token`) plus a
  trusted `Origin` when the browser sends one; the earlier SameSite=Lax-only
  mitigation was superseded after this increment.
- Registration is open by default (`ALLOW_OPEN_REGISTRATION`); production deployments should disable it or add invitations.
- Roles are stored but not enforced beyond owner-scoped resources; organizations/RBAC arrive in M6.
- The auth throttle and request limiter are per-process (documented in code).
- No email verification, password reset or account recovery yet.
- `provider_fetches` has no retention/archival policy.
- Multi-panel dockable workspace, WebSockets, API keys and the admin center remain M2 work for a later increment.
- Market data is still sourced from unofficial public endpoints with no redistribution rights.

## 6. Increment 2: server-side alerts

### What landed

- Migration `005_alerts.sql`: `alerts` (owner, symbol, kind, threshold,
  cooldown, active flag, last trigger) and append-only `alert_events`
  (observed value, quote price, change %, provider, message, delivery flag).
- `app/services/alerts.py`: rule evaluation against real quotes from
  `MarketService`, per-symbol quote reuse, cooldown suppression, failure
  isolation, and a background loop guarded by a PostgreSQL advisory lock so
  multiple API workers cannot double-fire.
- Rule kinds: price above/below; session change % above; session change %
  below a negative threshold.
- API: create/list/update/delete rules (owner-scoped, 404 across users),
  recent trigger events.
- Frontend Alerts panel: create rules for the active symbol, pause/resume,
  delete, and trigger history with provider and observed values.
- Delivery is explicitly **in-app only**: there is no email or webhook
  transport, so events are stored with `delivered = false` and labelled.

### Verification

- Backend: **64 tests pass**, `ruff` clean. Alert tests cover trigger,
  cooldown, price-below, %-change rules, inactive rules, provider failure
  isolation, API CRUD and cross-user isolation.
- Frontend: eslint, `tsc --noEmit` and `next build` pass.
- Browser E2E: created an AAPL price-above rule; the server loop evaluated it
  against a real CNBC quote (338.65) and the panel displayed the event with
  `delivery in-app only`; no console errors.

### Limitations

- One evaluation process at a time (advisory lock); horizontal scaling needs
  a real queue/worker (Celery/Redis) and that is deferred.
- Quotes are delayed public data; alert triggers inherit that limitation.
- No email/webhook/push delivery, no alert editing UI beyond pause/delete,
  no per-rule notification preferences.
- Evaluation interval is 30 s (configurable); no intraday tick-level rules.

## 7. Increment 3: global command system

- The command palette now searches three kinds of targets in one keyboard-
  navigable list: catalog/external instruments, application commands (Data
  Center, Alerts, Workspaces, Account, Refresh, Sign out) and recently viewed
  instruments (persisted locally).
- Commands are filtered by label, hint and keywords; sections are labelled;
  `aria-activedescendant` follows the active option.
- The search input is focused synchronously on open, so fast typists do not
  lose the first characters.
- Yahoo external search is capped at a 2 s timeout: the local catalog result
  is never held hostage by an unhealthy external provider (the warning still
  appears when it fails).

Verified in the browser: command filtering, opening the Data Center and Alerts
from the palette, searching and selecting BTC-USD, and the RECENT section
appearing afterwards; no console errors.

## 8. Increment 4: multi-panel workspace foundation

- Two chart panels (A primary, B comparison) with independent symbol,
  interval and range; panel B can be opened/closed from the workspace bar,
  the command palette or `Alt+2`.
- Focus model: the watchlist, global search and instrument header act on the
  focused panel (`Alt+1` / `Alt+2`). The provenance rail and status bar follow
  the focused panel.
- Optional symbol linking (`Alt+L`): selecting an instrument updates both
  panels when enabled.
- Resizable side-by-side split: pointer-drag divider, clamped to 25–75%,
  persisted locally.
- Layouts saved through the workspace API now include both panels, the split
  ratio, link state and focus.
- Fixed a real persistence bug found while testing: `usePersistentState`
  could overwrite stored preferences with defaults on reload under React
  StrictMode. It now reads once per key and persists only explicit setter
  calls.

Verified in the browser: split/focus/per-panel symbols, linked updates,
splitter drag, Alt+1 focus, mobile single-column fallback with no horizontal
overflow, state survival across reload, no console errors.

Remaining: more than two panels, tabs, dock/drag reordering, panel-level
context menus and research notes.

## 9. Increment 5: API keys, scopes and admin center

- Migration `006_api_keys.sql`: user-owned keys with public prefix, SHA-256
  hash (raw secret never stored), scopes, expiry and revocation.
- Key format `klk_<prefix>_<secret>`; authentication accepts
  `Authorization: Bearer <key>` alongside session cookies. A parsing bug
  (secrets containing underscores) was found by the scope test and fixed with
  a bounded split.
- Scope enforcement: read-only keys can read but receive 403 on watchlist,
  workspace, alert and key mutations; write keys and sessions may mutate.
- Admin center: `/api/v1/admin/{overview,users,fetches}` plus
  `PATCH /admin/users/{id}`, gated by the `admin` role. Self-demotion and
  self-deactivation are refused. `python -m app.admin_cli promote|demote`
  bootstraps roles.
- Frontend: API Keys panel (create with scopes/expiry, one-time secret with
  copy, revoke) and Admin Center (operational counts, user role/active
  controls, recent provider fetch log), reachable from the command palette.
- Verified in the browser with a real admin account: key creation and
  one-time display, admin stats from operational tables, user list, 100 fetch
  rows, no console errors. Backend: 67 tests pass, `ruff` clean.

Remaining: organizations/team RBAC, API key
rotation, per-key rate limits, email verification and password reset.
