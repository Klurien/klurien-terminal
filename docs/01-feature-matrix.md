# 01 — Feature comparison

How the audited projects relate to Klurien's milestones. "Reference" means we
studied the capability; it does not mean code was reused.

| Capability | OpenBB | Fincept | vectorbt | Riskfolio | QuantStats | CCXT | Klurien M1 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Multi-provider market data | Yes | Yes | — | — | — | Crypto only | **Yes** (CNBC, Nasdaq, Yahoo, Binance) |
| Instrument search | Yes | Yes | — | — | — | Markets list | **Yes** (catalog + external Yahoo when available) |
| Quote snapshots | Yes | Yes | — | — | — | Yes | **Yes** (batch, delayed, labeled) |
| OHLCV history | Yes | Yes | Yes | Prices input | Prices input | Yes | **Yes** (daily/weekly/monthly + 1h/15m/5m/1m; sub-minute on crypto) |
| Candlestick charting | Yes | Yes | Plots | Plots | Plots | — | **Yes** (Lightweight Charts) |
| Explicit per-dataset provenance | Partial | Partial | No | No | No | Exchange metadata | **Yes** (mandatory envelope) |
| Provider health surface | Yes | Yes | — | — | — | Partial | **Yes** (`/health`, status bar) |
| Watchlist / preferences | Yes | Yes | — | — | — | — | **Yes** (local persistence; server-side later) |
| Backtesting | Extension | No | **Core** | — | — | — | M4 (deferred) |
| Portfolio optimization | Extension | Partial | Partial | **Core** | Partial | — | M4 (deferred) |
| Performance reports | Extension | Partial | Partial | Partial | **Core** | — | M4 (deferred) |
| Macro / company / news intelligence | Yes | Yes | — | — | — | — | M3 (deferred) |
| AI research assistant | Yes | Yes | — | — | — | — | M5 (deferred) |
| Workspaces / auth / RBAC | Yes | Desktop-local | — | — | — | API keys | M6 (deferred; per-user sessions landed in M2) |

## M1 scope boundary

M1 delivers a real, usable market screen:

- curated catalog and search,
- delayed quote snapshots,
- historical candles with volume,
- provenance panel for every displayed number,
- watchlist and UI preferences,
- health/status surface.

It deliberately does **not** include economic calendars, company fundamentals,
filings, news, backtesting, portfolios, AI chat or user accounts. The navigation
marks those modules with their milestone instead of rendering fake screens.
