"use client";

import { useEffect, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { formatUtc } from "@/lib/format";
import type {
  CompanyReportRunResult,
  QuantLabResult,
  QuantResult,
  ResearchRun,
  ResearchVerification,
} from "@/lib/types";
import { LabTable, LineChart, formatValue } from "./QuantLabView";

interface ResearchViewProps {
  symbol: string;
  signedIn: boolean;
  onRequestSignIn: () => void;
}

const RANGES = ["1mo", "3mo", "6mo", "1y"];

function isSupportedCrypto(value: string): boolean {
  return /^[A-Z0-9]{1,20}-USD$/.test(value.toUpperCase());
}

function pct(value: number | null | undefined): string {
  return value == null ? "—" : `${(value * 100).toFixed(2)}%`;
}

function num(value: number | null | undefined, digits = 3): string {
  return value == null ? "—" : value.toFixed(digits);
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
  return (status ?? "unverified").replaceAll("_", " ");
}

export default function ResearchView({ symbol, signedIn, onRequestSignIn }: ResearchViewProps) {
  const [runs, setRuns] = useState<ResearchRun[]>([]);
  const [runQuery, setRunQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ResearchRun | null>(null);
  const [verification, setVerification] = useState<ResearchVerification | null>(null);
  const [busy, setBusy] = useState(false);

  const [symbolsText, setSymbolsText] = useState("");
  const [range, setRange] = useState("6mo");
  const [title, setTitle] = useState("");
  const [question, setQuestion] = useState("");

  useEffect(() => {
    if (!signedIn) return;
    const controller = new AbortController();
    api
      .researchRuns(controller.signal)
      .then((response) => {
        setRuns(
          response.data.runs.filter(
            (run) =>
              run.kind !== "company_snapshot" &&
              (run.inputs.symbols ?? []).every((value) =>
                isSupportedCrypto(value),
              ),
          ),
        );
        setError(null);
      })
      .catch((caught) => {
        if (caught instanceof DOMException && caught.name === "AbortError") return;
        setError(caught instanceof ApiError ? caught.message : "Could not load research runs.");
      });
    return () => controller.abort();
  }, [signedIn]);

  const createRun = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!signedIn || busy) return;
    const raw = symbolsText.trim() || symbol;
    const symbols = Array.from(
      new Set(
        raw
          .split(/[,\s]+/)
          .map((item) => item.trim().toUpperCase())
          .filter(Boolean),
      ),
    ).slice(0, 3);
    if (symbols.length === 0) {
      setError("Enter at least one symbol.");
      return;
    }
    const unsupported = symbols.filter((value) => !isSupportedCrypto(value));
    if (unsupported.length > 0) {
      setError(`Crypto-only: unsupported ${unsupported.join(", ")}.`);
      return;
    }
    setBusy(true);
    setError(null);
    setVerification(null);
    try {
      const response = await api.createQuantRun(symbols, "1d", range, title, question);
      setSelected(response.data.run);
      setRuns((previous) => [response.data.run, ...previous]);
      setTitle("");
      setQuestion("");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "The analysis could not be completed.");
    } finally {
      setBusy(false);
    }
  };

  const openRun = async (run: ResearchRun) => {
    setBusy(true);
    setError(null);
    setVerification(null);
    try {
      const response = await api.researchRun(run.id);
      setSelected(response.data.run);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not load the run.");
    } finally {
      setBusy(false);
    }
  };

  const verify = async (includeLive: boolean) => {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await api.verifyResearchRun(selected.id, includeLive);
      setSelected(response.data.run);
      setVerification(response.data.verification);
      setRuns((previous) =>
        previous.map((run) => (run.id === response.data.run.id ? response.data.run : run)),
      );
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Verification failed.");
    } finally {
      setBusy(false);
    }
  };

  const companyResult =
    selected?.kind === "company_snapshot"
      ? ((selected.result as CompanyReportRunResult | null) ?? null)
      : null;
  const result =
    selected?.kind === "quant_analysis"
      ? ((selected.result as QuantResult | null) ?? null)
      : null;
  const labResult =
    selected?.kind === "quant_lab"
      ? ((selected.result as QuantLabResult | null) ?? null)
      : null;
  // Reports saved before comparability v2 do not carry these fields, but they
  // are immutable and must remain readable.
  const companyWarnings = companyResult
    ? [...(companyResult.comparability.warnings ?? []), ...(companyResult.warnings ?? [])]
    : [];
  const runNeedle = runQuery.trim().toLowerCase();
  const visibleRuns = runNeedle
    ? runs.filter((run) =>
        `${run.title} ${run.question ?? ""} ${run.result_hash} ${run.inputs.symbols?.join(" ") ?? ""} ${run.kind}`
          .toLowerCase()
          .includes(runNeedle),
      )
    : runs;

  return (
    <section className="research-view" aria-label="Research reproducibility log">
      <header className="view-head">
        <div>
          <h2>Research log</h2>
          <p>Reproducible crypto analyses pinned to dataset snapshots and SHA-256 hashes.</p>
        </div>
        <div className="view-provenance">
          <div className="provenance-line">
            <span className="source-pill">Klurien Quant</span>
            <span>Engine {selected?.engine ?? "klurien-quant"}</span>
          </div>
          <span className="provenance-time">
            {signedIn
              ? `${runs.length} run${runs.length === 1 ? "" : "s"} · SHA-256 pinned`
              : "Sign in to run and verify analyses"}
          </span>
        </div>
      </header>
      {!signedIn ? (
        <div className="company-state research-signin">
          <span className="state-kicker">Sign-in required</span>
          <p className="state-title">Research runs are stored per user.</p>
          <p className="state-note">
            Sign in to run reproducible analyses, revisit past results and replay them against
            pinned datasets.
          </p>
          <ul className="state-capabilities" aria-label="Research log capabilities">
            <li>
              <b>Pinned snapshots</b>
              <span>
                Every run stores its inputs, dataset snapshot and SHA-256 result hash so it can be
                replayed without refetching market data.
              </span>
            </li>
            <li>
              <b>Verification</b>
              <span>
                Recompute results against the stored snapshot and inspect drift, missing data or
                calculation mismatches.
              </span>
            </li>
            <li>
              <b>Quant &amp; company reports</b>
              <span>
                Revisit Quant Lab analyses and company snapshot reports from one reproducibility
                log.
              </span>
            </li>
          </ul>
          <button className="state-action" onClick={onRequestSignIn}>
            Sign in
          </button>
        </div>
      ) : (
        <>
          <form className="research-form" onSubmit={createRun}>
            <label className="alert-field research-field-symbols">
              <span>Symbols (max 3)</span>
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
                {RANGES.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </label>
            <label className="alert-field research-field-title">
              <span>Title (optional)</span>
              <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={80} />
            </label>
            <label className="alert-field research-field-question">
              <span>Question (optional)</span>
              <input
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                maxLength={500}
                placeholder="What am I testing?"
              />
            </label>
            <button className="auth-submit" type="submit" disabled={busy}>
              {busy ? "Running…" : "Run analysis"}
            </button>
          </form>

          {error ? (
            <div className="command-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="research-columns">
            <div className="research-list-column">
              <div className="alert-column-head">
                <span>Saved runs · {visibleRuns.length}{runNeedle ? ` of ${runs.length}` : ""}</span>
                <span>
                  engine {selected?.engine ?? "klurien-quant"}
                </span>
              </div>
              <input
                className="research-run-search"
                type="search"
                value={runQuery}
                onChange={(event) => setRunQuery(event.target.value)}
                placeholder="Filter by title, symbol, question or hash…"
                aria-label="Filter saved research runs"
              />
              <div className="research-run-list">
                {runs.length === 0 ? (
                  <p className="command-hint alert-empty">
                    No runs yet. Run an analysis to create the first reproducible record.
                  </p>
                ) : visibleRuns.length === 0 ? (
                  <p className="command-hint alert-empty">No run matches “{runQuery}”.</p>
                ) : (
                  visibleRuns.map((run) => (
                    <button
                      className={`research-run ${selected?.id === run.id ? "is-active" : ""}`}
                      key={run.id}
                      onClick={() => openRun(run)}
                      disabled={busy}
                    >
                      <span className="research-run-title">{run.title}</span>
                      <span className="research-run-sub">
                        {formatUtc(run.created_at)} · {run.inputs.symbols?.join(" ")} ·{" "}
                        {run.result_hash.slice(0, 15)}…
                      </span>
                      <span
                        className={`research-run-status ${verificationTone(run.verification.status)}`}
                      >
                        {(run.verification.status ?? "unverified").replaceAll("_", " ")}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>

            <div className="research-detail-column">
              {selected ? (
                <>
                  <div className="research-detail-head">
                    <div>
                      <h2>{selected.title}</h2>
                      <p>
                        {selected.question ?? "No question recorded."} ·{" "}
                        {formatUtc(selected.created_at)}
                      </p>
                    </div>
                    <div className="research-detail-actions">
                      {selected.kind === "company_snapshot" ? (
                        <button
                          className="workspace-action"
                          onClick={() => verify(false)}
                          disabled={busy}
                          title="Recompute the stored result hash and check recorded source hashes; no SEC refetch"
                        >
                          {busy ? "Checking…" : "Verify integrity"}
                        </button>
                      ) : (
                        <>
                          <button
                            className="workspace-action"
                            onClick={() => verify(false)}
                            disabled={busy}
                            title="Recompute from the pinned snapshot only; no provider calls"
                          >
                            {busy ? "Checking…" : "Replay snapshot"}
                          </button>
                          <button
                            className="workspace-action"
                            onClick={() => verify(true)}
                            disabled={busy}
                            title="Replay the snapshot and compare it with freshly fetched data"
                          >
                            {busy ? "Checking…" : "Check live"}
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {verification ? (
                    <div className={`research-verification ${verificationTone(verification.status)}`}>
                      <b>Overall: {readableStatus(verification.status)}</b>
                      {verification.integrity ? (
                        <>
                          <span>
                            Stored result:{" "}
                            {verification.integrity.recomputed_result_hash ===
                            verification.integrity.expected_result_hash
                              ? "hash matches"
                              : "hash mismatch"}{" "}
                            · {verification.integrity.recomputed_result_hash.slice(0, 26)}…
                          </span>
                          <span>
                            Recorded sources: {verification.integrity.sources.length} ·{" "}
                            {verification.integrity.missing_source_hashes.length} unmatched
                          </span>
                        </>
                      ) : null}
                      {verification.snapshot ? (
                        <span>
                          Snapshot replay: {readableStatus(verification.snapshot.status)} ·{" "}
                          {verification.snapshot.recomputed_result_hash
                            ? `${verification.snapshot.recomputed_result_hash.slice(0, 26)}…`
                            : "no recomputed hash"}
                        </span>
                      ) : null}
                      {verification.live ? (
                        <span>
                          Live data: {readableStatus(verification.live.status)}
                          {verification.live.detail ? ` · ${verification.live.detail}` : ""}
                        </span>
                      ) : null}
                      {verification.detail ? <span>{verification.detail}</span> : null}
                      {(verification.snapshot?.datasets ?? verification.dataset_checks ?? []).map(
                        (check) => (
                          <span key={`${check.symbol}-${check.bar_set_id ?? "none"}`}>
                            {check.symbol} · snapshot{" "}
                            {check.bar_set_id != null ? `#${check.bar_set_id}` : "missing"} ·{" "}
                            {check.match ? "hash match" : "Hash mismatch"}
                            {check.detail ? ` · ${check.detail}` : ""}
                          </span>
                        ),
                      )}
                    </div>
                  ) : null}

                  <div className="research-facts">
                    <div>
                      <span>Engine</span>
                      <b>
                        {selected.engine} v{selected.engine_version}
                      </b>
                    </div>
                    <div>
                      <span>Model</span>
                      <b>{selected.model.name ?? "deterministic (no model)"}</b>
                    </div>
                    <div>
                      <span>{companyResult ? "Period / limit" : "Interval / range"}</span>
                      <b>
                        {companyResult
                          ? `${companyResult.period} / ${companyResult.limit}`
                          : `${selected.inputs.interval} / ${selected.inputs.range}`}
                      </b>
                    </div>
                    <div>
                      <span>Result hash</span>
                      <b title={selected.result_hash}>{selected.result_hash.slice(0, 24)}…</b>
                    </div>
                  </div>

                  <div className="research-datasets">
                    <span className="provider-section-label">Datasets consumed</span>
                    {selected.sources.map((source) => (
                      <div className="research-dataset" key={source.label}>
                        <span>{source.label}</span>
                        <span>{source.provider ?? "unknown"}</span>
                        <span title={source.content_hash ?? undefined}>
                          {source.bar_set_id != null ? `#${source.bar_set_id} · ` : "no snapshot · "}
                          {source.content_hash?.slice(0, 24) ?? "no hash"}…
                        </span>
                        <span>{formatUtc(source.retrieved_at)}</span>
                      </div>
                    ))}
                  </div>

                  {companyResult ? (
                    <div className="research-company-report">
                      <div className="research-facts">
                        <div>
                          <span>Comparability</span>
                          <b>
                            {companyResult.comparability.status
                              .replaceAll("_", " ")
                              .toUpperCase()}
                          </b>
                        </div>
                        <div>
                          <span>Ratio engine</span>
                          <b>
                            {companyResult.ratio_engine?.version
                              ? `v${companyResult.ratio_engine.version}`
                              : "—"}
                          </b>
                        </div>
                        <div>
                          <span>Missing values</span>
                          <b>
                            {String(
                              selected.assumptions.missing_values ?? "not_filled",
                            ).replaceAll("_", " ")}
                          </b>
                        </div>
                        <div>
                          <span>Accounting</span>
                          <b>{companyResult.comparability.accounting_standard ?? "—"}</b>
                        </div>
                      </div>
                      {companyWarnings.length > 0 ? (
                        <div className="research-company-warnings">
                          {companyWarnings.map((warning) => (
                            <span key={warning}>{warning}</span>
                          ))}
                        </div>
                      ) : null}
                      <div className="research-datasets">
                        <span className="provider-section-label">Companies pinned</span>
                        {companyResult.companies.map((company) => (
                          <div className="research-dataset" key={company.symbol}>
                            <span>{company.symbol}</span>
                            <span>{company.name ?? "—"}</span>
                            <span>{company.latest_period ?? "no period"}</span>
                            <span title={company.source.content_hash ?? undefined}>
                              {(company.source.content_hash ?? "no hash").slice(0, 24)}…
                            </span>
                          </div>
                        ))}
                      </div>
                      {selected.report_markdown ? (
                        <pre className="research-report-markdown">{selected.report_markdown}</pre>
                      ) : null}
                    </div>
                  ) : null}

                  {labResult ? (
                    <div className="research-lab-report">
                      <div className="quant-summary-grid">
                        {labResult.summary.map((item) => (
                          <div className={`quant-summary-card is-${item.tone}`} key={item.label}>
                            <span>{item.label}</span>
                            <b>{formatValue(item.value, item.format)}</b>
                          </div>
                        ))}
                      </div>
                      {labResult.warnings.length > 0 ? (
                        <div className="quant-warnings">
                          <span className="provider-section-label">Method and data warnings</span>
                          {labResult.warnings.map((warning) => (
                            <span key={warning}>{warning}</span>
                          ))}
                        </div>
                      ) : null}
                      {labResult.series.map((series) => (
                        <LineChart key={series.title} series={series} />
                      ))}
                      {labResult.tables.map((table) => (
                        <LabTable key={table.title} table={table} />
                      ))}
                      <details className="research-report quant-details">
                        <summary>Methodology &amp; calculations</summary>
                        <div className="research-assumptions">
                          {Object.entries(labResult.assumptions).map(([key, value]) => (
                            <span key={key}>
                              {key}: <b>{String(value)}</b>
                            </span>
                          ))}
                        </div>
                        <div className="quant-calculations">
                          {labResult.calculations.map((calculation) => (
                            <span key={calculation.name}>
                              {calculation.name}: <b>{calculation.formula}</b> ({calculation.unit})
                            </span>
                          ))}
                        </div>
                      </details>
                    </div>
                  ) : null}

                  {result ? (
                    <>
                      <div className="research-table-wrap">
                        <table className="company-table">
                          <thead>
                            <tr>
                              <th scope="col">Symbol</th>
                              <th scope="col">Obs</th>
                              <th scope="col">Cum.</th>
                              <th scope="col">Ann. vol</th>
                              <th scope="col">Sharpe</th>
                              <th scope="col">Max DD</th>
                            </tr>
                          </thead>
                          <tbody>
                            {Object.entries(result.symbols).map(([name, metrics]) => (
                              <tr key={name}>
                                <th scope="row">{name}</th>
                                <td>{metrics.observations}</td>
                                <td>{pct(metrics.cumulative_return)}</td>
                                <td>{pct(metrics.annualized_volatility)}</td>
                                <td>{num(metrics.sharpe_rf0)}</td>
                                <td>{pct(metrics.max_drawdown)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      {Object.values(result.symbols).some(
                        (metrics) => metrics.sortino_rf0 != null,
                      ) ? (
                        <div className="research-table-wrap">
                          <table className="company-table">
                            <thead>
                              <tr>
                                <th scope="col">Risk</th>
                                <th scope="col">Sortino</th>
                                <th scope="col">Downside dev</th>
                                <th scope="col">VaR 95</th>
                                <th scope="col">CVaR 95</th>
                                <th scope="col">Win rate</th>
                                <th scope="col">Max DD days</th>
                              </tr>
                            </thead>
                            <tbody>
                              {Object.entries(result.symbols).map(([name, metrics]) => (
                                <tr key={name}>
                                  <th scope="row">{name}</th>
                                  <td>{num(metrics.sortino_rf0)}</td>
                                  <td>{pct(metrics.downside_deviation)}</td>
                                  <td>{pct(metrics.historical_var_95)}</td>
                                  <td>{pct(metrics.historical_cvar_95)}</td>
                                  <td>{pct(metrics.win_rate)}</td>
                                  <td>{metrics.max_drawdown_duration_days ?? "—"}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : null}

                      {result.correlations.length > 0 ? (
                        <div className="research-correlations">
                          {result.correlations.map((pair) => (
                            <span key={`${pair.a}-${pair.b}`}>
                              ρ({pair.a},{pair.b}) = <b>{num(pair.correlation)}</b> · n={pair.observations}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      <details className="research-report">
                        <summary>Report &amp; assumptions</summary>
                        <pre>{selected.report_markdown}</pre>
                        <div className="research-assumptions">
                          {Object.entries(result.assumptions).map(([key, value]) => (
                            <span key={key}>
                              {key}: <b>{String(value)}</b>
                            </span>
                          ))}
                        </div>
                      </details>
                    </>
                  ) : labResult || companyResult ? null : (
                    <p className="command-hint alert-empty">
                      This run has no stored result (list entries are summaries). Open it again to load
                      the full record.
                    </p>
                  )}
                </>
              ) : (
                <div className="research-empty-detail">
                  <p className="command-hint">
                    Select a saved run to inspect its inputs, hashes, result and verification status.
                  </p>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
