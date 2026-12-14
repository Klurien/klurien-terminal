"use client";

import { useEffect, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { formatUtc } from "@/lib/format";
import type {
  CompanyCompareEnvelope,
  CompanyEnvelope,
  CompanyFilingsEnvelope,
  CompanyRatioCell,
  CompanyStatementsEnvelope,
} from "@/lib/types";

interface CompanyViewProps {
  symbol: string;
}

const METRIC_LABELS: Record<string, string> = {
  revenue: "REVENUE",
  gross_profit: "GROSS PROFIT",
  operating_income: "OPERATING INCOME",
  net_income: "NET INCOME",
  eps_diluted: "EPS (DILUTED)",
  assets: "TOTAL ASSETS",
  liabilities: "LIABILITIES",
  equity: "SHAREHOLDERS' EQUITY",
  operating_cash_flow: "OPERATING CASH FLOW",
  capex: "CAPEX (PAID)",
};

const HEADLINE_METRICS = ["revenue", "net_income", "eps_diluted", "operating_cash_flow"];

const COMPARISON_METRICS = [
  "revenue",
  "gross_profit",
  "operating_income",
  "net_income",
  "eps_diluted",
  "assets",
  "liabilities",
  "equity",
  "operating_cash_flow",
  "capex",
];

const COMPARISON_RATIOS = [
  "gross_margin",
  "operating_margin",
  "net_margin",
  "free_cash_flow_margin",
  "return_on_assets",
  "return_on_equity",
  "liabilities_to_equity",
  "current_ratio",
  "revenue_growth",
];

function formatMoney(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "—";
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
  if (absolute >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (absolute >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${value.toFixed(2)}`;
}

function formatMetric(name: string, value: number | string | null | undefined): string {
  if (value == null) return "—";
  const numeric = typeof value === "number" ? value : Number(value);
  if (Number.isNaN(numeric)) return "—";
  if (name === "eps_diluted") return numeric.toFixed(2);
  return formatMoney(numeric);
}

function formatRatio(unit: "ratio" | "multiple", value: number | null): string {
  if (value == null) return "—";
  if (unit === "ratio") return `${(value * 100).toFixed(1)}%`;
  return `${value.toFixed(2)}x`;
}

function ratioDisplay(cell: CompanyRatioCell | undefined): string {
  if (!cell) return "—";
  if (cell.status === "undefined") return "n/a";
  if (cell.status === "not_meaningful") return "n.m.";
  if (cell.status !== "ok") return "—";
  return formatRatio(cell.unit, cell.value);
}

function ratioTitle(cell: CompanyRatioCell | undefined): string {
  if (!cell) return "Not calculated.";
  if (cell.status !== "ok") {
    const missing = cell.missing.length ? ` Missing: ${cell.missing.join(", ")}.` : "";
    return `${cell.formula}. ${cell.note ?? cell.status}.${missing}`;
  }
  const inputs = cell.inputs
    .map(
      (input) =>
        `${input.metric} ${formatMetric(input.metric, input.value)} (${input.period_end}, ${input.relationship === "prior_period" ? "prior" : "current"})`,
    )
    .join(" · ");
  return `${cell.formula}. Inputs: ${inputs}`;
}

interface CompanySnapshot {
  key: string;
  profile: CompanyEnvelope | null;
  filings: CompanyFilingsEnvelope | null;
  statements: CompanyStatementsEnvelope | null;
  error: string | null;
}

export default function CompanyView({ symbol }: CompanyViewProps) {
  const [period, setPeriod] = useState<"annual" | "quarterly">("annual");
  const [compareInput, setCompareInput] = useState("");
  const [comparison, setComparison] = useState<CompanyCompareEnvelope | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);
  const key = `${symbol}|${period}`;
  const [snapshot, setSnapshot] = useState<CompanySnapshot>({
    key: "",
    profile: null,
    filings: null,
    statements: null,
    error: null,
  });

  useEffect(() => {
    const controller = new AbortController();
    const requestKey = key;
    // Resolve the filer first: for a non-SEC instrument there is no point in
    // firing three requests that all 404.
    api
      .company(symbol, controller.signal)
      .then((profile) =>
        Promise.all([
          api.companyFilings(symbol, controller.signal),
          api.companyStatements(symbol, period, controller.signal),
        ]).then(([filings, statements]) => {
          setSnapshot({ key: requestKey, profile, filings, statements, error: null });
        }),
      )
      .catch((caught) => {
        if (caught instanceof DOMException && caught.name === "AbortError") return;
        setSnapshot({
          key: requestKey,
          profile: null,
          filings: null,
          statements: null,
          error:
            caught instanceof ApiError
              ? caught.message
              : "Company data could not be loaded from the SEC service.",
        });
      });
    return () => controller.abort();
  }, [key, period, symbol]);

  const current = snapshot.key === key;
  const profile = current ? snapshot.profile : null;
  const filings = current ? snapshot.filings : null;
  const statements = current ? snapshot.statements : null;
  const error = current ? snapshot.error : null;
  const loading = !current;

  const meta = statements?.meta ?? profile?.meta;
  const contentHash = typeof meta?.content_hash === "string" ? meta.content_hash : null;
  const sourceUrl = typeof meta?.source_url === "string" ? meta.source_url : null;
  const table = statements?.data.table ?? [];
  const metricNames = statements ? Object.keys(statements.data.metrics) : [];
  const latest = table[0];
  const ratioEngine = statements?.data.ratio_engine ?? null;
  const ratioDefinitions = ratioEngine?.definitions ?? [];
  const ratioPeriods = ratioEngine?.periods ?? [];

  const runComparison = () => {
    const unique = Array.from(
      new Set(
        compareInput
          .split(",")
          .map((item) => item.trim().toUpperCase())
          .filter(Boolean),
      ),
    );
    if (unique.length < 2 || unique.length > 5) {
      setCompareError("Enter 2-5 unique SEC filer symbols, separated by commas.");
      return;
    }
    setComparing(true);
    setCompareError(null);
    api
      .companyCompare(unique, period)
      .then((result) => setComparison(result))
      .catch((caught) => {
        setCompareError(
          caught instanceof ApiError ? caught.message : "Company comparison failed.",
        );
      })
      .finally(() => setComparing(false));
  };

  return (
    <section className="company-view" aria-label={`Company research for ${symbol}`}>
      <div className="company-toolbar">
        <span className="company-toolbar-label">SEC COMPANY INTELLIGENCE</span>
        <div className="company-periods" role="group" aria-label="Statement period">
          <button
            className={`toolbar-button ${period === "annual" ? "is-active" : ""}`}
            onClick={() => setPeriod("annual")}
          >
            ANNUAL
          </button>
          <button
            className={`toolbar-button ${period === "quarterly" ? "is-active" : ""}`}
            onClick={() => setPeriod("quarterly")}
          >
            QUARTERLY
          </button>
        </div>
        {meta ? (
          <span className="company-toolbar-source">
            {meta.provider.toUpperCase()} · {meta.cache.toUpperCase()}
          </span>
        ) : null}
      </div>

      {loading ? (
        <div className="company-state">
          <span className="state-kicker">QUERYING SEC EDGAR</span>
          <p className="state-title">Resolving {symbol} to a CIK and loading XBRL facts…</p>
          <p className="state-note">Values are shown only after the official filing data arrives.</p>
        </div>
      ) : null}

      {!loading && error ? (
        <div className="company-state" role="alert">
          <span className="state-kicker">NO COMPANY RECORD</span>
          <p className="state-title">{error}</p>
          <p className="state-note">
            Company research covers filers in the SEC EDGAR directory. Instruments such as crypto
            pairs, FX rates and commodities have no company filing record, and nothing is invented
            for them.
          </p>
        </div>
      ) : null}

      {!loading && !error && profile ? (
        <>
          <header className="company-header">
            <div>
              <div className="breadcrumb">
                <span>COMPANY</span>
                <span className="breadcrumb-sep">/</span>
                <span>{profile.data.profile.sic_description ?? "SEC FILER"}</span>
                <span className="breadcrumb-sep">/</span>
                <span className="breadcrumb-symbol">CIK {profile.data.profile.cik}</span>
              </div>
              <h2 className="company-name">{profile.data.profile.name}</h2>
              <div className="instrument-subline">
                <span className="mono-symbol">{profile.data.profile.symbol}</span>
                <span className="subline-sep">·</span>
                <span>{profile.data.profile.exchanges.join(" / ") || "EXCHANGE UNKNOWN"}</span>
                <span className="subline-sep">·</span>
                <span>{profile.data.profile.state_of_incorporation ?? "—"}</span>
                <span className="subline-sep">·</span>
                <span>FY END {profile.data.profile.fiscal_year_end ?? "—"}</span>
                {profile.data.profile.latest_filing ? (
                  <>
                    <span className="subline-sep">·</span>
                    <span>
                      LATEST {profile.data.profile.latest_filing.form} ·{" "}
                      {profile.data.profile.latest_filing.filed_date}
                    </span>
                  </>
                ) : null}
              </div>
            </div>
            <div className="company-header-links">
              {profile.data.profile.website ? (
                <a href={profile.data.profile.website} target="_blank" rel="noreferrer noopener">
                  COMPANY SITE ↗
                </a>
              ) : null}
              <a
                href={`https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${profile.data.profile.cik}&type=10-&dateb=&owner=include&count=40`}
                target="_blank"
                rel="noreferrer noopener"
              >
                SEC FILINGS ↗
              </a>
            </div>
          </header>

          <div className="company-compare-bar">
            <span className="company-compare-label">COMPARE</span>
            <input
              value={compareInput}
              onChange={(event) => setCompareInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") runComparison();
              }}
              placeholder="AAPL,MSFT"
              aria-label="Symbols to compare, separated by commas"
              spellCheck={false}
            />
            <button
              className="toolbar-button is-active"
              onClick={runComparison}
              disabled={comparing}
            >
              {comparing ? "LOADING…" : "RUN"}
            </button>
            {comparison ? (
              <button
                className="toolbar-button"
                onClick={() => {
                  setComparison(null);
                  setCompareError(null);
                }}
              >
                CLEAR
              </button>
            ) : null}
            <span className="company-compare-hint">
              SEC filers only · 2-5 symbols · {period}
            </span>
            {compareError ? (
              <span className="company-compare-error" role="alert">
                {compareError}
              </span>
            ) : null}
          </div>

          {latest ? (
            <div className="company-headline">
              {HEADLINE_METRICS.map((name) => (
                <div className="company-kpi" key={name}>
                  <span>{METRIC_LABELS[name] ?? name.toUpperCase()}</span>
                  <b>{formatMetric(name, latest[name])}</b>
                  <em>{String(latest.period_end)}</em>
                </div>
              ))}
            </div>
          ) : null}

          <div className="company-columns">
            <div className="company-section">
              <div className="alert-column-head">
                <span>{period.toUpperCase()} STATEMENTS · AS REPORTED</span>
                <span>{table.length} periods</span>
              </div>
              {table.length === 0 ? (
                <p className="command-hint alert-empty">
                  No tracked XBRL metrics were reported for this period.
                </p>
              ) : (
                <div className="company-table-wrap">
                  <table className="company-table">
                    <thead>
                      <tr>
                        <th scope="col">METRIC</th>
                        {table.map((row) => (
                          <th scope="col" key={String(row.period_end)}>
                            {String(row.period_end).slice(0, 7)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {metricNames.map((name) => (
                        <tr key={name}>
                          <th scope="row">{METRIC_LABELS[name] ?? name.toUpperCase()}</th>
                          {table.map((row) => (
                            <td key={`${name}-${String(row.period_end)}`}>
                              {formatMetric(name, row[name])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {statements ? (
                <p className="company-note">
                  {statements.data.notes[0]} {statements.data.notes[2]} Source concept names are
                  preserved per metric in the API response.
                </p>
              ) : null}
            </div>

            <div className="company-section">
              <div className="alert-column-head">
                <span>RECENT FILINGS</span>
                <span>{filings?.data.filings.length ?? 0}</span>
              </div>
              <div className="company-filings">
                {filings?.data.filings.map((filing) => (
                  <a
                    className="company-filing"
                    key={filing.accession_number}
                    href={filing.url}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    <span className="company-filing-form">{filing.form}</span>
                    <span className="company-filing-date">{filing.filed_date}</span>
                    <span className="company-filing-desc">{filing.description ?? "—"}</span>
                    <span className="company-filing-open">↗</span>
                  </a>
                ))}
                {filings && filings.data.filings.length === 0 ? (
                  <p className="command-hint alert-empty">No filings stored.</p>
                ) : null}
              </div>
            </div>
          </div>

          {comparison ? (
            <div className="company-section company-compare">
              <div className="alert-column-head">
                <span>
                  COMPANY COMPARISON · {comparison.data.period.toUpperCase()} ·{" "}
                  {comparison.data.comparability.status.replaceAll("_", " ").toUpperCase()}
                </span>
                <span>
                  {comparison.data.companies.length}/{comparison.data.requested.length} LOADED
                </span>
              </div>
              {comparison.data.comparability.warning ? (
                <p className="company-compare-warning" role="status">
                  {comparison.data.comparability.warning}
                </p>
              ) : null}
              {comparison.data.errors.length > 0 ? (
                <p className="company-compare-warning" role="alert">
                  FAILED:{" "}
                  {comparison.data.errors
                    .map((item) => `${item.symbol} (${item.code})`)
                    .join(" · ")}
                </p>
              ) : null}
              {comparison.data.period !== period ? (
                <p className="company-compare-warning" role="status">
                  Period changed to {period}. Press RUN to recalculate the comparison.
                </p>
              ) : null}
              <div className="company-table-wrap company-compare-wrap">
                <table className="company-table company-compare-table">
                  <thead>
                    <tr>
                      <th scope="col">METRIC / RATIO</th>
                      {comparison.data.companies.map((company) => (
                        <th scope="col" key={company.symbol}>
                          <span>{company.symbol}</span>
                          <small>{company.latest_period ?? "NO PERIOD"}</small>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {COMPARISON_METRICS.map((name) => (
                      <tr key={name}>
                        <th scope="row">{METRIC_LABELS[name] ?? name.toUpperCase()}</th>
                        {comparison.data.companies.map((company) => (
                          <td key={`${company.symbol}-${name}`}>
                            {formatMetric(name, company.metrics[name])}
                          </td>
                        ))}
                      </tr>
                    ))}
                    {COMPARISON_RATIOS.map((name) => {
                      const definition = ratioDefinitions.find((item) => item.id === name);
                      return (
                        <tr className="is-ratio" key={name}>
                          <th scope="row">
                            <span>{definition?.label ?? name.toUpperCase()}</span>
                            <small>{definition?.formula ?? "ratio"}</small>
                          </th>
                          {comparison.data.companies.map((company) => {
                            const cell = company.ratios[name];
                            return (
                              <td
                                className={cell?.status === "ok" ? undefined : "is-missing"}
                                key={`${company.symbol}-${name}`}
                                title={ratioTitle(cell)}
                              >
                                {ratioDisplay(cell)}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="company-compare-sources">
                {comparison.data.companies.map((company) => (
                  <span key={company.symbol}>
                    {company.symbol} SNAPSHOT{" "}
                    <b>{company.source.content_hash?.slice(0, 22) ?? "NO HASH"}…</b>
                  </span>
                ))}
              </div>
              <p className="company-note">
                Values are as-reported by each company for its own period end. Missing facts stay
                missing. Ratios are recalculated from the same pinned XBRL snapshot as the
                single-company view.
              </p>
            </div>
          ) : null}

          {ratioEngine && ratioPeriods.length > 0 ? (
            <div className="company-section company-ratios">
              <div className="alert-column-head">
                <span>FINANCIAL RATIOS · DERIVED FROM SAME-PERIOD XBRL</span>
                <span>
                  ENGINE {ratioEngine.version} · {ratioEngine.coverage.available}/
                  {ratioEngine.coverage.total} AVAILABLE
                </span>
              </div>
              <div className="company-table-wrap company-ratio-wrap">
                <table className="company-table company-ratio-table">
                  <thead>
                    <tr>
                      <th scope="col">RATIO / FORMULA</th>
                      {ratioPeriods.map((period) => (
                        <th scope="col" key={period.period_end}>
                          {period.period_end.slice(0, 7)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {ratioDefinitions.map((definition) => (
                      <tr key={definition.id}>
                        <th scope="row">
                          <span>{definition.label}</span>
                          <small>{definition.formula}</small>
                        </th>
                        {ratioPeriods.map((period) => {
                          const cell = period.ratios[definition.id];
                          return (
                            <td
                              className={cell?.status === "ok" ? undefined : "is-missing"}
                              key={`${definition.id}-${period.period_end}`}
                              title={ratioTitle(cell)}
                            >
                              {ratioDisplay(cell)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="company-note">
                {ratioEngine.notes[0]} {ratioEngine.notes[1]} Hover a cell for its inputs.
              </p>
            </div>
          ) : null}

          <div className="company-provenance">
            <span>
              SOURCE <b>{meta?.provider_name ?? "SEC EDGAR"}</b>
            </span>
            <span>
              RETRIEVED <b>{formatUtc(meta?.retrieved_at)}</b>
            </span>
            <span>
              REDISTRIBUTION <b>{meta?.license.redistribution ?? "public record"}</b>
            </span>
            {contentHash ? (
              <span title={contentHash}>
                SNAPSHOT <b>{contentHash.slice(0, 22)}…</b>
              </span>
            ) : null}
            {sourceUrl ? (
              <a href={sourceUrl} target="_blank" rel="noreferrer noopener">
                SOURCE ↗
              </a>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
