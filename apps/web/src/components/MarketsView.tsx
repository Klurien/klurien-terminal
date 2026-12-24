"use client";

import { useMemo, useState } from "react";

import { formatCompact, formatPct, formatUtc } from "@/lib/format";
import {
  isTickerFresh,
  useBinanceTickers,
  useCryptoCategories,
  useCryptoMarkets,
  useNow,
} from "@/lib/hooks";
import type { CryptoMarketRow } from "@/lib/types";
import CryptoMarketTable from "./CryptoMarketTable";

interface MarketsViewProps {
  onOpenAsset: (row: CryptoMarketRow) => void;
}

const ORDERS = [
  { id: "market_cap_desc", label: "Market cap ↓" },
  { id: "market_cap_asc", label: "Market cap ↑" },
  { id: "volume_desc", label: "Volume ↓" },
  { id: "volume_asc", label: "Volume ↑" },
  { id: "id_asc", label: "Name A–Z" },
  { id: "id_desc", label: "Name Z–A" },
];

export default function MarketsView({ onOpenAsset }: MarketsViewProps) {
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(100);
  const [order, setOrder] = useState("market_cap_desc");
  const [category, setCategory] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const markets = useCryptoMarkets(page, perPage, order, category);
  const categories = useCryptoCategories();

  const rows = useMemo(() => {
    const source = markets.data?.data.markets ?? [];
    const needle = query.trim().toUpperCase();
    if (!needle) return source;
    return source.filter(
      (row) =>
        (row.symbol ?? "").includes(needle) || (row.name ?? "").toUpperCase().includes(needle),
    );
  }, [markets.data, query]);

  // Live tickers from Binance's public WebSocket for every loaded row that
  // has a streamable spot pair. Prices, 24h change and the sparkline tick
  // every second; the 30s aggregate refresh still supplies rankings, market
  // caps, volume and the longer-horizon columns.
  const liveSymbols = useMemo(
    () =>
      rows
        .map((row) => (row.symbol ? `${row.symbol.toUpperCase()}-USD` : ""))
        .filter(Boolean),
    [rows],
  );
  const tickers = useBinanceTickers(liveSymbols);
  const now = useNow(10_000);
  const receivedCount = useMemo(
    () => liveSymbols.filter((symbol) => tickers.bySymbol[symbol]).length,
    [liveSymbols, tickers.bySymbol],
  );
  const liveCount = useMemo(
    () =>
      liveSymbols.filter((symbol) => isTickerFresh(tickers.bySymbol[symbol], now)).length,
    [liveSymbols, tickers.bySymbol, now],
  );
  const staleCount = Math.max(0, receivedCount - liveCount);
  const summary = useMemo(() => {
    let advancing = 0;
    let declining = 0;
    let marketCap = 0;
    let volume = 0;
    let topGainer: CryptoMarketRow | null = null;
    let topLoser: CryptoMarketRow | null = null;
    let mostActive: CryptoMarketRow | null = null;
    for (const row of rows) {
      const change = row.price_change_pct_24h;
      if (change != null && change > 0) advancing += 1;
      else if (change != null && change < 0) declining += 1;
      if (change != null && (topGainer == null || change > (topGainer.price_change_pct_24h ?? -Infinity))) {
        topGainer = row;
      }
      if (change != null && (topLoser == null || change < (topLoser.price_change_pct_24h ?? Infinity))) {
        topLoser = row;
      }
      if (
        row.total_volume != null &&
        (mostActive == null || row.total_volume > (mostActive.total_volume ?? 0))
      ) {
        mostActive = row;
      }
      marketCap += row.market_cap ?? 0;
      volume += row.total_volume ?? 0;
    }
    const directional = advancing + declining;
    return {
      advancing,
      declining,
      marketCap,
      volume,
      topGainer,
      topLoser,
      mostActive,
      upShare: directional > 0 ? (advancing / directional) * 100 : 0,
    };
  }, [rows]);
  const fallbackVia = tickers.detail?.startsWith("Streaming via ")
    ? tickers.detail.slice("Streaming via ".length).replace(/\.$/, "")
    : null;
  const streamDown = tickers.status !== "connected" && receivedCount > 0;
  const liveLabel =
    tickers.status === "connected"
      ? `LIVE${fallbackVia ? ` via ${fallbackVia}` : ""} · ${liveCount}/${liveSymbols.length}` +
        (staleCount > 0 ? ` · ${staleCount} stale` : "")
      : streamDown
        ? `STALE · stream ${tickers.status}`
        : tickers.status === "idle"
          ? "Live stream idle"
          : `Live stream ${tickers.status}`;
  const liveTone =
    tickers.status === "connected" ? "live" : streamDown ? "stale" : "degraded";

  const changeOrder = (next: string) => {
    setOrder(next);
    setPage(1);
  };
  const changeCategory = (next: string) => {
    setCategory(next || null);
    setPage(1);
  };
  const changePerPage = (next: number) => {
    setPerPage(next);
    setPage(1);
  };

  const exportCsv = () => {
    const header = [
      "rank",
      "symbol",
      "name",
      "price_usd",
      "change_1h_pct",
      "change_24h_pct",
      "change_7d_pct",
      "market_cap_usd",
      "volume_24h_usd",
    ];
    const lines = rows.map((row) =>
      [
        row.market_cap_rank ?? "",
        row.symbol ?? "",
        `"${(row.name ?? "").replaceAll('"', '""')}"`,
        row.current_price ?? "",
        row.price_change_pct_1h ?? "",
        row.price_change_pct_24h ?? "",
        row.price_change_pct_7d ?? "",
        row.market_cap ?? "",
        row.total_volume ?? "",
      ].join(","),
    );
    const blob = new Blob([[header.join(","), ...lines].join("\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `klurien-markets-page-${page}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="markets-view" aria-label="Crypto markets">
      <header className="view-head">
        <div>
          <h2>Markets</h2>
          <p>
            Ranked crypto universe. Live Binance, Coinbase or Kraken prices and 24h change where
            a spot pair exists; CoinGecko supplies rankings, volume and longer horizons.
          </p>
        </div>
        <div className="view-provenance">
          <div className="provenance-line">
            <span className="source-pill">CoinGecko</span>
            <span
              className={`kx-status is-${markets.error ? "unavailable" : "delayed"}`}
              title={
                markets.error
                  ? "The aggregate market feed is unavailable."
                  : "Aggregated market data, refreshed every 30 seconds. It may lag live venue prices."
              }
            >
              {markets.error ? "UNAVAILABLE" : "DELAYED"}
            </span>
          </div>
          <span className="provenance-time" aria-live="polite">
            {markets.refreshing
              ? "Refreshing…"
              : markets.data
                ? `Updated ${formatUtc(markets.data.meta.retrieved_at)}`
                : markets.error
                  ? "Unavailable"
                  : "Loading…"}
          </span>
        </div>
      </header>

      <div className="markets-controls">
        <label>
          <span>Filter loaded rows</span>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="BTC, ethereum…"
            spellCheck={false}
          />
        </label>
        <label>
          <span>Ranking order</span>
          <select value={order} onChange={(event) => changeOrder(event.target.value)}>
            {ORDERS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Category</span>
          <select value={category ?? ""} onChange={(event) => changeCategory(event.target.value)}>
            <option value="">All categories</option>
            {(categories.data?.data.categories ?? []).slice(0, 40).map((item) => (
              <option key={item.id} value={item.id ?? ""}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Rows</span>
          <select value={perPage} onChange={(event) => changePerPage(Number(event.target.value))}>
            {[25, 50, 100, 250].map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
        <div className="markets-controls-actions">
          {query || category ? (
            <button
              className="markets-filter-clear"
              onClick={() => {
                setQuery("");
                setCategory(null);
                setPage(1);
              }}
              title="Clear the row filter and category"
            >
              Clear filters{query && category ? " · 2" : " · 1"}
            </button>
          ) : null}
          <button
            className="workspace-action"
            onClick={() => markets.reload()}
            disabled={markets.loading || markets.refreshing}
          >
            {markets.refreshing ? "Refreshing…" : "Refresh"}
          </button>
          <button className="workspace-action" onClick={exportCsv} disabled={rows.length === 0}>
            Export CSV
          </button>
        </div>
      </div>

      <div className="markets-summary" aria-label="Loaded market summary">
        <span>
          <b>{rows.length}</b> loaded rows
        </span>
        <span className="value-up">{summary.advancing} advancing</span>
        <span className="value-down">{summary.declining} declining</span>
        <span className="markets-breadth" title="Advancing share of loaded rows with a 24h change">
          <span className="markets-breadth-bar" aria-hidden="true">
            <i style={{ width: `${summary.upShare}%` }} />
          </span>
          {summary.upShare.toFixed(0)}% up
        </span>
        <span>
          Loaded cap <b>${formatCompact(summary.marketCap)}</b> · Vol{" "}
          <b>${formatCompact(summary.volume)}</b>
        </span>
        {summary.topGainer ? (
          <span
            className="value-up"
            title={`Top gainer · ${summary.topGainer.name ?? summary.topGainer.symbol} 24h`}
          >
            ▲ <b>{summary.topGainer.symbol}</b>{" "}
            {formatPct(summary.topGainer.price_change_pct_24h)}
          </span>
        ) : null}
        {summary.topLoser ? (
          <span
            className="value-down"
            title={`Top loser · ${summary.topLoser.name ?? summary.topLoser.symbol} 24h`}
          >
            ▼ <b>{summary.topLoser.symbol}</b>{" "}
            {formatPct(summary.topLoser.price_change_pct_24h)}
          </span>
        ) : null}
        {summary.mostActive ? (
          <span title={`Most active · ${summary.mostActive.symbol} 24h quote volume`}>
            VOL <b>{summary.mostActive.symbol}</b>
          </span>
        ) : null}
        <span className="summary-spacer" />
        <span
          className={`kx-status is-${liveTone}`}
          title={
            tickers.detail ??
            "Public venue WebSocket tickers for loaded rows; other columns refresh from the aggregate source."
          }
        >
          {liveLabel}
        </span>
      </div>

      {markets.error ? (
        <div className="overview-error" role="alert">
          <b>Markets unavailable</b>
          <span>{markets.error}</span>
        </div>
      ) : null}

      <CryptoMarketTable
        rows={rows}
        liveTickers={tickers.bySymbol}
        onSelect={onOpenAsset}
        loading={markets.loading}
        emptyLabel={
          query
            ? `No loaded asset matches ${query}.`
            : category
              ? "No assets returned for this category."
              : "No market rows returned."
        }
      />

      <div className="markets-foot">
        <span>
          Page {page} · {rows.length} loaded rows
          {category ? ` · category ${category}` : ""} · column headers sort the loaded rows
        </span>
        <div className="markets-pagination">
          <button
            className="workspace-action"
            onClick={() => setPage((value) => Math.max(1, value - 1))}
            disabled={page === 1 || markets.loading}
          >
            Previous
          </button>
          <button
            className="workspace-action"
            onClick={() => setPage((value) => value + 1)}
            disabled={markets.loading || (markets.data?.data.markets.length ?? 0) < perPage}
          >
            Next
          </button>
        </div>
      </div>

      <footer className="overview-attribution">
        Data via CoinGecko · aggregated and may be delayed · commercial redistribution requires a
        CoinGecko plan. The row filter applies to this loaded page, not the entire remote universe.
      </footer>
    </section>
  );
}
