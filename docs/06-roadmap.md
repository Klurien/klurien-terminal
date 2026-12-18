# 06 — Roadmap

Milestones are capability gates, not dates. A milestone ships only when its data
sources, provenance and failure states are real. Numbering follows the M2 master
directive (institutional foundation first).

## M1 — Market terminal (complete)

- [x] Monorepo, PostgreSQL schema + forward-only migrations.
- [x] Provider abstraction with CNBC, Nasdaq, Yahoo and Binance adapters.
- [x] Batch quotes with explicit per-symbol failures.
- [x] OHLCV history: daily/weekly/monthly and 1h/15m/5m/1m intraday;
      45s/15s/10s on crypto from aggregated 1-second bars (live window only).
- [x] Append-only bar persistence and provider fetch log.
- [x] Curated catalog (59 instruments) and local search.
- [x] Dark terminal UI with command search, chart controls, stats, watchlist,
      provenance rail, status bar and responsive layout.
- [x] Backend tests and clean lint/type/build for the web app.

Known M1 limits: public unofficial endpoints, ~2-year CNBC daily history,
Yahoo rate limits, no futures quotes, single user, `localStorage` preferences.

## M2 — Institutional foundation (in progress)

Landed in the first increment (see [07-m2-foundation.md](07-m2-foundation.md)):

- [x] Instrument master fields with verified venue metadata and nullable
      ISIN/FIGI/CUSIP (no invented identifiers).
- [x] Provider capability registry exposed by the Data Center API.
- [x] Data freshness from the provider fetch log.
- [x] Content-addressed bar sets (`sha256:` provenance hashes).
- [x] Users, scrypt password hashing, hashed session tokens, httpOnly cookies.
- [x] Server-side default watchlists with local fallback.
- [x] Saved workspace layouts.
- [x] Data Center UI and sign-in/registration UI.
- [x] Server-evaluated alerts with append-only trigger history and in-app
      delivery (advisory-locked background loop).
- [x] Global command palette covering instruments, application commands and
      recent instruments.
- [ ] Email/webhook delivery, scheduled research automation and WebSocket
      streams.
- [x] Multi-panel workspace foundation: two linked/focused panels with a
      resizable split and layout persistence.
- [ ] Tabs, dockable/draggable panels, more than two panels.
- [x] API keys with scopes and an admin center (role-gated).
- [x] Non-custodial wallet links: single-use EIP-191 ownership proof, active
      address uniqueness, audit events and two-step revocation.
- [x] Immutable order intents with deterministic risk checks (venue metadata,
      size/price precision, notional minimum/cap, leverage bound).
- [x] Browser-wallet signed Hyperliquid **testnet** limit orders via
      `@nktkas/hyperliquid` EIP-712 typed data; the API never signs or submits.
- [x] Browser-reported vs venue-confirmed provenance and reconciliation by
      cloid (`POST /info {type: "orderStatus"}`), including ambiguous
      `submission_unknown` transport outcomes.
- [x] Public capability/gate endpoint and hard mainnet lock in code plus the
      `order_intents.network = 'testnet'` database constraint; testnet mid
      reference proxied through the API with provenance.
- [ ] Legal/regulatory perimeter review, independent security audit,
      transaction-authorization review, operational readiness and venue
      commercial terms before any mainnet unlock (see
      [12-execution-architecture.md](12-execution-architecture.md)).
- [ ] Funded testnet acceptance demo (requires a user-funded testnet account;
      Klurien cannot fund or custody accounts).
- [ ] EIP-1271 smart-contract wallet verification (disclosed unsupported).
- [ ] Organizations and team-level RBAC enforcement.
- [x] Admin audit log (append-only) and CSRF-protected session writes
      (`X-CSRF-Token` + Origin validation).
- [ ] Email verification and password reset.
- [ ] CI, browser E2E suite in the repository, dependency scanning, backups.
- [ ] Licensed production market-data feed (external commercial dependency).

## P1 priority sequence (current)

P0 security hardening (done: role/session gate for admin writes,
`get_session_user` rejecting API keys on interactive routes, session-bound CSRF
tokens with Origin validation, and the append-only admin audit log; pending:
email verification/password reset, organization RBAC) → P1 wallet connectivity,
execution abstractions and testnet workflow (landed; see
[12-execution-architecture.md](12-execution-architecture.md)) → P2 trading
workspace UI and expanded intelligence (Categories, Screener modes, Heatmaps,
Exchanges, DeFi, News, multi-list Watchlist) → P3 production execution
readiness and regulatory review (gates in section 9 of the execution
architecture doc). Mainnet/real-money execution remains disabled until those
gates exist; preview/testnet execution is a development stage, not the product
end-state.

## M3 — Financial intelligence

- [x] Company profiles, filings and as-reported statements from SEC EDGAR.
- [x] Transparent financial ratios derived from same-period as-reported XBRL,
  with formulas, inputs, coverage and explicit missing/not-meaningful states.
- [ ] Standardized fundamentals, estimates and company descriptions.
- Corporate events, dividends/splits, ownership and filings.
- Economic indicators and central-bank data (FRED/ECB/World Bank adapters,
  keys required and reported as `not_configured` until then).
- Fixed-income basics: yield curves, duration, bond math.
- News and event intelligence with source attribution.
- Research document library with full-text search and citations.
- [x] Company comparison across 2-5 SEC filers with period-mismatch warnings.
- [x] Historical company trends and immutable, exportable company reports.
- [x] Comparability checks for fiscal calendars, period lengths, currency, taxonomy and restatements.
- [x] Honest screener over the stored SEC universe with explicit coverage limits.
- Transparent financial modelling and bulk SEC coverage expansion.

## M4 — Quantitative intelligence

- [x] Reproducibility substrate: stored runs with inputs, dataset hashes,
      assumptions, engine/model versions, result hash, report and verification.
- [x] Point-in-time snapshots: runs pin the immutable bar set they consumed, so
      replay is deterministic and live drift is reported separately.
- [x] Quant engine v1.1: returns, volatility, Sharpe, drawdown, correlation,
      downside deviation, Sortino, historical VaR/CVaR, win rate and drawdown
      duration; versioned engines replay old runs with their original code.
- [ ] Quant Lab breadth: regressions, stationarity/cointegration, factor models.
- Descriptive statistics, correlations, regressions, stationarity and
  cointegration tests.
- Portfolio analytics, risk metrics, scenario and stress analysis.
- Backtesting with explicit costs, slippage, out-of-sample and walk-forward
  evaluation and bias labelling.
- Independent implementations; vectorbt stays excluded while its Commons
  Clause applies.

## M5 — AI research system

- Research agent over controlled, typed tools.
- Specialized agents (market, fundamentals, macro, quant, risk, documents,
  synthesis).
- Evidence-linked answers, execution logs, token/cost monitoring and
  permissions.
- Research sessions, report generation and the reproducibility engine
  (question, dataset hashes, sources, calculations, assumptions, model version,
  final report).

## M6 — Institutional operations

- Organizations, team workspaces, enforced RBAC.
- Audit logs, API key management and data access policies.
- Alerts, monitoring, scheduled research and reporting.
- Admin center for users, providers, queues, errors and usage.
- PDF/CSV/XLSX/JSON exports with methodology and citations.

## M7 — Advanced market infrastructure

- Derivatives analytics, volatility surfaces, futures curves.
- Advanced fixed income and global coverage expansion.
- Paper trading and isolated broker connectivity interfaces.
- Enterprise deployment options. Live transaction execution remains a
  separate, gated project requiring legal, compliance, security and
  authorization review.

## Engineering invariants for every milestone

1. No fabricated data, no mock modules in the running product.
2. Every dataset carries provider, timestamps, instrument, currency, units,
   frequency, update frequency, license and quality status.
3. Delayed or historical data is never labelled live.
4. Missing data and provider failures are visible to the user.
5. Licenses are checked before a dependency ships.
6. Every feature is implemented end-to-end and tested before it is called done.
