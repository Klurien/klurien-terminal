"use client";

import { useMemo, useState } from "react";

import { formatUtc } from "@/lib/format";
import { useBinanceTickers, useCryptoCategories, useCryptoMarkets } from "@/lib/hooks";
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
  const liveCount = useMemo(
    () => liveSymbols.filter((symbol) => tickers.bySymbol[symbol]).length,
    [liveSymbols, tickers.bySymbol],
  );
  const liveLabel =
    tickers.status === "connected"
      ? `BINANCE WS · LIVE · ${liveCount}/${liveSymbols.length}`
      : tickers.status === "idle"
        ? "BINANCE WS · IDLE"
        : `BINANCE WS · ${tickers.status.toUpperCase()}`;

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
      <header className="overview-head">
        <div>
          <span className="state-kicker">ASSET DISCOVERY</span>
          <h2>Markets</h2>
          <p>
            The full ranked universe from the aggregate source, refreshed every 30 seconds.
            Rows with a Binance spot pair stream price and 24h change live; the rest, plus
            volume and longer horizons, use the aggregate snapshot.
          </p>
        </div>
        <div className="overview-source">
          <span>AGGREGATED · AUTO 30s</span>
          <b>CoinGecko</b>
          <small>
            {markets.refreshing
              ? "refreshing…"
              : markets.data
                ? formatUtc(markets.data.meta.retrieved_at)
                : markets.error
                  ? "unavailable"
                  : "loading…"}
          </small>
          <small>{liveLabel}</small>
        </div>
      </header>

      <div className="markets-controls">
        <label>
          <span>SEARCH LOADED PAGE</span>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="BTC, ethereum…"
            spellCheck={false}
          />
        </label>
        <label>
          <span>ORDER</span>
          <select value={order} onChange={(event) => changeOrder(event.target.value)}>
            {ORDERS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>CATEGORY</span>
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
          <span>ROWS</span>
          <select value={perPage} onChange={(event) => changePerPage(Number(event.target.value))}>
            {[25, 50, 100, 250].map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
        <button
          className="workspace-action"
          onClick={() => markets.reload()}
          disabled={markets.loading || markets.refreshing}
        >
          {markets.refreshing ? "REFRESHING…" : "REFRESH"}
        </button>
        <button className="workspace-action" onClick={exportCsv} disabled={rows.length === 0}>
          EXPORT CSV
        </button>
      </div>

      {markets.error ? (
        <div className="overview-error" role="alert">
          <b>MARKETS UNAVAILABLE</b>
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
          {category ? ` · category ${category}` : ""}
        </span>
        <div className="markets-pagination">
          <button
            className="workspace-action"
            onClick={() => setPage((value) => Math.max(1, value - 1))}
            disabled={page === 1 || markets.loading}
          >
            PREV
          </button>
          <button
            className="workspace-action"
            onClick={() => setPage((value) => value + 1)}
            disabled={markets.loading || (markets.data?.data.markets.length ?? 0) < perPage}
          >
            NEXT
          </button>
        </div>
      </div>

      <footer className="overview-attribution">
        Data via CoinGecko · aggregated, may be delayed · commercial redistribution requires a
        CoinGecko plan. Search filters the loaded page, not the entire remote universe.
      </footer>
    </section>
  );
}
