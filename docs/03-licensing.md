# 03 — Licensing constraints

This document records what each dependency permits and what Klurien must do to
stay compliant. It is an engineering record, not legal advice.

## Direct dependencies (M1)

| Component | License | Obligations / constraints |
| --- | --- | --- |
| Next.js 16.5.1 | MIT | Keep copyright/license notice. |
| React 19.3.1 / React DOM | MIT | Keep notice. |
| Tailwind CSS 4.3.3 | MIT | Keep notice. |
| TradingView Lightweight Charts 5.4.0 | Apache-2.0 | Preserve NOTICE; provide attribution and a public link to TradingView. The UI footer shows "Charts by TradingView" linking to `https://www.tradingview.com/`. |
| FastAPI | MIT | Keep notice. |
| Uvicorn | BSD-3-Clause | Keep notice. |
| SQLAlchemy | MIT | Keep notice. |
| psycopg | LGPL-3.0 (with exceptions) | Used unmodified as a library; keep notice. |
| Pydantic / pydantic-settings | MIT | Keep notice. |
| httpx | BSD-3-Clause | Keep notice. |
| Redis client | MIT | Keep notice (used only when Redis is configured). |
| orjson | Apache-2.0 / MIT (dual) | Keep notice. |
| pytest, ruff | MIT | Development only. |

## Audited but not shipped in M1

| Project | License | Decision |
| --- | --- | --- |
| OpenBB 5.0.0 | Apache-2.0 | Not embedded. If adopted later, preserve NOTICE and any modified-file notices. |
| Fincept Terminal | **AGPL-3.0** | Reference only. No code copied. Embedding it would require releasing the combined work under AGPL. |
| vectorbt 1.2.2 | Apache-2.0 **+ Commons Clause** | Excluded. Commons Clause forbids selling software "whose value derives entirely or substantially" from it. Requires a commercial license or independent implementation before shipping. |
| QuantLib 1.44 | Modified BSD | Safe to adopt later; keep notice. |
| Riskfolio-Lib 7.4.1 | BSD-3-Clause | Safe to adopt later; keep notice. |
| QuantStats 0.0.86 | Apache-2.0 | Safe to adopt later; keep notice. |
| CCXT 4.5.97 | MIT | Safe to adopt later; keep notice. |

## Market-data licensing (the real constraint)

Market data is licensed separately from the code that displays it.

| Source | M1 usage | Redistribution |
| --- | --- | --- |
| CNBC public endpoints | Primary for indices, FX, commodities, non-US equities, crypto fallback | **Prohibited.** Undocumented public website endpoints. |
| Nasdaq public endpoints | Primary for US equity/ETF daily history | **Prohibited.** Undocumented public website endpoints. |
| Yahoo Finance chart/search | Fallback / external search only | **Prohibited.** Unofficial API, no SLA. |
| Binance public API | Primary for crypto | Check Binance terms; public endpoints are rate-limited with no SLA. |

Every API response includes:

```json
"license": {
  "name": "...",
  "redistribution": "prohibited",
  "terms_url": "...",
  "attribution": "...",
  "note": "..."
}
```

The provenance rail shows this to the user. Production use requires licensed
market-data vendors (e.g. exchange feeds, Polygon, Databento, ICE, Refinitiv)
with redistribution rights; the code's provider interface is designed to accept
them without changing the UI contract.

## Repository license

Klurien Terminal's own source license has not been chosen yet. Until one is
added, it is "all rights reserved" by the author. Third-party notices remain in
force regardless.
