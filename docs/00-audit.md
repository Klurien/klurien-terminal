# 00 — Open-source audit

Goal: understand what each project actually does, what its license permits,
and which ideas Klurien should independently implement. Versions and licenses
below were verified from the projects' source trees / package metadata, not from
memory.

| Project | Verified version | License | What it is | What Klurien takes from it |
| --- | --- | --- | --- | --- |
| OpenBB | 5.0.0 | Apache-2.0 | Open-source financial data platform with a provider abstraction layer and a research workspace | Provider abstraction and multi-source routing ideas. No code embedded in M1. |
| Fincept Terminal | current HEAD | AGPL-3.0 | C++20/Qt6 desktop terminal with embedded Python analytics | Functional reference for information density and module layout only. No code copied (AGPL obligations avoided). |
| TradingView Lightweight Charts | 5.4.0 | Apache-2.0 + attribution requirement | Canvas charting library | M1 dependency for candle/volume rendering; superseded by Apache ECharts (see note 4). |
| QuantLib | 1.44 | Modified BSD | Pricing, curves, instruments and risk analytics | Reference for quantitative concepts; not used in M1. |
| vectorbt | 1.2.2 | Apache-2.0 **with Commons Clause** | Vectorized backtesting and strategy research | Excluded from shipped product: Commons Clause restricts selling. Revisit with a commercial license or an independent implementation. |
| Riskfolio-Lib | 7.4.1 | BSD-3-Clause | Portfolio optimization and risk measures | Candidate for the portfolio milestone; not used in M1. |
| QuantStats | 0.0.86 | Apache-2.0 | Portfolio performance and tear-sheet analytics | Candidate for analytics reports; not used in M1. |
| CCXT | 4.5.97 | MIT | Unified crypto exchange API | Reference for exchange adapter design; M1 talks to Binance directly with an in-house adapter. |

## Findings that changed the plan

1. **OpenBB is Apache-2.0, not AGPL.** This permits reuse with notice, but M1
   does not embed it: the provider layer was written in-house to keep the
   provenance contract explicit.
2. **Fincept is AGPL-3.0.** It is treated as a black-box UX reference. No
   source, assets or schema were copied.
3. **vectorbt's Commons Clause** makes it unsafe to ship in a commercial
   product without a license. It is deliberately absent from the dependency
   tree.
4. **Chart renderer licensing changed after the audit.** M1 used TradingView
   Lightweight Charts with a required visible attribution. It has since been
   replaced by Apache ECharts (Apache-2.0), which requires preserving the
   NOTICE/copyright text but no visible UI badge.

## Free-data reality (verified during the audit)

- Yahoo Finance's chart endpoint returned repeated `HTTP 429` from this
  environment. It remains a fallback, never the primary source.
- CNBC's public chart/quote endpoints cover equities, ETFs, indices, FX,
  futures, yields and crypto. Daily history is effectively truncated to about
  two years and ranges are coarse (e.g. a "1M" request returns roughly a year
  of bars, which the adapter filters).
- Nasdaq's public history endpoint provides deeper US daily data and is the
  first choice for US equities/ETFs.
- Binance is the primary source for the catalogued crypto pairs.
- Direct futures such as `ES=F`/`NQ=F` have no working free source here and are
  deactivated in the catalog (migration 002); derivative modeling is deferred.

These are **unofficial endpoints**, not licensed feeds. M1 labels every
response accordingly.
