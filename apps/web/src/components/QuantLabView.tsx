"use client";

import { useEffect, useMemo, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { formatUtc } from "@/lib/format";
import VisualizationStudio from "./viz/VisualizationStudio";
import type { BarsState } from "@/lib/hooks";
import type {
  QuantLabCapabilities,
  QuantLabResult,
  QuantLabSeries,
  QuantLabTable,
  ResearchRun,
  ResearchVerification,
} from "@/lib/types";

interface QuantLabViewProps {
  symbol: string;
  bars: BarsState;
  signedIn: boolean;
  onRequestSignIn: () => void;
  onOpenResearch: () => void;
}

type Analysis = "statistics" | "correlation" | "volatility" | "regression" | "risk" | "backtest";
type LabModule = "overview" | "strategies" | "history" | "visualization" | Analysis;

const ANALYSIS_MODULES: Analysis[] = [
  "statistics",
  "correlation",
  "volatility",
  "regression",
  "risk",
  "backtest",
];
function isSupportedCrypto(value: string): boolean {
  return /^[A-Z0-9]{1,20}-USD$/.test(value.toUpperCase());
}

const MODULES: Array<{ id: LabModule; label: string; note: string }> = [
  { id: "overview", label: "Overview", note: "what this lab proves" },
  { id: "statistics", label: "Statistics", note: "distribution · autocorrelation · ADF" },
  { id: "correlation", label: "Correlation", note: "Pearson · Spearman · rolling" },
  { id: "volatility", label: "Volatility", note: "historical · rolling · regime" },
  { id: "regression", label: "Regression", note: "OLS · residuals · significance" },
  { id: "risk", label: "Risk", note: "drawdown · Sharpe · VaR · CVaR" },
  { id: "backtest", label: "Backtest studio", note: "signals · costs · next-open fills" },
  { id: "visualization", label: "Visualization Studio", note: "dataset · representation · artifact" },
  { id: "strategies", label: "Strategy library", note: "three transparent templates" },
  { id: "history", label: "Experiment history", note: "pinned lab runs" },
];

const MODULE_DESCRIPTION: Record<Analysis, string> = {
  statistics:
    "Descriptive statistics, return distributions, autocorrelation and a constant-lag ADF stationarity test on aligned daily closes.",
  correlation:
    "Pearson and Spearman association, covariance, common-date alignment and a trailing rolling correlation for each pair.",
  volatility:
    "Full-sample and rolling annualized volatility from close-to-close returns, with an explicit sample-median regime label.",
  regression:
    "Ordinary least squares on aligned same-day returns. The first symbol is the dependent variable; the remaining symbols are regressors.",
  risk:
    "Historical drawdown, Sharpe, Sortino, VaR and CVaR for each symbol plus an equal-weight portfolio volatility and correlation view.",
  backtest:
    "A deterministic long-only historical simulation. A signal formed at close t executes at open t+1 with explicit costs and slippage.",
};

const STRATEGY_DETAILS: Array<{
  id: string;
  label: string;
  logic: string;
  parameters: string;
}> = [
  {
    id: "sma_crossover",
    label: "SMA crossover",
    logic: "Long when the fast simple moving average is above the slow simple moving average.",
    parameters: "fast window, slow window",
  },
  {
    id: "momentum",
    label: "Momentum",
    logic: "Long when the current close is above the close from N observations ago.",
    parameters: "lookback",
  },
  {
    id: "mean_reversion",
    label: "Mean reversion",
    logic:
      "Enter long when the close falls below the moving average by an entry percentage; exit when it recovers to the average.",
    parameters: "moving-average window, entry percentage",
  },
];

const DEFAULT_RANGES = ["1mo", "3mo", "6mo", "1y"];
const CHART_COLORS = ["#5b9cf6", "#72a7d8", "#d7a45a", "#f0616d", "#a78bfa", "#5cc8c2"];

function isAnalysis(value: LabModule): value is Analysis {
  return (ANALYSIS_MODULES as string[]).includes(value);
}

function asAnalysis(value: string | undefined): Analysis | null {
  return value && (ANALYSIS_MODULES as string[]).includes(value) ? (value as Analysis) : null;
}

function parseSymbols(raw: string, fallback: string): string[] {
  const source = raw.trim() || fallback;
  return Array.from(
    new Set(
      source
        .split(/[,\s]+/)
        .map((item) => item.trim().toUpperCase())
        .filter(Boolean),
    ),
  ).slice(0, 3);
}

export function formatValue(value: unknown, format = "text"): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "YES" : "NO";
  if (typeof value === "string" && format === "text") return value;
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value);
  if (format === "percent") return `${(value * 100).toFixed(2)}%`;
  if (format === "currency") {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 2,
    }).format(value);
  }
  if (format === "int") return Math.round(value).toLocaleString("en-US");
  if (value !== 0 && Math.abs(value) < 0.0001) return value.toExponential(2);
  return value.toFixed(4);
}

function compactNumber(value: number): string {
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  if (Math.abs(value) < 1) return value.toFixed(3);
  return value.toFixed(2);
}

function verificationTone(status: string | null | undefined): string {
  if (status === "verified" || status === "integrity_verified") return "value-up";
  if (
    status === "verified_with_drift" ||
    status === "verified_snapshot_only" ||
    status === "dataset_drift" ||
    status === "calculation_mismatch" ||
    status === "snapshot_missing" ||
    status === "result_hash_mismatch" ||
    status === "source_hash_missing" ||
    status === "unsupported_engine"
  ) {
    return "value-warn";
  }
  if (status === "unavailable") return "value-down";
  return "";
}

function readableStatus(status: string | null | undefined): string {
  return (status ?? "unverified").replaceAll("_", " ").toUpperCase();
}

function labResult(run: ResearchRun | null): QuantLabResult | null {
  if (!run || run.kind !== "quant_lab" || !run.result) return null;
  return run.result as QuantLabResult;
}

export function LineChart({ series }: { series: QuantLabSeries }) {
  const points = useMemo(
    () => series.points.filter((point) => Number.isFinite(point.value)),
    [series.points],
  );
  const dates = useMemo(
    () => Array.from(new Set(points.map((point) => point.date))).sort(),
    [points],
  );
  const groups = useMemo(() => {
    const output = new Map<string, Array<{ date: string; value: number }>>();
    for (const point of points) {
      const key = point.group || "value";
      const existing = output.get(key) ?? [];
      existing.push({ date: point.date, value: point.value });
      output.set(key, existing);
    }
    return output;
  }, [points]);

  if (points.length < 2 || dates.length < 2) {
    return (
      <div className="quant-chart quant-chart-empty">
        <span>{series.title}</span>
        <p>Not enough finite observations to draw this series.</p>
      </div>
    );
  }

  const values = points.map((point) => point.value);
  let minimum = Math.min(...values);
  let maximum = Math.max(...values);
  if (minimum === maximum) {
    minimum -= 1;
    maximum += 1;
  }
  const width = 760;
  const height = 260;
  const left = 58;
  const right = 16;
  const top = 18;
  const bottom = 30;
  const x = (date: string) => {
    const index = dates.indexOf(date);
    return left + (Math.max(0, index) / Math.max(1, dates.length - 1)) * (width - left - right);
  };
  const y = (value: number) =>
    top + (1 - (value - minimum) / (maximum - minimum)) * (height - top - bottom);

  return (
    <div className="quant-chart">
      <div className="quant-chart-head">
        <span>{series.title}</span>
        <span>
          {dates[0]} → {dates[dates.length - 1]} · {points.length} points
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={series.title}>
        {[0, 0.25, 0.5, 0.75, 1].map((fraction) => {
          const value = maximum - (maximum - minimum) * fraction;
          const lineY = top + fraction * (height - top - bottom);
          return (
            <g key={fraction}>
              <line
                x1={left}
                x2={width - right}
                y1={lineY}
                y2={lineY}
                stroke="#1a2029"
                strokeDasharray="2 4"
              />
              <text
                x={left - 7}
                y={lineY + 3}
                textAnchor="end"
                fill="#778290"
                fontSize="8"
                fontFamily="var(--font-mono)"
              >
                {compactNumber(value)}
              </text>
            </g>
          );
        })}
        {Array.from(groups.entries()).map(([group, groupPoints], index) => (
          <g key={group}>
            <polyline
              points={groupPoints
                .map((point) => `${x(point.date).toFixed(2)},${y(point.value).toFixed(2)}`)
                .join(" ")}
              fill="none"
              stroke={CHART_COLORS[index % CHART_COLORS.length]}
              strokeWidth="1.7"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        ))}
        <text
          x={left}
          y={height - 8}
          fill="#778290"
          fontSize="8"
          fontFamily="var(--font-mono)"
        >
          {dates[0]}
        </text>
        <text
          x={width - right}
          y={height - 8}
          textAnchor="end"
          fill="#778290"
          fontSize="8"
          fontFamily="var(--font-mono)"
        >
          {dates[dates.length - 1]}
        </text>
      </svg>
      <div className="quant-chart-legend">
        {Array.from(groups.entries()).map(([group, groupPoints], index) => {
          const latest = groupPoints[groupPoints.length - 1];
          return (
            <span key={group}>
              <i style={{ background: CHART_COLORS[index % CHART_COLORS.length] }} />
              {group} · {compactNumber(latest.value)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

export function LabTable({ table }: { table: QuantLabTable }) {
  return (
    <div className="quant-table-block">
      <div className="quant-table-title">
        <span>{table.title}</span>
        <span>
          {table.rows.length} {table.rows.length === 1 ? "row" : "rows"}
        </span>
      </div>
      {table.rows.length === 0 ? (
        <p className="quant-table-empty">No observations were available for this table.</p>
      ) : (
        <div className="quant-table-wrap">
          <table className="company-table quant-table">
            <thead>
              <tr>
                {table.columns.map((column) => (
                  <th scope="col" key={column.key}>
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {table.columns.map((column) => (
                    <td key={column.key}>
                      {formatValue(row[column.key], row.format ?? column.format)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ResultPanel({
  run,
  result,
  verification,
  busy,
  onVerify,
  onOpenResearch,
}: {
  run: ResearchRun;
  result: QuantLabResult;
  verification: ResearchVerification | null;
  busy: boolean;
  onVerify: () => void;
  onOpenResearch: () => void;
}) {
  return (
    <div className="quant-result">
      <div className="quant-result-head">
        <div>
          <span className="quant-result-kicker">
            {result.analysis.replaceAll("_", " ").toUpperCase()} · {result.engine} v
            {result.engine_version}
          </span>
          <h2>{run.title}</h2>
          <p>
            {formatUtc(run.created_at)} · {run.inputs.interval ?? "1d"} /{" "}
            {run.inputs.range ?? "—"} · {result.symbols.join(" · ")}
          </p>
        </div>
        <div className="quant-result-actions">
          <button className="workspace-action" onClick={onVerify} disabled={busy}>
            {busy ? "Checking…" : "Replay snapshot"}
          </button>
          <button className="workspace-action" onClick={onOpenResearch}>
            OPEN IN RESEARCH LOG
          </button>
        </div>
      </div>

      {verification ? (
        <div className={`research-verification ${verificationTone(verification.status)}`}>
          <b>REPLAY: {readableStatus(verification.status)}</b>
          {verification.snapshot ? (
            <span>
              SNAPSHOT: {readableStatus(verification.snapshot.status)} ·{" "}
              {verification.snapshot.recomputed_result_hash
                ? `${verification.snapshot.recomputed_result_hash.slice(0, 30)}…`
                : "no recomputed hash"}
            </span>
          ) : null}
          {verification.detail ? <span>{verification.detail}</span> : null}
        </div>
      ) : null}

      <div className="quant-summary-grid">
        {result.summary.map((item) => (
          <div className={`quant-summary-card is-${item.tone}`} key={item.label}>
            <span>{item.label}</span>
            <b>{formatValue(item.value, item.format)}</b>
          </div>
        ))}
      </div>

      {result.warnings.length > 0 ? (
        <div className="quant-warnings">
          <span className="provider-section-label">Method and data warnings</span>
          {result.warnings.map((warning) => (
            <span key={warning}>{warning}</span>
          ))}
        </div>
      ) : null}

      {result.series.map((series) => (
        <LineChart key={series.title} series={series} />
      ))}

      {result.tables.map((table) => (
        <LabTable key={table.title} table={table} />
      ))}

      <div className="quant-provenance">
        <span className="provider-section-label">Provenance</span>
        <div className="quant-provenance-grid">
          <div>
            <span>Engine</span>
            <b>
              {run.engine} v{run.engine_version}
            </b>
          </div>
          <div>
            <span>Result hash</span>
            <b title={run.result_hash}>{run.result_hash}</b>
          </div>
          <div>
            <span>Datasets</span>
            <b>{run.sources.length} pinned source{run.sources.length === 1 ? "" : "s"}</b>
          </div>
          <div>
            <span>Verification</span>
            <b className={verificationTone(run.verification.status)}>
              {readableStatus(run.verification.status)}
            </b>
          </div>
        </div>
        {run.sources.map((source) => (
          <div className="research-dataset" key={source.label}>
            <span>{source.label}</span>
            <span>{source.provider ?? "unknown"}</span>
            <span title={source.content_hash ?? undefined}>
              {source.bar_set_id != null ? `#${source.bar_set_id} · ` : "no snapshot · "}
              {source.content_hash?.slice(0, 26) ?? "no hash"}…
            </span>
            <span>{formatUtc(source.retrieved_at)}</span>
          </div>
        ))}
      </div>

      <details className="research-report quant-details">
        <summary>Methodology, assumptions &amp; report</summary>
        <pre>{run.report_markdown}</pre>
        <div className="research-assumptions">
          {Object.entries(result.assumptions).map(([key, value]) => (
            <span key={key}>
              {key}: <b>{String(value)}</b>
            </span>
          ))}
        </div>
        <div className="quant-calculations">
          {result.calculations.map((calculation) => (
            <span key={calculation.name}>
              {calculation.name}: <b>{calculation.formula}</b> ({calculation.unit})
            </span>
          ))}
        </div>
      </details>
    </div>
  );
}

export default function QuantLabView({
  symbol,
  bars,
  signedIn,
  onRequestSignIn,
  onOpenResearch,
}: QuantLabViewProps) {
  const [mode, setMode] = useState<LabModule>("overview");
  const [capabilities, setCapabilities] = useState<QuantLabCapabilities | null>(null);
  const [recentRuns, setRecentRuns] = useState<ResearchRun[]>([]);
  const [historyQuery, setHistoryQuery] = useState("");
  const [run, setRun] = useState<ResearchRun | null>(null);
  const [result, setResult] = useState<QuantLabResult | null>(null);
  const [verification, setVerification] = useState<ResearchVerification | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [symbolsText, setSymbolsText] = useState("");
  const [range, setRange] = useState("6mo");
  const [title, setTitle] = useState("");
  const [question, setQuestion] = useState("");
  const [window, setWindow] = useState(30);
  const [strategy, setStrategy] = useState("sma_crossover");
  const [fast, setFast] = useState(10);
  const [slow, setSlow] = useState(30);
  const [lookback, setLookback] = useState(20);
  const [entryPct, setEntryPct] = useState(3);
  const [initialCapital, setInitialCapital] = useState(100_000);
  const [costBps, setCostBps] = useState(10);
  const [slippageBps, setSlippageBps] = useState(5);

  useEffect(() => {
    const controller = new AbortController();
    api
      .quantLabCapabilities(controller.signal)
      .then((response) => setCapabilities(response.data))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    const controller = new AbortController();
    api
      .researchRuns(controller.signal)
      .then((response) => {
        setRecentRuns(
          response.data.runs
            .filter(
              (item) =>
                item.kind === "quant_lab" &&
                (item.inputs.symbols ?? []).every((value) => isSupportedCrypto(value)),
            )
            .slice(0, 8),
        );
      })
      .catch((caught) => {
        if (caught instanceof DOMException && caught.name === "AbortError") return;
        setError(caught instanceof ApiError ? caught.message : "Could not load lab history.");
      });
    return () => controller.abort();
  }, [signedIn]);

  const selectModule = (next: LabModule) => {
    setMode(next);
    setError(null);
    setVerification(null);
    if (isAnalysis(next)) {
      setRun(null);
      setResult(null);
    }
  };

  const runAnalysis = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!signedIn || busy || !isAnalysis(mode)) return;
    const symbols = parseSymbols(symbolsText, symbol);
    if (symbols.length === 0) {
      setError("Enter at least one symbol.");
      return;
    }
    const unsupported = symbols.filter((value) => !isSupportedCrypto(value));
    if (unsupported.length > 0) {
      setError(`Crypto-only: unsupported ${unsupported.join(", ")}.`);
      return;
    }
    if ((mode === "correlation" || mode === "regression") && symbols.length < 2) {
      setError(`${mode === "regression" ? "Regression" : "Correlation"} needs at least two symbols.`);
      return;
    }
    const params: Record<string, unknown> = {};
    if (mode === "correlation" || mode === "volatility") params.window = window;
    if (mode === "backtest") {
      params.strategy = strategy;
      params.initial_capital = initialCapital;
      params.cost_bps = costBps;
      params.slippage_bps = slippageBps;
      if (strategy === "sma_crossover") {
        params.fast = fast;
        params.slow = slow;
      } else if (strategy === "momentum") {
        params.lookback = lookback;
      } else {
        params.window = window;
        params.entry_pct = entryPct / 100;
      }
    }

    setBusy(true);
    setError(null);
    setVerification(null);
    try {
      const response = await api.createQuantLabRun({
        analysis: mode,
        symbols,
        range,
        title: title || null,
        question: question || null,
        params,
      });
      const created = response.data.run;
      const nextResult = labResult(created);
      if (!nextResult) {
        setError("The lab run completed without a readable result.");
        return;
      }
      setRun(created);
      setResult(nextResult);
      setRecentRuns((previous) => [
        created,
        ...previous.filter((item) => item.id !== created.id),
      ].slice(0, 8));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "The lab calculation failed.");
    } finally {
      setBusy(false);
    }
  };

  const openRun = async (item: ResearchRun) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setVerification(null);
    try {
      const response = await api.researchRun(item.id);
      const full = response.data.run;
      const nextResult = labResult(full);
      if (!nextResult) {
        setError("This run has no stored Quant Lab result.");
        return;
      }
      setRun(full);
      setResult(nextResult);
      const nextMode = asAnalysis(nextResult.analysis);
      if (nextMode) setMode(nextMode);
      const inputs = full.inputs;
      if (Array.isArray(inputs.symbols) && inputs.symbols.length > 0) {
        setSymbolsText(inputs.symbols.join(", "));
      }
      if (typeof inputs.range === "string") setRange(inputs.range);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not load the saved run.");
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    if (!run || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await api.verifyResearchRun(run.id, false);
      setRun(response.data.run);
      setVerification(response.data.verification);
      setRecentRuns((previous) =>
        previous.map((item) => (item.id === response.data.run.id ? response.data.run : item)),
      );
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Replay failed.");
    } finally {
      setBusy(false);
    }
  };

  const ranges = capabilities?.ranges?.length ? capabilities.ranges : DEFAULT_RANGES;
  const activeIndex = MODULES.findIndex((item) => item.id === mode);
  const activeModule = MODULES[activeIndex >= 0 ? activeIndex : 0];
  const historyNeedle = historyQuery.trim().toLowerCase();
  const visibleRuns = historyNeedle
    ? recentRuns.filter((item) =>
        `${item.title} ${item.inputs.analysis ?? ""} ${item.result_hash} ${item.created_at}`
          .toLowerCase()
          .includes(historyNeedle),
      )
    : recentRuns;

  return (
    <section className="quant-lab-view" aria-label="Quantitative research laboratory">
      <header className="view-head">
        <div>
          <h2>Quant Lab</h2>
          <p>Daily-bar statistics, risk studies and backtests pinned to immutable snapshots.</p>
        </div>
        <div className="view-provenance">
          <div className="provenance-line">
            <span className="source-pill">Klurien Quant</span>
            <span>Daily bars · reproducible</span>
          </div>
          <span className="provenance-time">
            Engine {capabilities?.engine_version ?? "1.0.0"} · next-open execution
          </span>
        </div>
      </header>
      {!signedIn ? (
        <div className="company-state">
          <span className="state-kicker">Sign-in required</span>
          <p className="state-title">Quant Lab runs are stored per user and pinned to their data.</p>
          <p className="state-note">
            Sign in to calculate statistics, run a historical simulation and replay the exact
            snapshot later.
          </p>
          <ul className="state-capabilities">
            <li>
              <b>Immutable daily bars</b>
              <span>Results are computed from a pinned snapshot, not a moving window.</span>
            </li>
            <li>
              <b>Method visible</b>
              <span>Assumptions, formulas and warnings ship with every result.</span>
            </li>
            <li>
              <b>Next-open execution</b>
              <span>Backtests fill at the next open with explicit costs and slippage.</span>
            </li>
          </ul>
          <button className="state-action" onClick={onRequestSignIn}>
            Sign in
          </button>
        </div>
      ) : (
        <div className="quant-lab-grid">
          <aside className="quant-lab-rail" aria-label="Quant Lab modules">
            <span className="quant-rail-label">Workspace</span>
            {MODULES.filter((item) => !(ANALYSIS_MODULES as string[]).includes(item.id)).map((item) => (
              <button
                key={item.id}
                className={`quant-rail-item ${mode === item.id ? "is-active" : ""}`}
                onClick={() => selectModule(item.id)}
                aria-pressed={mode === item.id}
              >
                <span>{item.label}</span>
                <small>{item.note}</small>
              </button>
            ))}
            <span className="quant-rail-label">Analysis</span>
            {MODULES.filter((item) => (ANALYSIS_MODULES as string[]).includes(item.id)).map((item) => (
              <button
                key={item.id}
                className={`quant-rail-item ${mode === item.id ? "is-active" : ""}`}
                onClick={() => selectModule(item.id)}
                aria-pressed={mode === item.id}
              >
                <span>{item.label}</span>
                <small>{item.note}</small>
              </button>
            ))}
            <div className="quant-rail-note">
              <b>Boundaries</b>
              <span>Daily bars only in v1. Long-only simulation. No survivorship-free universe.</span>
              <span>No new market-data provider, no real-time claim, no fabricated observations.</span>
            </div>
          </aside>

          <div className="quant-lab-main">
            <div className="quant-module-head">
              <div>
                <span className="quant-module-kicker">
                  {isAnalysis(mode) ? "Research module" : "Lab"}
                </span>
                <h2>{activeModule.label}</h2>
                <p>{isAnalysis(mode) ? MODULE_DESCRIPTION[mode] : activeModule.note}</p>
              </div>
              <div className="quant-module-index">
                <span>
                  {String(activeIndex + 1).padStart(2, "0")} /{" "}
                  {String(MODULES.length).padStart(2, "0")}
                </span>
                <small>engine {capabilities?.engine_version ?? "1.0.0"}</small>
              </div>
            </div>

            {isAnalysis(mode) ? (
              <div className="quant-flow" aria-label="Experiment flow">
                <span className={!run ? "is-current" : ""}>Configure</span>
                <span className={run && !result ? "is-current" : ""}>Run</span>
                <span className={result ? "is-current" : ""}>Results</span>
                <span className={verification ? "is-current" : ""}>Verify</span>
                <span>Research log</span>
              </div>
            ) : null}

            {error ? (
              <div className="command-error" role="alert">
                {error}
              </div>
            ) : null}

            {mode === "overview" ? (
              <div className="quant-overview">
                <div className="quant-overview-lead">
                  <h3>Calculations you can inspect, replay and challenge.</h3>
                  <p>
                    Every result is computed from an immutable daily bar snapshot, stored with its
                    inputs, assumptions and a SHA-256 result hash. Replay recomputes the result from
                    the pinned bars without pretending the original market data was fetched again.
                  </p>
                  <div className="quant-overview-actions">
                    <button className="auth-submit" onClick={() => selectModule("statistics")}>
                      Start with statistics
                    </button>
                    <button className="workspace-action" onClick={onOpenResearch}>
                      Open research log
                    </button>
                  </div>
                </div>
                <div className="quant-capability-grid">
                  {ANALYSIS_MODULES.map((analysis, index) => (
                    <button
                      className="quant-capability"
                      key={analysis}
                      onClick={() => selectModule(analysis)}
                    >
                      <span>{String(index + 1).padStart(2, "0")}</span>
                      <b>{analysis.replaceAll("_", " ")}</b>
                      <small>{MODULE_DESCRIPTION[analysis]}</small>
                    </button>
                  ))}
                </div>
                {recentRuns.length > 0 ? (
                  <div className="quant-overview-history">
                    <span className="provider-section-label">Recent lab runs</span>
                    {recentRuns.slice(0, 3).map((item) => (
                      <button
                        className="quant-history-row"
                        key={item.id}
                        onClick={() => openRun(item)}
                      >
                        <span>{item.title}</span>
                        <span>{formatUtc(item.created_at)}</span>
                        <span>{item.result_hash.slice(0, 22)}…</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {mode === "visualization" ? (
              <VisualizationStudio
                run={run}
                result={result}
                marketBars={{
                  bars: bars.envelope?.data.bars ?? [],
                  symbol,
                  interval: bars.envelope?.data.interval ?? "1d",
                  range: bars.envelope?.data.range ?? "1y",
                  at: bars.envelope?.meta.retrieved_at ?? null,
                }}
                onOpenResearch={onOpenResearch}
              />
            ) : null}

            {mode === "strategies" ? (
              <div className="quant-strategy-grid">
                {STRATEGY_DETAILS.map((item) => (
                  <div className="quant-strategy-card" key={item.id}>
                    <span className="quant-strategy-tag">Template</span>
                    <h3>{item.label}</h3>
                    <p>{item.logic}</p>
                    <span>Parameters · {item.parameters}</span>
                    <button
                      className="workspace-action"
                      onClick={() => {
                        setStrategy(item.id);
                        selectModule("backtest");
                      }}
                    >
                      Use in backtest
                    </button>
                  </div>
                ))}
                <div className="quant-strategy-warning">
                  <b>What these templates do not do</b>
                  <span>
                    They do not short, use leverage, model dividends, taxes, borrow, liquidity or a
                    survivorship-free universe. They are transparent research baselines, not
                    trading recommendations.
                  </span>
                </div>
              </div>
            ) : null}

            {mode === "history" ? (
              <div className="quant-history">
                <div className="quant-history-head">
                  <span>
                    Saved Quant Lab runs · {visibleRuns.length}
                    {historyNeedle ? ` of ${recentRuns.length}` : ""}
                  </span>
                  <input
                    className="quant-history-search"
                    type="search"
                    value={historyQuery}
                    onChange={(event) => setHistoryQuery(event.target.value)}
                    placeholder="Filter by title, module or hash…"
                    aria-label="Filter saved Quant Lab runs"
                  />
                  <button className="workspace-action" onClick={onOpenResearch}>
                    Open full research log
                  </button>
                </div>
                {recentRuns.length === 0 ? (
                  <p className="command-hint alert-empty">
                    No Quant Lab runs yet. Run an analysis or a backtest to create a pinned record.
                  </p>
                ) : visibleRuns.length === 0 ? (
                  <p className="command-hint alert-empty">
                    No saved run matches “{historyQuery}”.
                  </p>
                ) : (
                  visibleRuns.map((item) => (
                    <button className="quant-history-row" key={item.id} onClick={() => openRun(item)}>
                      <span>{item.title}</span>
                      <span>{formatUtc(item.created_at)}</span>
                      <span>{item.inputs.analysis ?? "lab"}</span>
                      <span>{item.result_hash.slice(0, 22)}…</span>
                      <span className={verificationTone(item.verification.status)}>
                        {readableStatus(item.verification.status)}
                      </span>
                    </button>
                  ))
                )}
              </div>
            ) : null}

            {isAnalysis(mode) ? (
              <>
                <form className="quant-lab-form" onSubmit={runAnalysis}>
                  <div className="quant-form-row">
                    <label className="alert-field quant-field-symbols">
                      <span>
                        Symbols (1–3{symbolsText.trim() === "" ? ` · empty uses ${symbol}` : ""})
                      </span>
                      <input
                        value={symbolsText}
                        onChange={(event) => setSymbolsText(event.target.value.toUpperCase())}
                        placeholder={symbol}
                        maxLength={100}
                      />
                    </label>
                    <label className="alert-field">
                      <span>Range</span>
                      <select value={range} onChange={(event) => setRange(event.target.value)}>
                        {ranges.map((item) => (
                          <option key={item} value={item}>
                            {item}
                          </option>
                        ))}
                      </select>
                    </label>
                    {mode === "correlation" || mode === "volatility" ? (
                      <label className="alert-field">
                        <span>Window</span>
                        <input
                          type="number"
                          min={5}
                          max={200}
                          value={window}
                          onChange={(event) => setWindow(Number(event.target.value) || 5)}
                        />
                      </label>
                    ) : null}
                    {mode === "regression" ? (
                      <span className="quant-form-hint">
                        First symbol = dependent · remaining = regressors
                      </span>
                    ) : null}
                  </div>

                  {mode === "backtest" ? (
                    <div className="quant-form-row">
                      <label className="alert-field">
                        <span>Strategy</span>
                        <select
                          value={strategy}
                          onChange={(event) => setStrategy(event.target.value)}
                        >
                          {STRATEGY_DETAILS.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      {strategy === "sma_crossover" ? (
                        <>
                          <label className="alert-field quant-field-small">
                            <span>Fast</span>
                            <input
                              type="number"
                              min={2}
                              max={100}
                              value={fast}
                              onChange={(event) => setFast(Number(event.target.value) || 2)}
                            />
                          </label>
                          <label className="alert-field quant-field-small">
                            <span>Slow</span>
                            <input
                              type="number"
                              min={3}
                              max={200}
                              value={slow}
                              onChange={(event) => setSlow(Number(event.target.value) || 3)}
                            />
                          </label>
                        </>
                      ) : null}
                      {strategy === "momentum" ? (
                        <label className="alert-field quant-field-small">
                          <span>Lookback</span>
                          <input
                            type="number"
                            min={2}
                            max={200}
                            value={lookback}
                            onChange={(event) => setLookback(Number(event.target.value) || 2)}
                          />
                        </label>
                      ) : null}
                      {strategy === "mean_reversion" ? (
                        <>
                          <label className="alert-field quant-field-small">
                            <span>Window</span>
                            <input
                              type="number"
                              min={5}
                              max={200}
                              value={window}
                              onChange={(event) => setWindow(Number(event.target.value) || 5)}
                            />
                          </label>
                          <label className="alert-field quant-field-small">
                            <span>Entry %</span>
                            <input
                              type="number"
                              min={0.1}
                              max={49}
                              step={0.1}
                              value={entryPct}
                              onChange={(event) => setEntryPct(Number(event.target.value) || 0.1)}
                            />
                          </label>
                        </>
                      ) : null}
                      <label className="alert-field quant-field-capital">
                        <span>Initial capital</span>
                        <input
                          type="number"
                          min={1000}
                          max={100000000}
                          step={1000}
                          value={initialCapital}
                          onChange={(event) =>
                            setInitialCapital(Number(event.target.value) || 1000)
                          }
                        />
                      </label>
                      <label className="alert-field quant-field-small">
                        <span>Cost bps</span>
                        <input
                          type="number"
                          min={0}
                          max={500}
                          value={costBps}
                          onChange={(event) => setCostBps(Number(event.target.value) || 0)}
                        />
                      </label>
                      <label className="alert-field quant-field-small">
                        <span>Slippage bps</span>
                        <input
                          type="number"
                          min={0}
                          max={500}
                          value={slippageBps}
                          onChange={(event) => setSlippageBps(Number(event.target.value) || 0)}
                        />
                      </label>
                    </div>
                  ) : null}

                  <div className="quant-form-row">
                    <label className="alert-field quant-field-title">
                      <span>Title (optional)</span>
                      <input
                        value={title}
                        onChange={(event) => setTitle(event.target.value)}
                        maxLength={80}
                      />
                    </label>
                    <label className="alert-field quant-field-question">
                      <span>Question (optional)</span>
                      <input
                        value={question}
                        onChange={(event) => setQuestion(event.target.value)}
                        maxLength={500}
                        placeholder="What am I testing?"
                      />
                    </label>
                    <button className="auth-submit quant-run-button" type="submit" disabled={busy}>
                      {busy ? "Calculating…" : "Run & save"}
                    </button>
                  </div>
                  <p className="quant-form-footnote">
                    The run is saved only after the calculation succeeds. Bars are pinned at
                    retrieval; missing dates are excluded, never filled.
                  </p>
                </form>

                {run && result ? (
                  <ResultPanel
                    run={run}
                    result={result}
                    verification={verification}
                    busy={busy}
                    onVerify={verify}
                    onOpenResearch={onOpenResearch}
                  />
                ) : (
                  <div className="quant-empty-result">
                    <span className="state-kicker">No result yet</span>
                    <p>
                      Configure an analysis above. The result, tables, chart series, assumptions and
                      provenance will appear here once the run completes and is saved.
                    </p>
                    <span>
                      {symbolsText.trim() ? `Will use ${symbolsText}` : `Will use ${symbol}`} ·{" "}
                      {range} · {mode.replaceAll("_", " ")}
                    </span>
                  </div>
                )}
              </>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
