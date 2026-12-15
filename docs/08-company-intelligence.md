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
| `GET /api/v1/companies/screener?min_revenue=&min_net_margin=&sort=&order=&limit=` | Screen the stored SEC universe, explicitly not SEC-wide |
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

Comparability is not reduced to period end. The same block also reports and
warns about:

- **Fiscal calendars** — declared fiscal-year ends per company. Different
  fiscal calendars mean the same period-end label still carries different
  seasonality.
- **Reporting-period length** — duration-fact period start and inclusive day
  count. 52/53-week years and transition periods are flagged when lengths
  differ by more than 10 days.
- **Basis** — annual versus quarterly. One comparison never mixes them; the
  quarterly response states that Q4 is usually not a separately filed 10-Q.
- **Currency** — monetary unit keys found in the tracked XBRL concepts. Any
  non-USD reporting is surfaced and left unconverted; only USD facts are
  displayed.
- **Taxonomy** — the pipeline reads SEC `us-gaap` only, so IFRS filers are
  explicitly outside the dataset.
- **Restatements** — a period end reported with different values by more
  than one filing keeps a count of value changes on the fact and uses the
  latest filed value; identical repeats are not counted as revisions. The
  policy is stated as `latest_filed_value_used`.

Every metric fact now carries `period_start`, `period_days` and `revisions`
alongside its concept, form, filed date, frame and SEC filing context.

### Saved company reports

`POST /companies/research` accepts 1-5 symbols, a period and a limit. It
reuses the statement/comparison pipeline and stores the full evidence in an
immutable `research_runs` row of kind `company_snapshot`: engine
`company-intelligence` 1.1.0, assumptions, inputs, SEC snapshot hashes,
calculation definitions, comparability status and warnings, result hash and a
generated markdown report. Sources are `company.xbrl_snapshot` rows with the
SEC source URL and content hash. New filings cannot rewrite a saved report; it
is read through the existing owner-scoped research endpoints and can be
exported as JSON from the UI. A saved company report can be verified in place:
the stored result is re-hashed and every recorded SEC snapshot hash is
checked. That is integrity verification of the report as stored, not a
provider refetch; the response says so and never claims the SEC facts are
still current.

### Screener

`GET /companies/screener` filters companies whose XBRL facts are already
stored in this deployment. The universe block reports the company count, last
ingestion timestamp, supported metrics/ratios and a coverage statement. It is
**not SEC-wide**: a company absent from the result may simply never have been
ingested. Filters cover minimum revenue, net margin, current ratio and revenue
growth, and maximum liabilities/equity, with explicit `missing_inputs`,
`outside_filters` and `no_statements` counts. A missing value never passes or
fails a filter as zero; it is excluded and its reason is available per row,
along with each company's SEC snapshot hash and source URL. Sort fields are
allow-listed and row limits are bounded.

## UI

The workspace has **MARKET**, **COMPANY RESEARCH**, **SCREENER** and
**RESEARCH LOG** tabs. Company research
shows the profile header, headline KPIs, an annual/quarterly statement matrix,
a ratio matrix with visible formulas and hover evidence, recent filings with
EDGAR links and a provenance footer. A compare bar accepts 2-5 symbols and
renders a full-width comparison with per-company period ends and lengths,
fiscal-calendar, currency, taxonomy and restatement checks, failed symbols and
snapshot hashes. A historical
trends section charts statement metrics and ratios over fiscal periods with
clickable points that reveal the XBRL concept, formula, inputs, filing and
snapshot hash; missing points are marked and never interpolated. SAVE REPORT
creates the immutable research run and EXPORT JSON downloads it. The view
follows the focused chart panel's symbol and is saved in workspace layouts.
The SCREENER tab runs the stored-universe screen, shows coverage and exclusion
counts, and each row opens that symbol in COMPANY RESEARCH. The RESEARCH LOG tab
opens any saved company report without replaying SEC calls: it shows the pinned
companies and snapshot hashes, the stored comparability warnings, the full
generated markdown report, and a VERIFY INTEGRITY action that re-hashes the
stored result and checks every recorded source hash.

## Verified

- Backend: 125 tests pass; `ruff` clean. Tests cover form filtering, restated
  values, missing metrics, stale-concept avoidance, duration matching, profile
  caching, filing storage/URLs, snapshot reuse, ratio math, same-period input
  pinning, missing-input handling, negative-equity handling, period length and
  revision metadata, non-USD reporting, fiscal-calendar/currency/comparability
  warnings, screener coverage and filters, immutable saved reports and the API
  contract (including a 404 for a non-SEC symbol).
- Live: Apple Inc. FY2026 revenue $478.83B, net income $132.18B, diluted EPS
  8.98, operating cash flow $145.10B from the official XBRL feed; Microsoft
  FY2026 revenue $331.84B, net income $133.75B, EPS 17.95. 20 filings listed
  per company.
- Browser: company tab, annual/quarterly switch, filings, non-filer empty
  state, command-palette navigation, a live AAPL/MSFT comparison that flagged
  the 88-day fiscal-period mismatch and differing fiscal year ends,
  historical trend point inspection, a saved report with a working JSON
  export, the stored-universe screener with filters and row navigation to
  company research, and the saved report reopened from RESEARCH LOG with its
  pinned companies, markdown and a successful VERIFY INTEGRITY check; no
  console errors for the SEC flow.

## Not yet

- Company descriptions/profiles beyond SEC metadata.
- Analyst estimates, earnings surprises, transcripts, ownership/insider data.
- Non-US filers and companies without SEC records.
- SEC-wide screening: the screener only covers companies already ingested by
  this deployment, and there is no bulk ingestion job yet.
- Valuation modelling, the research document library, macro data and news.
