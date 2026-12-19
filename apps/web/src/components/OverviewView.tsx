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
  const topCategories = (categories.data?.data.categories ?? []).slice(0, 8);

  return (
    <section className="overview-view" aria-label="Crypto market overview">
      <header className="overview-head">
        <div>
          <span className="state-kicker">MARKET INTELLIGENCE</span>
          <h2>Overview</h2>
          <p>Global aggregates, narratives and the assets leading the market.</p>
        </div>
        <div className="overview-source">
          <span>AGGREGATED · AUTO 60s</span>
          <b>CoinGecko</b>
          <small>
            {overview.refreshing
              ? "refreshing…"
              : overview.data
                ? formatUtc(overview.data.meta.retrieved_at)
                : overview.error
                  ? "unavailable"
                  : "loading…"}
          </small>
        </div>
      </header>

      {overview.error ? (
        <div className="overview-error" role="alert">
          <b>MARKET OVERVIEW UNAVAILABLE</b>
          <span>{overview.error}</span>
        </div>
      ) : null}

      <div className="overview-stats">
        {[
          {
            label: "MARKET CAP",
            value: money(global?.market_cap_usd),
            note: formatPct(global?.market_cap_change_24h_pct),
            tone: tone(global?.market_cap_change_24h_pct),
          },
          {
            label: "24H VOLUME",
            value: money(global?.volume_24h_usd),
            note: "aggregate",
            tone: "",
          },
          {
            label: "BTC DOMINANCE",
            value: global?.btc_dominance != null ? `${global.btc_dominance.toFixed(2)}%` : "—",
            note: "share of cap",
            tone: "",
          },
          {
            label: "ETH DOMINANCE",
            value: global?.eth_dominance != null ? `${global.eth_dominance.toFixed(2)}%` : "—",
            note: "share of cap",
            tone: "",
          },
          {
            label: "ASSETS",
            value: global?.active_cryptocurrencies?.toLocaleString("en-US") ?? "—",
            note: "tracked",
            tone: "",
          },
          {
            label: "MARKETS",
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

      <div className="overview-grid">
        <section className="overview-panel">
          <div className="overview-panel-head">
            <div>
              <span className="provider-section-label">TRENDING</span>
              <h3>What the market is watching</h3>
            </div>
          </div>
          <div className="trending-strip">
            {trending.length === 0 ? (
              <span className="overview-muted">No trending assets returned.</span>
            ) : (
              trending.slice(0, 8).map((item) => (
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
            <div>
              <span className="provider-section-label">CATEGORIES</span>
              <h3>Narratives by market cap</h3>
            </div>
          </div>
          <div className="category-chips">
            {topCategories.length === 0 ? (
              <span className="overview-muted">Categories unavailable.</span>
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
            <div>
              <span className="provider-section-label">MOVERS · 24H</span>
              <h3>Strongest and weakest</h3>
            </div>
          </div>
          <div className="movers">
            {[
              { label: "GAINERS", rows: gainers },
              { label: "LOSERS", rows: losers },
            ].map((group) => (
              <div className="mover-group" key={group.label}>
                <span>{group.label}</span>
                {group.rows.length === 0 ? (
                  <small className="overview-muted">No rows.</small>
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
          <div>
            <span className="provider-section-label">TOP ASSETS</span>
            <h3>By market capitalisation</h3>
          </div>
          <button className="workspace-action" onClick={onOpenMarkets}>
            VIEW ALL MARKETS
          </button>
        </div>
        <CryptoMarketTable
          rows={markets.slice(0, 15)}
          liveTickers={tickers.bySymbol}
          onSelect={onOpenAsset}
          loading={overview.loading}
          emptyLabel="No market rows returned by CoinGecko."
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
