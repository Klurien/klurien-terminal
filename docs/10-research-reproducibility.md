# 10 — Research Reproducibility Engine

The differentiator: every research result is stored with enough context to be
inspected, challenged and replayed. This is the substrate for Quant Lab and for
evidence-linked AI research.

## What a run records

| Field | Meaning |
|---|---|
| `question` / `title` | What was investigated |
| `inputs` | Symbols, interval, range (exact request) |
| `dataset_hashes` | `sha256:` per consumed dataset |
| `sources` | Provider, reference, content hash, retrieval time and **pinned `bar_set_id`** |
| `assumptions` | Explicit model assumptions (return type, annualization, risk-free rate…) |
| `engine` / `engine_version` | Calculation engine identity; versions are frozen |
| `model_provider` / `model_name` / `prompt_version` | AI identity when a model is involved (always null for quant runs today) |
| `calculations` | Named formulas and units |
| `result` / `result_hash` | Output and its canonical hash |
| `report_markdown` | Human-readable report generated from the same data |
| `verification_*` | Last verification status, time, result hash and full detail JSON |

## Point-in-time snapshots

Every bar series is already append-only: a provider refresh inserts a new
`bar_sets` row and never overwrites bars. Research runs now pin the exact
`bar_set_id` they consumed. That turns “the dataset hash still matches live
data” into two separate questions:

1. **Snapshot replay** — does the stored run recompute exactly from the pinned
   bars? This is deterministic and does not call any provider.
2. **Live drift** — has the provider returned different bars since the run?
   This is expected when a new trading day enters the range and is reported
   separately rather than treated as a failed reproduction.

## Quant engine (`klurien-quant`)

| Version | Contents |
|---|---|
| `1.0.0` | cumulative return, annualized volatility, Sharpe (rf=0), max drawdown, mean daily return, Pearson correlation |
| `1.1.0` | v1 plus downside deviation, Sortino (rf=0), historical 1-day VaR/CVaR at 95%, win rate, best/worst day, max-drawdown duration |

Each run stores the engine version and the exact assumptions/calculations used.
Verification dispatches explicitly: a 1.0.0 run replays with 1.0.0 code even
after the current engine advances. New runs use 1.1.0. Unsupported versions are
reported as `unsupported_engine`, never silently recomputed with other code.

Assumptions are stored with every run; missing values stay `null`. The engine
refuses unsupported intervals/ranges rather than silently substituting.

## Verification

`POST /api/v1/research/runs/{id}/verify?include_live=true|false`

- `include_live=true` (default): replay the pinned snapshot, then refetch the
  stored inputs and compare live hashes.
- `include_live=false`: snapshot replay only; no provider calls.

Replay outcomes: `reproduced`, `missing` (no pin / snapshot removed),
`hash_mismatch` (stored bars changed), `unsupported_engine`,
`calculation_mismatch`.

Live outcomes: `unchanged`, `drifted`, `unavailable`, `skipped`.

The overall status is one of:

| Status | Meaning |
|---|---|
| `verified` | Snapshot reproduced and live data is unchanged |
| `verified_with_drift` | Snapshot reproduced; live data has moved on |
| `verified_snapshot_only` | Snapshot reproduced; live check skipped or unavailable |
| `snapshot_missing` | The run has no usable pinned snapshot |
| `dataset_drift` | A pinned bar set no longer matches its recorded hash |
| `calculation_mismatch` | The engine output no longer matches the stored result |
| `unsupported_engine` | The stored engine version is not available |
| `unavailable` / `not_checked` | Legacy run with no snapshot and no usable live check |

Each response contains per-dataset checks with `bar_set_id`, expected/actual
hash, provider, observation count and retrieval time. The full detail is stored
on the run so the next reader can see what was checked.

## Storage

Migrations:

- `008_research_runs.sql`: `research_runs` and `research_run_sources`.
- `009_research_snapshots.sql`: `research_run_sources.bar_set_id` and
  `research_runs.verification_detail`.

Runs are owner-scoped: another user gets 404. Read-only API keys can inspect
runs but cannot create or verify them.

## API

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /api/v1/research/runs/quant` | write | Run and store a base quant analysis |
| `POST /api/v1/research/runs/lab` | write | Run and store a Quant Lab analysis or backtest |
| `GET /api/v1/research/runs` | read | List runs (light: no result/report) |
| `GET /api/v1/research/runs/{id}` | read | Full run record |
| `POST /api/v1/research/runs/{id}/verify` | write | Replay the snapshot and optionally check live drift |

## UI

The workspace **RESEARCH LOG** tab: run form (symbols, range, optional title
and question), saved-run list, and a detail view with:

- engine/model identity, result hash and verification state;
- dataset rows showing snapshot `#id`, provider, hash and retrieval time;
- **REPLAY SNAPSHOT** (deterministic, no provider calls) and **CHECK LIVE**
  (snapshot replay plus live drift);
- separate snapshot/live verification lines with per-dataset hash checks;
- performance and downside/tail-risk tables, correlations, full report and
  assumptions.

## Verified

- 89 backend tests pass (`ruff` clean). New coverage: pinned snapshot creation,
  snapshot replay surviving live drift and provider failure, snapshot-only mode
  making zero provider calls, snapshot tampering, missing snapshots, legacy
  fallback, engine-version dispatch and v2 risk metrics.
- Browser: created a two-symbol run, replayed it from the snapshot, checked
  live drift, reloaded and found the run and research tab restored. No console
  errors.

## Limitations

- The base `klurien-quant` engine is descriptive only. Quant Lab
  (`klurien-quant-lab`, see [11-quant-lab.md](11-quant-lab.md)) adds
  distributions, correlation, volatility, OLS regression, risk analytics,
  stationarity tests and reproducible backtesting; cointegration and factor
  models are still not implemented.
- Provider closes are as supplied; the engine does not re-adjust corporate
  actions.
- Snapshots are retained indefinitely today; a retention policy must not delete
  a bar set that a run pins (`ON DELETE SET NULL` makes loss visible).
- Live drift compares hashes, not corporate-action-normalized series.
- No AI runs yet: model/provider/prompt fields exist but stay null until the AI
  research system is built.
- No export/share of runs yet.
