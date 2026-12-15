# 11 — Quant Lab

Quant Lab is the M6 quantitative-research surface. It runs on the same
Reproducible Research Engine as the base quant analyses: every calculation is
stored with its inputs, pinned dataset snapshots, assumptions, engine version,
result hash and a replayable result.

Engine identity: `klurien-quant-lab` version `1.0.0`. Runs use
`research_runs.kind = "quant_lab"`; migration `010_quant_lab.sql` extends the
kind check forward-only.

## Input contract

| Item | v1 contract |
|---|---|
| Interval | `1d` only |
| Ranges | `1mo`, `3mo`, `6mo`, `1y` |
| Symbols | 1–3, canonicalized and de-duplicated |
| Correlation / regression | At least 2 symbols |
| Data source | Existing `MarketService` providers and append-only `bar_sets` |
| Missing dates | Excluded, never filled |
| Missing dataset | Explicit error (`Missing datasets for: …`) |
| Non-positive close/open | Explicit error; returns and fills are undefined |
| Expensive work | Bounded by 3 symbols, one year of daily bars and fixed rolling windows (5–200) |

Statistics and volatility use each symbol's own dates. Correlation,
regression, risk and backtesting use only dates common to all selected symbols.

## Analyses

### Statistical Analysis

Per symbol: observations, start/end, first/last close, cumulative return, mean
daily return, daily standard deviation, annualized volatility, Sharpe
(rf = 0), Sortino (rf = 0), downside deviation, maximum drawdown and duration,
historical 1-day VaR/CVaR at 95%, win rate, best/worst day, skewness and excess
kurtosis. Jarque–Bera, lags 1–5 autocorrelation and a constant, one-lag ADF test
on log closes are reported separately. ADF critical values are asymptotic
MacKinnon values and the test uses a fixed one-lag specification.

### Correlation Explorer

- Pearson: `cov(a,b) / (stdev(a) * stdev(b))`.
- Spearman: Pearson correlation of average ranks.
- Covariance matrix via pair details.
- Trailing rolling Pearson correlation for a configurable window.
- Pair table reports common-date observations, Pearson, Spearman and
  covariance. Fewer than three observations yields `null`, not a fabricated
  coefficient.

### Volatility Lab

Full-sample and rolling annualized volatility:
`stdev(daily returns) * sqrt(252)`.

The rolling series uses a configurable window. Regime is the current rolling
value compared with the sample median of rolling values (`above median`,
`at or below median`, or `insufficient rolling history`). Volatility is a
sample statistic, not a forecast.

### Regression Lab

OLS with an intercept on same-day, common-date returns. The first symbol is the
dependent variable; the remaining symbols are regressors.

`beta = (X'X)^-1 X'y`

Reported: coefficients, standard errors, t statistics, two-tailed p-values,
R², adjusted R², F statistic and p-value, residual standard deviation,
Durbin–Watson statistic and a residual series. The design fails explicitly if
it is singular or has too few observations. Association is not causation;
autocorrelation, heteroskedasticity and omitted variables are not corrected.

### Risk Analytics

Per symbol: annualized volatility, Sharpe (rf = 0), Sortino (rf = 0),
drawdown series, max drawdown and duration, historical VaR/CVaR at 95%, win
rate, best/worst day, skew and excess kurtosis.

For two or more symbols, an equal-weight, daily-rebalanced portfolio is also
reported: annualized volatility, historical VaR 95, CVaR 95 and pairwise
Pearson correlations. No portfolio transaction costs are applied; this is
stated in the result.

### Backtest Studio

Strategy templates:

| Strategy | Signal |
|---|---|
| `sma_crossover` | Long when fast SMA > slow SMA |
| `momentum` | Long when close is above close N bars ago |
| `mean_reversion` | Enter when close is below the moving average by an entry percentage; exit at the average |

Execution contract:

- Long only, no leverage or shorting.
- Capital is split equally across selected symbols; each symbol is a fully
  invested sleeve with fractional shares.
- A signal formed at close `t` is executed at open `t+1`.
- Slippage and transaction costs are applied in basis points on both sides.
- The final position is liquidated at the final close; the trade table records
  the exit reason.
- The benchmark is equal-weight buy-and-hold from the first open to the last
  close with the same cost model.
- At least 40 common bars are required.

Reported: equity curve, drawdown, final equity, total return, CAGR, annualized
volatility, Sharpe, max drawdown, win rate, profit factor, exposure, fees paid,
trade count and a full trade ledger. Warnings explicitly disclose the selected
universe (not survivorship-free), next-open execution, omitted dividends,
taxes, borrow and liquidity, long-only assumptions and common-date exclusion.

Look-ahead is prevented by construction and covered by a test that changes
future bars and asserts earlier trades are unchanged.

## Reproducibility record

Each run stores:

- run ID and creation timestamp;
- `kind = quant_lab`, engine and engine version;
- `inputs`: analysis, canonical symbols, interval, range and parameters;
- pinned sources with provider, `bar_set_id`, content hash and retrieval time;
- dataset hashes;
- assumptions and named calculations;
- result JSON and canonical SHA-256 result hash;
- generated markdown report;
- verification status, time, hash and detail.

`POST /api/v1/research/runs/{id}/verify?include_live=false` replays the stored
snapshot without any provider call. `include_live=true` additionally refetches
the inputs and reports drift separately. Replay dispatches on the stored engine
version and run kind; it never silently recomputes a lab run with another
engine.

## API

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /api/v1/research/runs/lab` | write | Run and save a Quant Lab analysis |
| `GET /api/v1/research/lab/capabilities` | public | Analyses, strategies, ranges, limits and limitations |
| `GET /api/v1/research/runs` | read | List saved runs |
| `GET /api/v1/research/runs/{id}` | read | Full saved run |
| `POST /api/v1/research/runs/{id}/verify` | write | Replay snapshot and optionally check live drift |

Example:

```json
{
  "analysis": "backtest",
  "symbols": ["AAPL"],
  "range": "1y",
  "title": "AAPL SMA 10/30 net of costs",
  "question": "Does the trend template survive costs?",
  "params": {
    "strategy": "sma_crossover",
    "fast": 10,
    "slow": 30,
    "initial_capital": 100000,
    "cost_bps": 10,
    "slippage_bps": 5
  }
}
```

Runs are owner-scoped. Another user receives 404. Existing write auth,
session, CSRF and rate-limit behavior is preserved; no provider secret is
returned.

## UI

The dedicated **QUANT LAB** workspace tab contains:

- rail navigation: Overview, Statistics, Correlation, Volatility, Regression,
  Risk, Backtest Studio, Strategy Library, Experiment History;
- a configuration form whose visible controls all drive the request;
- result summary cards, warnings, SVG chart series, generic tables,
  assumptions, calculations, provenance and the generated report;
- **REPLAY SNAPSHOT** and **OPEN IN RESEARCH LOG** actions;
- recent lab runs and saved history;
- empty, loading, error and not-signed-in states.

The **RESEARCH LOG** tab renders saved lab runs with the same summary, series,
tables and methodology, plus snapshot/live verification controls.

## Verification performed

- Backend: statistical primitives, OLS recovery, ADF mean reversion,
  common-date alignment, next-open execution, cost impact, future-bar
  isolation, deterministic result hashes, missing datasets, invalid
  parameters, non-positive closes, pinned snapshots, replay, owner scoping and
  authentication.
- Full backend suite, `ruff`, web lint, `tsc` and the Next production build.
- Browser: statistics, correlation, regression, risk and backtest runs; replay
  from the pinned snapshot; reopening the saved run in the Research Log. No
  console errors.

## Limitations

- Daily bars only; no intraday, tick or order-book data.
- No survivorship-free universe, delisting returns, shorting, leverage,
  margin, borrow, dividends, taxes, market impact or liquidity model.
- Fractional shares are assumed; no lot sizes or venue rules.
- Backtest fills use the next open with a flat bps cost/slippage model, not a
  matching engine.
- Regressions are same-day and do not correct for autocorrelation,
  heteroskedasticity, non-normality or endogeneity.
- ADF is a fixed one-lag specification with asymptotic critical values; it is
  not a full lag-selection procedure.
- VaR/CVaR are historical sample quantiles, not model-based forecasts.
- Rolling windows are fixed to observed daily bars; missing dates are excluded.
- Data licensing remains research/prototype only. Redistribution of raw
  provider market data is not licensed.
- No export/share of lab results yet; the Research Log is the history surface.
