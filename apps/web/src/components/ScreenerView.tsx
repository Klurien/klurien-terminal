"use client";

import { useEffect, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { formatPct, formatUtc } from "@/lib/format";
import type { CompanyScreenerEnvelope, CompanyScreenerRow } from "@/lib/types";

interface ScreenerViewProps {
  onOpenCompany: (symbol: string) => void;
}

interface ScreenerParams {
  min_revenue?: number;
  min_net_margin?: number;
  max_liabilities_to_equity?: number;
  min_current_ratio?: number;
  min_revenue_growth?: number;
  sort?: string;
  order?: string;
  limit?: number;
}

const SORT_OPTIONS = [
  ["revenue", "REVENUE"],
  ["net_margin", "NET MARGIN"],
  ["liabilities_to_equity", "LIABILITIES / EQUITY"],
  ["current_ratio", "CURRENT RATIO"],
  ["revenue_growth", "REVENUE GROWTH"],
] as const;

function formatMoney(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "—";
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
  if (absolute >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (absolute >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${value.toFixed(2)}`;
}

function missingReason(row: CompanyScreenerRow, field: string): string {
  const reasons = row.missing.filter((item) => item.field === field).map((item) => item.reason);
  return reasons.length ? reasons.join("; ") : "not available";
}

export default function ScreenerView({ onOpenCompany }: ScreenerViewProps) {
  const [minRevenueB, setMinRevenueB] = useState("");
  const [minNetMargin, setMinNetMargin] = useState("");
  const [maxLeverage, setMaxLeverage] = useState("");
  const [minCurrent, setMinCurrent] = useState("");
  const [minGrowth, setMinGrowth] = useState("");
  const [sort, setSort] = useState("revenue");
  const [order, setOrder] = useState("desc");
  const [limit, setLimit] = useState("25");
  const [applied, setApplied] = useState<ScreenerParams>({});
  const [result, setResult] = useState<CompanyScreenerEnvelope | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    api
      .companyScreener(applied, controller.signal)
      .then((envelope) => {
        if (active) setResult(envelope);
      })
      .catch((caught) => {
        if (!active || (caught instanceof DOMException && caught.name === "AbortError")) return;
        setError(caught instanceof ApiError ? caught.message : "Screener request failed.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [applied]);

  const run = () => {
    const parse = (raw: string, scale = 1): number | undefined => {
      if (raw.trim() === "") return undefined;
      const value = Number(raw);
      return Number.isFinite(value) ? value * scale : Number.NaN;
    };
    const params: ScreenerParams = {
      min_revenue: parse(minRevenueB, 1_000_000_000),
      min_net_margin: parse(minNetMargin, 0.01),
      max_liabilities_to_equity: parse(maxLeverage),
      min_current_ratio: parse(minCurrent),
      min_revenue_growth: parse(minGrowth, 0.01),
      sort,
      order,
      limit: Number(limit) || 25,
    };
    if (Object.values(params).some((value) => typeof value === "number" && Number.isNaN(value))) {
      setError("Filters must be numbers or empty.");
      return;
    }
    setError(null);
    setLoading(true);
    setApplied({ ...params });
  };

  const reset = () => {
    setMinRevenueB("");
    setMinNetMargin("");
    setMaxLeverage("");
    setMinCurrent("");
    setMinGrowth("");
    setSort("revenue");
    setOrder("desc");
    setLimit("25");
    setError(null);
    setLoading(true);
    setApplied({});
  };

  const data = result?.data;

  return (
    <section className="screener-view" aria-label="Company screener">
      <div className="screener-toolbar">
        <span className="company-toolbar-label">COMPANY SCREENER</span>
        <span className="company-toolbar-source">SEC XBRL · STORED UNIVERSE ONLY</span>
      </div>

      <div className="screener-filters">
        <label>
          MIN REVENUE ($B)
          <input inputMode="decimal" value={minRevenueB} onChange={(e) => setMinRevenueB(e.target.value)} />
        </label>
        <label>
          MIN NET MARGIN (%)
          <input inputMode="decimal" value={minNetMargin} onChange={(e) => setMinNetMargin(e.target.value)} />
        </label>
        <label>
          MAX LIABILITIES / EQUITY
          <input inputMode="decimal" value={maxLeverage} onChange={(e) => setMaxLeverage(e.target.value)} />
        </label>
        <label>
          MIN CURRENT RATIO
          <input inputMode="decimal" value={minCurrent} onChange={(e) => setMinCurrent(e.target.value)} />
        </label>
        <label>
          MIN REVENUE GROWTH (%)
          <input inputMode="decimal" value={minGrowth} onChange={(e) => setMinGrowth(e.target.value)} />
        </label>
        <label>
          SORT
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            {SORT_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          ORDER
          <select value={order} onChange={(e) => setOrder(e.target.value)}>
            <option value="desc">DESC</option>
            <option value="asc">ASC</option>
          </select>
        </label>
        <label>
          LIMIT
          <input inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} />
        </label>
        <div className="screener-actions">
          <button className="toolbar-button is-active" onClick={run} disabled={loading}>
            {loading ? "RUNNING…" : "RUN"}
          </button>
          <button className="toolbar-button" onClick={reset} disabled={loading}>
            RESET
          </button>
        </div>
      </div>

      {error ? (
        <div className="screener-state is-error" role="alert">
          {error}
        </div>
      ) : null}

      {!result && loading ? (
        <div className="screener-state">
          <span className="state-kicker">QUERYING STORED SEC FACTS</span>
          <p className="state-title">Building the screenable universe…</p>
          <p className="state-note">Only companies already ingested by this deployment are covered.</p>
        </div>
      ) : null}

      {data ? (
        <>
          <div className="screener-coverage">
            <span>
              COVERED UNIVERSE <b>{data.universe.company_count}</b> compan
              {data.universe.company_count === 1 ? "y" : "ies"}
            </span>
            <span>
              LAST INGESTION <b>{formatUtc(data.universe.last_ingestion_at)}</b>
            </span>
            <span className="screener-coverage-note">{data.universe.coverage_statement}</span>
          </div>
          <div className="screener-summary">
            <span>MATCHED <b>{data.matched}</b></span>
            <span>RETURNED <b>{data.returned}</b></span>
            <span>MISSING INPUTS <b>{data.excluded.missing_inputs}</b></span>
            <span>OUTSIDE FILTERS <b>{data.excluded.outside_filters}</b></span>
            <span>NO STATEMENTS <b>{data.excluded.no_statements}</b></span>
          </div>
          {data.errors.length > 0 ? (
            <div className="screener-state is-error">
              {data.errors.map((item) => `${item.symbol}: ${item.message}`).join(" · ")}
            </div>
          ) : null}
          <div className="company-table-wrap screener-table-wrap">
            <table className="company-table screener-table">
              <thead>
                <tr>
                  <th scope="col">SYMBOL</th>
                  <th scope="col">PERIOD</th>
                  <th scope="col">REVENUE</th>
                  <th scope="col">NET MARGIN</th>
                  <th scope="col">LIAB / EQ</th>
                  <th scope="col">CURRENT</th>
                  <th scope="col">REV GROWTH</th>
                  <th scope="col">SNAPSHOT</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row) => {
                  const netMargin = row.ratios.net_margin;
                  const leverage = row.ratios.liabilities_to_equity;
                  const current = row.ratios.current_ratio;
                  const growth = row.ratios.revenue_growth;
                  return (
                    <tr key={row.symbol}>
                      <th scope="row">
                        <button className="screener-symbol" onClick={() => onOpenCompany(row.symbol)}>
                          {row.symbol}
                        </button>
                        <small>{row.name}</small>
                      </th>
                      <td>{row.latest_period ?? "—"}</td>
                      <td
                        title={
                          row.metrics.revenue == null
                            ? missingReason(row, "revenue")
                            : "As reported"
                        }
                      >
                        {formatMoney(row.metrics.revenue)}
                      </td>
                      <td title={netMargin?.status ?? missingReason(row, "net_margin")}>
                        {netMargin?.value == null ? "—" : formatPct(netMargin.value * 100)}
                      </td>
                      <td title={leverage?.status ?? missingReason(row, "liabilities_to_equity")}>
                        {leverage?.value == null ? "—" : `${leverage.value.toFixed(2)}x`}
                      </td>
                      <td title={current?.status ?? missingReason(row, "current_ratio")}>
                        {current?.value == null ? "—" : `${current.value.toFixed(2)}x`}
                      </td>
                      <td title={growth?.status ?? missingReason(row, "revenue_growth")}>
                        {growth?.value == null ? "—" : formatPct(growth.value * 100)}
                      </td>
                      <td title={row.source.content_hash}>
                        {row.source.content_hash.slice(0, 14)}…
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {data.rows.length === 0 ? (
            <p className="company-note">
              No company in the covered universe matched these filters. This says nothing about
              companies outside the covered universe.
            </p>
          ) : null}
          <div className="screener-foot">
            <span>PRICE COLUMNS ARE NOT SHOWN: THIS SCREENER USES FUNDAMENTALS ONLY.</span>
            <span>ROWS OPEN IN COMPANY RESEARCH · SNAPSHOT HASH IDENTIFIES THE SEC PAYLOAD</span>
          </div>
        </>
      ) : null}
    </section>
  );
}
