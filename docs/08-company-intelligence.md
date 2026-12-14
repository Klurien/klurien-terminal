# 08 — Company intelligence (SEC EDGAR)

First M3 slice: real company research from official U.S. SEC filings, with the
same provenance rules as market data.

## What it does

For a symbol with an SEC filer record (e.g. `AAPL`, `MSFT`):

- **Profile** from the SEC submissions API: legal name, CIK, tickers,
  exchanges, SIC industry, state of incorporation, fiscal year end, filer
  category, website and latest filing.
- **Filings** from the submissions feed: accession number, form, filed/report
  dates, description, primary document and a direct EDGAR archive URL.
- **Statements** from the XBRL company-facts API: as-reported US-GAAP values
  for revenue, gross profit, operating income, net income, diluted EPS,
  assets, liabilities, equity, operating cash flow, capex, current assets,
  current liabilities, inventory, cash and dividends paid, annually or
  quarterly.
- **Financial ratios** derived from those same-period facts: margins, free
  cash flow margin, return on assets/equity, liabilities/equity, current and
  quick ratios, asset turnover, capex intensity, dividend payout and
  period-over-period growth. Every ratio carries its formula, inputs, XBRL
  concept names and status; nothing is zero-filled.

For instruments without a company filing record (crypto, FX, commodities) the
UI says so explicitly. Nothing is invented.

## Sources and limits

- SEC EDGAR public APIs (`data.sec.gov`, `www.sec.gov`), no API key.
- Requires a descriptive `User-Agent` with contact information
  (`SEC_USER_AGENT`); the adapter throttles to ~7 requests/second.
- XBRL facts are **as reported**. Companies choose different concepts and
  fiscal calendars, so a blank cell means "not reported", never zero.
- Q4 is usually not a separate 10-Q; quarterly view shows reported 10-Q
  periods only.
- SEC `fy`/`fp` fields describe the filing context and may refer to the filing
  year, not the data period; periods are identified by `period_end`.
- The first request per company is slow (SEC latency); profiles and fact
  snapshots are cached for 24 hours server-side.

## Storage and provenance

Migration `007_company_intelligence.sql`:

- `company_profiles` — reference data resolved from the SEC ticker directory
  and submissions feed.
- `company_filings` — upserted filing index with archive URLs.
- `company_fact_snapshots` — immutable JSONB snapshots of the XBRL payload,
  each with a `sha256:` content hash and the source URL.

Every API response carries provider, retrieval time, source URL, currency,
units, frequency, delay (`public_record`), quality checks, license
(`public_record`), CIK and, for statements, the snapshot hash. Identical SEC
content reuses the stored snapshot instead of duplicating it; the metadata says
when that happens.

Ratios are derived on read from the pinned fact snapshot; no ratio values are
stored. The response includes engine version `1.0.0`, every definition, a
coverage count, and a cell for each period/ratio pair with `value`, `status`,
`formula`, `inputs`, `missing` and a note. A cell is calculated only when every
input exists for the same period. Growth uses the next displayed period (for
quarterly data that is sequential growth, not year-over-year). Zero or negative
denominators produce `undefined` or `not_meaningful` rather than a number.

## API

| Endpoint | Purpose |
|---|---|
| `GET /api/v1/companies/compare?symbols=AAPL,MSFT&period=annual\|quarterly&limit=` | 2-5 filers side by side |
| `POST /api/v1/companies/research` | Save an immutable company/comparison report (auth) |
| `GET /api/v1/companies/{symbol}` | Profile + provenance |
| `GET /api/v1/companies/{symbol}/filings?limit=&form=` | Recent filings |
| `GET /api/v1/companies/{symbol}/statements?period=annual\|quarterly&limit=&force=` | Normalised XBRL statements + ratio engine |

`force=true` bypasses the 24-hour cache for operator refresh.

### Comparison

`compare` loads each company independently through the same statement
pipeline, so every column keeps its own period end, source snapshot hash and
ratio evidence. Each company contributes its latest period; the response's
`comparability` block reports every distinct period end and the day span
between them. If they differ, the API and UI say plainly that columns are not
the same reporting period. A failed symbol is returned in `errors` while the
other companies remain available; coverage is limited to SEC filers with
reported XBRL facts.

### Saved company reports

`POST /companies/research` accepts 1-5 symbols, a period and a limit. It
reuses the statement/comparison pipeline and stores the full evidence in an
immutable `research_runs` row of kind `company_snapshot`: engine
`company-intelligence` 1.0.0, assumptions, inputs, SEC snapshot hashes,
calculation definitions, comparability status, result hash and a generated
markdown report. Sources are `company.xbrl_snapshot` rows with the SEC source
URL and content hash. New filings cannot rewrite a saved report; it is read
through the existing owner-scoped research endpoints and can be exported as
JSON from the UI.

## UI

The workspace has **MARKET** and **COMPANY RESEARCH** tabs. Company research
shows the profile header, headline KPIs, an annual/quarterly statement matrix,
a ratio matrix with visible formulas and hover evidence, recent filings with
EDGAR links and a provenance footer. A compare bar accepts 2-5 symbols and
renders a full-width comparison with per-company period ends, explicit
comparability warnings, failed symbols and snapshot hashes. A historical
trends section charts statement metrics and ratios over fiscal periods with
clickable points that reveal the XBRL concept, formula, inputs, filing and
snapshot hash; missing points are marked and never interpolated. SAVE REPORT
creates the immutable research run and EXPORT JSON downloads it. The view
follows the focused chart panel's symbol and is saved in workspace layouts.

## Verified

- Backend: 118 tests pass; `ruff` clean. Tests cover form filtering, restated
  values, missing metrics, stale-concept avoidance, duration matching, profile
  caching, filing storage/URLs, snapshot reuse, ratio math, same-period input
  pinning, missing-input handling, negative-equity handling and the API contract
  (including a 404 for a non-SEC symbol).
- Live: Apple Inc. FY2026 revenue $478.83B, net income $132.18B, diluted EPS
  8.98, operating cash flow $145.10B from the official XBRL feed; Microsoft
  FY2026 revenue $331.84B, net income $133.75B, EPS 17.95. 20 filings listed
  per company.
- Browser: company tab, annual/quarterly switch, filings, non-filer empty
  state, command-palette navigation, a live AAPL/MSFT comparison that flagged
  the 88-day fiscal-period mismatch, historical trend point inspection and a
  saved report with a working JSON export; no console errors for the SEC
  flow.

## Not yet

- Company descriptions/profiles beyond SEC metadata.
- Analyst estimates, earnings surprises, transcripts, ownership/insider data.
- Non-US filers and companies without SEC records.
- Full-market screener (comparison covers only requested SEC filers).
- Valuation modelling, the research document library, macro data and news.
