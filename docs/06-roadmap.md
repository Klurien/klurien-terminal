# 06 — Roadmap

Milestones are capability gates, not dates. A milestone ships only when its
data sources, provenance and failure states are real.

## M1 — Market terminal (current, working)

- [x] Monorepo, PostgreSQL schema + forward-only migrations.
- [x] Provider abstraction with CNBC, Nasdaq, Yahoo and Binance adapters.
- [x] Batch quotes with explicit per-symbol failures.
- [x] OHLCV history: daily/weekly/monthly and 1h/15m intraday.
- [x] Append-only bar persistence and provider fetch log.
- [x] Curated catalog (59 instruments) and local search.
- [x] Dark terminal UI with command search (`⌘K` / `/`), chart controls,
      stats, watchlist, provenance rail, status bar, responsive layout.
- [x] Backend tests (47) and clean lint/type/build for the web app.
- [ ] Server-side watchlists and user accounts (moved to M5).
- [ ] Licensed production market-data feed (external dependency).

Known M1 limits: public unofficial endpoints, ~2-year CNBC daily history,
Yahoo rate limits, no futures quotes, single user, `localStorage` preferences.

## M2 — Economic, company and news intelligence

- Economic calendar and macro series (FRED/ECB/World Bank adapters; keys
  required, reported as `not_configured` until then).
- Company profiles, fundamentals and SEC filings (EDGAR adapter with a proper
  user agent).
- News ingestion with source, timestamp and sentiment provenance.
- Global search across instruments, companies, events and news.

## M3 — Quant and portfolio research

- Returns/risk analytics (independently implemented; QuantLib/Riskfolio/
  QuantStats may be adopted under their permissive licenses).
- Portfolio construction and backtesting. vectorbt stays out unless its
  Commons Clause is resolved or an independent engine is built.
- Derivatives modeling with a licensed feed (re-activates `ES=F`/`NQ=F`).

## M4 — AI research workspace

- Retrieval over filings/news/economic data with citations.
- Research notes, saved queries and reproducible prompts.
- Model/provider abstraction with explicit data-retention settings.

## M5 — Workspaces, auth and collaboration

- Users, sessions, RBAC, server-side watchlists and preferences.
- Shared workspaces, saved layouts and command palette actions.
- Audit trail for research actions.

## Engineering invariants for every milestone

1. No fabricated data, no mock modules in the running product.
2. Every dataset carries provider, timestamps, instrument, currency, units,
   frequency, update frequency, license and quality status.
3. Delayed or historical data is never labelled live.
4. Missing data and provider failures are visible to the user.
5. Licenses are checked before a dependency ships.
6. Tests and lint must pass before a milestone is called done.
