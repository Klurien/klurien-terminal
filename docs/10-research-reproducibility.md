# 10 — Research Reproducibility Engine

The differentiator: every research result is stored with enough context to be
inspected, challenged and re-verified later. This is the substrate for Quant
Lab and for evidence-linked AI research.

## What a run records

| Field | Meaning |
|---|---|
| `question` / `title` | What was investigated |
| `inputs` | Symbols, interval, range (exact request) |
| `dataset_hashes` | `sha256:` per consumed dataset |
| `assumptions` | Explicit model assumptions (return type, annualization, risk-free rate…) |
| `engine` / `engine_version` | Calculation engine identity |
| `model_provider` / `model_name` / `prompt_version` | AI identity when a model is involved (always null for quant runs today) |
| `calculations` | Named formulas and units |
| `result` / `result_hash` | Output and its canonical hash |
| `report_markdown` | Human-readable report generated from the same data |
| `sources` | Provider, reference, content hash and retrieval time per dataset |
| `verification_*` | Last re-verification status, time and hash |

## Quant engine v1 (`klurien-quant` 1.0.0)

Deterministic, pure-Python calculations over provider closes:

- cumulative return, annualized volatility (252-day), Sharpe with rf = 0,
  maximum drawdown, mean daily return;
- pairwise Pearson correlation on returns aligned by common calendar date.

Assumptions are stored with every run; missing values stay `null`. The engine
refuses unsupported intervals/ranges rather than silently substituting.

## Verification

`POST /api/v1/research/runs/{id}/verify`:

1. Refetches exactly the stored inputs through the same market-data pipeline.
2. Recomputes each dataset hash and compares it with the stored hash.
3. If all datasets match, recomputes the result and compares its hash.

Outcomes are explicit: `verified`, `dataset_drift`, `calculation_mismatch` or
`unavailable` (provider failure). Drift is expected when a new trading day
enters the range; the run is then no longer reproducible against live data and
the UI says so rather than pretending it matched.

## Storage

Migration `008_research_runs.sql`:

- `research_runs` (user-owned, full context above)
- `research_run_sources` (one row per dataset with its hash)

Runs are owner-scoped: another user gets 404.

## API

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /api/v1/research/runs/quant` | write | Run and store an analysis |
| `GET /api/v1/research/runs` | read | List runs (light: no result/report) |
| `GET /api/v1/research/runs/{id}` | read | Full run record |
| `POST /api/v1/research/runs/{id}/verify` | write | Re-verify against fresh data |

Read-only API keys can inspect runs but cannot create or verify them.

## UI

The workspace **RESEARCH LOG** tab: run form (symbols, range, optional title
and question), saved-run list, detail with engine/model identity, dataset
hashes, metric table, correlations, full report, assumptions, and a VERIFY
action showing dataset checks and the recomputed hash.

## Verified

- 82 backend tests pass (`ruff` clean), including known-value drawdown and
  Pearson tests, determinism, hash sensitivity, owner isolation, dataset-drift,
  calculation-mismatch and provider-unavailable verification paths.
- Browser: created a two-symbol run, confirmed metrics and hashes, verified it
  (`VERIFIED`, both datasets matched), reloaded and found the run and the
  RESEARCH LOG tab restored. No console errors.

## Limitations

- Quant engine v1 is descriptive only: no factor models, regressions,
  stationarity/cointegration tests, backtesting or portfolio analytics yet.
- Provider closes are as supplied; the engine does not re-adjust corporate
  actions.
- Verification refetches live data, so a new trading day legitimately causes
  drift; point-in-time dataset archives would remove that ambiguity.
- No AI runs yet: model/provider/prompt fields exist but stay null until the AI
  research system is built.
- No export/share of runs yet.
