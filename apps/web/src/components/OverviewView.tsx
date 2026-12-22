"use client";

import { formatCompact, formatPct, formatUtc } from "@/lib/format";
import { useBinanceTickers, useCryptoCategories, useCryptoOverview } from "@/lib/hooks";
import type { CryptoMarketRow } from "@/lib/types";
import CryptoMarketTable from "./CryptoMarketTable";

interface OverviewViewProps {
  onOpenAsset: (row: CryptoMarketRow) => void;
  onOpenMarkets: () => void;
}

function tone(value: number | null | undefined): string {
  if (value == null) return "";
  return value >= 0 ? "value-up" : "value-down";
}

function money(value: number | null | undefined): string {
  return value == null ? "—" : `$${formatCompact(value)}`;
}

export default function OverviewView({ onOpenAsset, onOpenMarkets }: OverviewViewProps) {
  const overview = useCryptoOverview();
  const categories = useCryptoCategories();
  const data = overview.data?.data;
  const global = data?.global;
  const markets = data?.markets ?? [];
  const trending = data?.trending ?? [];
  const liveSymbols = markets
    .slice(0, 15)
    .map((row) => (row.symbol ? `${row.symbol.toUpperCase()}-USD` : ""))
    .filter(Boolean);
  const tickers = useBinanceTickers(liveSymbols);
  const gainers = [...markets]
    .filter((row) => row.price_change_pct_24h != null)
    .sort((left, right) => (right.price_change_pct_24h ?? 0) - (left.price_change_pct_24h ?? 0))
    .slice(0, 4);
  const losers = [...markets]
    .filter((row) => row.price_change_pct_24h != null)
    .sort((left, right) => (left.price_change_pct_24h ?? 0) - (right.price_change_pct_24h ?? 0))
    .slice(0, 4);
  const topCategories = (categories.data?.data.categories ?? []).slice(0, 6);

  return (
    <section className="overview-view" aria-label="Crypto market overview">
      <header className="view-head">
        <div>
          <h2>Overview</h2>
          <p>Global aggregates, leading narratives and the assets driving the market.</p>
        </div>
        <div className="view-provenance">
          <div className="provenance-line">
            <span className="source-pill">CoinGecko</span>
            <span>Aggregated · auto 60s</span>
          </div>
          <span className="provenance-time" aria-live="polite">
            {overview.refreshing
              ? "Refreshing…"
              : overview.data
                ? `Updated ${formatUtc(overview.data.meta.retrieved_at)}`
                : overview.error
                  ? "Unavailable"
                  : "Loading…"}
          </span>
        </div>
      </header>

      {overview.error ? (
        <div className="overview-error" role="alert">
          <b>Market overview unavailable</b>
          <span>{overview.error}</span>
        </div>
      ) : null}

      <div className="overview-stats">
        {[
          {
            label: "Market cap",
            value: money(global?.market_cap_usd),
            note: formatPct(global?.market_cap_change_24h_pct),
            tone: tone(global?.market_cap_change_24h_pct),
          },
          {
            label: "24h volume",
            value: money(global?.volume_24h_usd),
            note: "aggregate",
            tone: "",
          },
          {
            label: "BTC dominance",
            value: global?.btc_dominance != null ? `${global.btc_dominance.toFixed(2)}%` : "—",
            note: "share of cap",
            tone: "",
          },
          {
            label: "ETH dominance",
            value: global?.eth_dominance != null ? `${global.eth_dominance.toFixed(2)}%` : "—",
            note: "share of cap",
            tone: "",
          },
          {
            label: "Assets",
            value: global?.active_cryptocurrencies?.toLocaleString("en-US") ?? "—",
            note: "tracked",
            tone: "",
          },
          {
            label: "Markets",
            value: global?.markets?.toLocaleString("en-US") ?? "—",
            note: "reported",
            tone: "",
          },
        ].map((item) => (
          <article className="overview-stat" key={item.label}>
            <span>{item.label}</span>
            <b>{item.value}</b>
            <small className={item.tone}>{item.note}</small>
          </article>
        ))}
      </div>

      {!global && !overview.loading ? (
        <p className="overview-muted" role="status">
          Aggregates unavailable ·{" "}
          {overview.error ?? "CoinGecko returned no global market data."}
        </p>
      ) : null}

      <div className="overview-grid">
        <section className="overview-panel">
          <div className="overview-panel-head">
            <h3>Trending</h3>
            <span className="panel-meta">Top search interest</span>
          </div>
          <div className="trending-strip">
            {trending.length === 0 ? (
              <span className="overview-muted">
                {overview.loading && !data
                  ? "Loading trending assets…"
                  : overview.error
                    ? `Trending unavailable · ${overview.error}`
                    : "No trending assets returned."}
              </span>
            ) : (
              trending.slice(0, 6).map((item) => (
                <button
                  className="trending-chip"
                  key={item.id ?? item.symbol}
                  onClick={() => {
                    const row = markets.find((market) => market.id === item.id);
                    if (row) onOpenAsset(row);
                  }}
                  disabled={!markets.some((market) => market.id === item.id)}
                >
                  <span className="asset-avatar">{(item.symbol ?? "?").slice(0, 3)}</span>
                  <span>
                    <b>{item.symbol ?? item.name}</b>
                    <small>{item.name}</small>
                  </span>
                  <em>{item.market_cap_rank ? `#${item.market_cap_rank}` : "—"}</em>
                </button>
              ))
            )}
          </div>
        </section>

        <section className="overview-panel">
          <div className="overview-panel-head">
            <h3>Categories</h3>
            <span className="panel-meta">By market cap</span>
          </div>
          <div className="category-chips">
            {topCategories.length === 0 ? (
              <span className="overview-muted">
                {categories.loading
                  ? "Loading categories…"
                  : categories.error
                    ? `Categories unavailable · ${categories.error}`
                    : "No categories returned by CoinGecko."}
              </span>
            ) : (
              topCategories.map((category) => (
                <span className="category-chip" key={category.id}>
                  <b>{category.name}</b>
                  <small>{money(category.market_cap)}</small>
                  <em className={tone(category.market_cap_change_24h)}>
                    {formatPct(category.market_cap_change_24h)}
                  </em>
                </span>
              ))
            )}
          </div>
        </section>

        <section className="overview-panel">
          <div className="overview-panel-head">
            <h3>Movers · 24h</h3>
            <span className="panel-meta">Strongest and weakest</span>
          </div>
          <div className="movers">
            {[
              { label: "Gainers", rows: gainers },
              { label: "Losers", rows: losers },
            ].map((group) => (
              <div className="mover-group" key={group.label}>
                <span>{group.label}</span>
                {group.rows.length === 0 ? (
                  <small className="overview-muted">
                    {overview.loading && !data
                      ? "Loading movers…"
                      : overview.error
                        ? "Movers unavailable."
                        : "No rows."}
                  </small>
                ) : (
                  group.rows.map((row) => (
                    <button key={`${group.label}-${row.id}`} onClick={() => onOpenAsset(row)}>
                      <b>{row.symbol}</b>
                      <span className={tone(row.price_change_pct_24h)}>
                        {formatPct(row.price_change_pct_24h)}
                      </span>
                    </button>
                  ))
                )}
              </div>
            ))}
          </div>
        </section>
      </div>

      <section className="overview-table-section">
        <div className="overview-panel-head">
          <div className="panel-heading">
            <h3>Top assets</h3>
            <span className="panel-meta">By market capitalisation</span>
          </div>
          <button className="workspace-action" onClick={onOpenMarkets}>
            View all markets
          </button>
        </div>
        <CryptoMarketTable
          rows={markets.slice(0, 15)}
          liveTickers={tickers.bySymbol}
          onSelect={onOpenAsset}
          loading={overview.loading}
          emptyLabel={
            overview.loading
              ? "Loading market rows…"
              : overview.error
                ? `Market rows unavailable · ${overview.error}`
                : "No market rows returned by CoinGecko."
          }
        />
      </section>

      {overview.data ? (
        <footer className="overview-attribution">
          Data via CoinGecko · aggregated, may be delayed · commercial redistribution requires a
          CoinGecko plan.
        </footer>
      ) : null}
    </section>
  );
}
