# 04 — Data provenance contract

Every market response from the Klurien API is an envelope:

```json
{
  "data": { "...": "provider-returned values only" },
  "meta": {
    "provider": "cnbc",
    "provider_name": "CNBC public market data (unofficial endpoints)",
    "dataset": "market.ohlcv",
    "instrument": {
      "symbol": "^GSPC", "name": "S&P 500", "asset_class": "index",
      "exchange": "CBOE", "currency": "USD", "units": "index_points",
      "in_catalog": true
    },
    "retrieved_at": "2026-12-13T09:00:12Z",
    "served_at": "2026-12-13T09:00:12Z",
    "observation_start": "2024-12-16T00:00:00Z",
    "observation_end": "2026-12-11T00:00:00Z",
    "currency": "USD",
    "units": "index_points",
    "frequency": "1d",
    "content_hash": "sha256:57e3dd12…",
    "update_frequency": "daily after exchange close",
    "delay": "end_of_day",
    "is_live": false,
    "cache": "miss",
    "quality": { "status": "ok", "rows": 499, "excluded_rows": 0 },
    "warnings": [],
    "license": { "name": "...", "redistribution": "prohibited", "terms_url": "..." },
    "provider_homepage": "https://www.cnbc.com"
  }
}
```

## Required fields

| Field | Meaning |
| --- | --- |
| `provider` / `provider_name` | Machine id and human name of the source. |
| `dataset` | Namespaced dataset (`market.ohlcv`, `market.quote`, …). |
| `instrument` | Symbol, display name, asset class, exchange, currency, units, catalog membership. |
| `retrieved_at` | When Klurien fetched the data (UTC, ISO-8601). |
| `served_at` | When the response was assembled (UTC). |
| `observation_start` / `observation_end` | The actual time span of the returned bars. |
| `frequency` / `update_frequency` | Bar interval and the provider's expected cadence. |
| `content_hash` | `sha256:` over the canonical bar payload (symbol, interval, time format, timestamps and 8-decimal values). Identifies the dataset content independently of fetch time. |
| `delay` | `end_of_day`, `delayed`, `delayed_or_realtime_unverified`, `near_realtime_public`, `indicative_delayed`. |
| `is_live` | Always `false` in M1: no source is verified real-time. |
| `cache` | `miss`, `db_hit` or `cache_hit`. |
| `quality` | Status (`ok`/`degraded`/`partial`/`error`), row counts, rejected/duplicate counts, checks. |
| `warnings` | Provider-specific caveats (aggregation, skipped rows, truncation, unofficial endpoint…). |
| `license` | Name, redistribution policy, terms URL, attribution, note. |

## Rules enforced in code

1. **No fabrication.** Bars are only created from provider rows that pass OHLC
   validation. Missing rows are skipped and counted, never interpolated or
   forward-filled.
2. **No silent overwrite.** Each fetch creates a new `bar_sets` row; history is
   append-only.
3. **No live mislabeling.** Daily closed-session equity/ETF/index bars are
   `end_of_day`; crypto daily candles from Binance are
   `near_realtime_public` (continuous market, partial candle possible);
   intraday public feeds are `delayed`.
4. **Failures are first-class.** Every provider attempt writes a
   `provider_fetches` row (`ok`/`error`, latency, error code/detail). A batch
   quote response lists per-symbol errors instead of dropping them.
5. **Time is explicit.** All timestamps are UTC ISO-8601 with a `Z` suffix.
   Daily bars use exchange-local business dates converted to UTC midnight;
   intraday bars are epoch seconds.
6. **Currency and units are explicit.** FX uses `exchange_rate`, the 10-year
   yield uses `percent`, indices use `index_points`, everything else `price`.

## Reproducibility

Every new bar set is content-addressed. The hash is computed from values
formatted at the database's 8-decimal scale and timestamps at second-precision
UTC, so a hash recomputed from stored `NUMERIC` values matches the hash recorded
at ingestion. Two fetches of the same content share a hash but keep separate
provenance rows (provider, retrieval time, latency); a changed value produces a
different hash. Pre-M2 bar sets have no hash and are displayed as
"unavailable (pre-M2)" rather than being hashed retroactively.

This is the substrate for the Research Reproducibility Engine: a future
research run can reference exact bar-set hashes, document snapshots and model
versions and be re-verified later.

## Quality checks currently emitted

- `ohlc_present`
- `prices_positive`
- `high_low_consistent`
- `timestamps_unique`
- `timestamps_ascending`

When a check rejects rows, `quality.status` becomes `degraded` and
`excluded_rows` / `duplicate_rows` explain why. For example, FX daily series
commonly contain malformed Sunday-session rows; the adapter skips them and says
so.

## Known limitations

- Public endpoints are rate-limited and can disappear without notice.
- CNBC daily history is truncated to roughly two years for long ranges.
- Yahoo's chart/search endpoints may return 429 from some networks; the UI
  surfaces the warning instead of hiding it.
- Futures such as `ES=F`/`NQ=F` are not available from the free sources and are
  deactivated.
- M1 has no real-time entitlements, no corporate-action pipeline, and no
  point-in-time fundamentals.
