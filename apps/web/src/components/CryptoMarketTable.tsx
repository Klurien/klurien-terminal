"use client";

import { useMemo, useState } from "react";

import { formatCompact, formatPct, formatPrice } from "@/lib/format";
import {
  isTickerFresh,
  tickerSourceLabel,
  useNow,
  type RealtimeTicker,
} from "@/lib/hooks";
import type { CryptoMarketRow } from "@/lib/types";
import Sparkline from "./Sparkline";

type SortKey =
  | "market_cap_rank"
  | "current_price"
  | "price_change_pct_1h"
  | "price_change_pct_24h"
  | "price_change_pct_7d"
  | "price_change_pct_30d"
  | "market_cap"
  | "total_volume";

interface CryptoMarketTableProps {
  rows: CryptoMarketRow[];
  onSelect: (row: CryptoMarketRow) => void;
  loading?: boolean;
  emptyLabel?: string;
  /** Live venue tickers keyed by uppercase pair symbol (e.g. BTC-USD). */
  liveTickers?: Record<string, RealtimeTicker>;
}

const COLUMNS: Array<{ key: SortKey | null; label: string; numeric?: boolean }> = [
  { key: "market_cap_rank", label: "Rank" },
  { key: null, label: "Asset" },
  { key: "current_price", label: "Price", numeric: true },
  { key: "price_change_pct_1h", label: "1h", numeric: true },
  { key: "price_change_pct_24h", label: "24h", numeric: true },
  { key: "price_change_pct_7d", label: "7d", numeric: true },
  { key: "price_change_pct_30d", label: "30d", numeric: true },
  { key: "market_cap", label: "Market cap", numeric: true },
  { key: "total_volume", label: "Volume", numeric: true },
  { key: null, label: "Trend" },
];

function changeTone(value: number | null): string {
  if (value == null) return "";
  return value >= 0 ? "value-up" : "value-down";
}

export default function CryptoMarketTable({
  rows,
  onSelect,
  loading = false,
  emptyLabel = "No assets returned by the source.",
  liveTickers = {},
}: CryptoMarketTableProps) {
  const now = useNow(10_000);
  const [sort, setSort] = useState<{ key: SortKey; direction: "asc" | "desc" }>({
    key: "market_cap_rank",
    direction: "asc",
  });

  const sorted = useMemo(() => {
    const copy = [...rows];
    copy.sort((left, right) => {
      const a = left[sort.key];
      const b = right[sort.key];
      if (a == null && b == null) return 0;
      if (a == null) return 1;
      if (b == null) return -1;
      const result = Number(a) - Number(b);
      return sort.direction === "asc" ? result : -result;
    });
    return copy;
  }, [rows, sort]);

  const toggleSort = (key: SortKey | null) => {
    if (!key) return;
    setSort((previous) =>
      previous.key === key
        ? { key, direction: previous.direction === "asc" ? "desc" : "asc" }
        : { key, direction: key === "market_cap_rank" ? "asc" : "desc" },
    );
  };

  return (
    <div className="market-table-wrap">
      <table className="market-table" aria-busy={loading}>
        <thead>
          <tr>
            {COLUMNS.map((column, index) => (
              <th
                key={`${column.label}-${index}`}
                scope="col"
                className={column.numeric ? "is-numeric" : undefined}
                aria-sort={
                  column.key && sort.key === column.key
                    ? sort.direction === "asc"
                      ? "ascending"
                      : "descending"
                    : undefined
                }
              >
                {column.key ? (
                  <button
                    className="market-sort"
                    onClick={() => toggleSort(column.key)}
                    title={`Sort by ${column.label}`}
                  >
                    {column.label}
                    {sort.key === column.key ? (
                      <span aria-hidden="true">{sort.direction === "asc" ? "▲" : "▼"}</span>
                    ) : null}
                  </button>
                ) : (
                  column.label
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {loading
            ? Array.from({ length: 8 }).map((_, index) => (
                <tr className="market-row is-skeleton" key={`skeleton-${index}`}>
                  {COLUMNS.map((column, columnIndex) => (
                    <td
                      key={`skeleton-${index}-${columnIndex}`}
                      className={column.numeric ? "is-numeric" : undefined}
                    >
                      <span
                        className="kx-skeleton"
                        style={{
                          width:
                            columnIndex === 1
                              ? "70%"
                              : column.numeric
                                ? "55%"
                                : columnIndex === 0
                                  ? "30%"
                                  : "45%",
                          marginLeft: column.numeric ? "auto" : undefined,
                        }}
                      />
                    </td>
                  ))}
                </tr>
              ))
            : sorted.map((row) => {
                const ticker = row.symbol
                  ? liveTickers[`${row.symbol.toUpperCase()}-USD`]
                  : undefined;
                const live = ticker?.price;
                const tickAge = ticker && now > 0 ? now - ticker.at : 0;
                const tickFresh = isTickerFresh(ticker, now);
                const sourceLabel = tickerSourceLabel(ticker?.source).toLowerCase();
                // Keep the aggregate 24h baseline and apply the live price to
                // it, so the column stays consistent with CoinGecko's change
                // definition instead of switching to a single-venue change.
                const previous24 =
                  row.current_price != null &&
                  row.price_change_pct_24h != null &&
                  row.price_change_pct_24h > -100
                    ? row.current_price / (1 + row.price_change_pct_24h / 100)
                    : null;
                const change24 =
                  ticker && previous24 != null && previous24 > 0
                    ? (ticker.price / previous24 - 1) * 100
                    : (ticker?.changePct ?? row.price_change_pct_24h);
                const sparkline =
                  live != null && row.sparkline_7d?.length
                    ? [...row.sparkline_7d.slice(0, -1), live]
                    : row.sparkline_7d;
                return (
                <tr
                  className={`market-row ${ticker ? "is-live" : ""}`}
                  key={`${row.id}-${row.symbol}`}
                  onClick={() => onSelect(row)}
                >
                  <td className="market-rank">{row.market_cap_rank ?? "—"}</td>
                  <td>
                    <button className="market-asset" onClick={() => onSelect(row)}>
                      <span className="asset-avatar" aria-hidden="true">
                        {(row.symbol ?? "?").slice(0, 3)}
                      </span>
                      <span className="market-asset-ident">
                        <b>{row.name ?? row.symbol ?? "Unknown"}</b>
                        <small>
                          {ticker ? (
                            <span
                              className={`market-live-dot ${tickFresh ? "" : "is-stale"}`}
                              title={
                                tickFresh
                                  ? `Live ${sourceLabel} spot stream`
                                  : `Last ${sourceLabel} tick ${Math.max(0, Math.round(tickAge / 1000))}s ago`
                              }
                              aria-label={tickFresh ? "Live" : "Stale tick"}
                            />
                          ) : null}
                          {row.symbol ?? "—"}
                        </small>
                      </span>
                    </button>
                  </td>
                  <td className="is-numeric market-price">
                    {live != null ? (
                      <span className="market-live-tick" key={live}>
                        {formatPrice(live, "price")}
                      </span>
                    ) : (
                      formatPrice(row.current_price, "price")
                    )}
                  </td>
                  <td className={`is-numeric ${changeTone(row.price_change_pct_1h)}`}>
                    {formatPct(row.price_change_pct_1h)}
                  </td>
                  <td className={`is-numeric ${changeTone(change24)}`}>
                    {formatPct(change24)}
                  </td>
                  <td className={`is-numeric ${changeTone(row.price_change_pct_7d)}`}>
                    {formatPct(row.price_change_pct_7d)}
                  </td>
                  <td className={`is-numeric ${changeTone(row.price_change_pct_30d)}`}>
                    {formatPct(row.price_change_pct_30d)}
                  </td>
                  <td className="is-numeric">
                    {row.market_cap != null ? `$${formatCompact(row.market_cap)}` : "—"}
                  </td>
                  <td className="is-numeric">
                    {row.total_volume != null ? `$${formatCompact(row.total_volume)}` : "—"}
                  </td>
                  <td className="market-spark">
                    <Sparkline values={sparkline} width={104} height={28} />
                  </td>
                </tr>
                );
              })}
          {!loading && sorted.length === 0 ? (
            <tr>
              <td className="market-empty" colSpan={COLUMNS.length}>
                {emptyLabel}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}
