"use client";

import { useMemo } from "react";

import { formatCompact, formatPct, formatPrice, formatUtc } from "@/lib/format";
import {
  isTickerFresh,
  tickerSourceLabel,
  useBinanceTickers,
  useCryptoCategories,
  useCryptoOverview,
  useNow,
} from "@/lib/hooks";
import type { CryptoMarketRow } from "@/lib/types";
import CryptoMarketTable from "./CryptoMarketTable";

interface OverviewViewProps {
  onOpenAsset: (row: CryptoMarketRow) => void;
  onOpenMarkets: () => void;
  watchlist?: string[];
  onSelectSymbol?: (symbol: string) => void;
}

function tone(value: number | null | undefined): string {
  if (value == null) return "";
  return value >= 0 ? "value-up" : "value-down";
}

function money(value: number | null | undefined): string {
  return value == null ? "—" : `$${formatCompact(value)}`;
}

type Freshness = "live" | "delayed" | "stale" | "degraded" | "unavailable" | "replay";

const FRESHNESS_LABEL: Record<Freshness, string> = {
  live: "LIVE",
  delayed: "DELAYED",
  stale: "STALE",
  degraded: "DEGRADED",
  unavailable: "UNAVAILABLE",
  replay: "REPLAY",
};

/**
 * CoinGecko aggregates are refreshed every 60s and may lag the live market, so
 * they are never labelled LIVE. Only fresh venue websocket tickers are.
 */
function aggregateFreshness(
  retrievedAt: string | null | undefined,
  now: number,
  error: string | null,
): Freshness {
  if (error) return "unavailable";
  if (!retrievedAt) return "unavailable";
  const at = new Date(retrievedAt).getTime();
  if (!Number.isFinite(at)) return "unavailable";
  const age = Math.max(0, now - at);
  if (age > 5 * 60_000) return "stale";
  return "delayed";
}

export default function OverviewView({
  onOpenAsset,
  onOpenMarkets,
  watchlist = [],
  onSelectSymbol,
}: OverviewViewProps) {
  const overview = useCryptoOverview();
  const categories = useCryptoCategories();
  const now = useNow(15_000);
  const data = overview.data?.data;
  const global = data?.global;
  const markets = useMemo(() => data?.markets ?? [], [data]);
  const trending = data?.trending ?? [];

  const btc = markets.find((row) => row.symbol?.toUpperCase() === "BTC");
  const eth = markets.find((row) => row.symbol?.toUpperCase() === "ETH");

  const liveSymbols = useMemo(
    () =>
      Array.from(
        new Set([
          ...markets.slice(0, 15).map((row) => (row.symbol ? `${row.symbol.toUpperCase()}-USD` : "")),
          ...watchlist,
        ]),
      ).filter(Boolean),
    [markets, watchlist],
  );
  const tickers = useBinanceTickers(liveSymbols);

  const quoteFor = (symbol: string | null | undefined) => {
    if (!symbol) return null;
    return tickers.bySymbol[`${symbol.toUpperCase()}-USD`] ?? null;
  };
  const btcTicker = quoteFor(btc?.symbol);
  const ethTicker = quoteFor(eth?.symbol);

  const gainers = useMemo(
    () =>
      [...markets]
        .filter((row) => row.price_change_pct_24h != null)
        .sort((left, right) => (right.price_change_pct_24h ?? 0) - (left.price_change_pct_24h ?? 0))
        .slice(0, 5),
    [markets],
  );
  const losers = useMemo(
    () =>
      [...markets]
        .filter((row) => row.price_change_pct_24h != null)
        .sort((left, right) => (left.price_change_pct_24h ?? 0) - (right.price_change_pct_24h ?? 0))
        .slice(0, 5),
    [markets],
  );
  const topCategories = (categories.data?.data.categories ?? []).slice(0, 6);

  const breadth = useMemo(() => {
    let advancing = 0;
    let declining = 0;
    let flat = 0;
    for (const row of markets) {
      const change = row.price_change_pct_24h;
      if (change == null) flat += 1;
      else if (change > 0) advancing += 1;
      else if (change < 0) declining += 1;
      else flat += 1;
    }
    const total = Math.max(1, advancing + declining + flat);
    return { advancing, declining, flat, total };
  }, [markets]);

  const freshness = aggregateFreshness(
    overview.data?.meta.retrieved_at,
    now,
    overview.error,
  );
  const watchRows = watchlist.map((symbol) => {
    const row = markets.find((item) => `${item.symbol?.toUpperCase()}-USD` === symbol);
    const ticker = tickers.bySymbol[symbol];
    const change = ticker?.changePct ?? row?.price_change_pct_24h ?? null;
    const price = ticker?.price ?? row?.current_price ?? null;
    return { symbol, row, price, change, live: Boolean(ticker) };
  });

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
            <span
              className={`kx-status is-${freshness}`}
              title={
                freshness === "unavailable"
                  ? "The aggregate market feed is unavailable."
                  : "Aggregated market data, refreshed every 60 seconds. It may lag live venue prices."
              }
            >
              {FRESHNESS_LABEL[freshness]}
            </span>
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

      <div className="overview-hero">
        <div className="overview-hero-cell">
          <span className="overview-hero-label">Total market cap</span>
          <b className="overview-hero-value">{money(global?.market_cap_usd)}</b>
          <span className={`overview-hero-change ${tone(global?.market_cap_change_24h_pct)}`}>
            {formatPct(global?.market_cap_change_24h_pct)} <span className="overview-hero-sub">24h</span>
          </span>
          <span className="overview-hero-sub">
            24h volume {money(global?.volume_24h_usd)} ·{" "}
            {global?.active_cryptocurrencies?.toLocaleString("en-US") ?? "—"} assets ·{" "}
            {global?.markets?.toLocaleString("en-US") ?? "—"} markets
          </span>
        </div>

        {[
          {
            label: "Bitcoin",
            code: "BTC",
            row: btc,
            ticker: btcTicker,
            dominance: global?.btc_dominance,
          },
          {
            label: "Ethereum",
            code: "ETH",
            row: eth,
            ticker: ethTicker,
            dominance: global?.eth_dominance,
          },
        ].map((asset) => {
          const price = asset.ticker?.price ?? asset.row?.current_price ?? null;
          const change = asset.ticker?.changePct ?? asset.row?.price_change_pct_24h ?? null;
          const fresh = isTickerFresh(asset.ticker, now);
          return (
            <div className="overview-hero-asset" key={asset.code}>
              <span className="overview-hero-asset-head">
                {asset.code}
                <em>
                  {asset.ticker
                    ? `${fresh ? "live" : "stale"} · ${tickerSourceLabel(
                        asset.ticker.source,
                      ).toLowerCase()}`
                    : "aggregate"}
                </em>
              </span>
              <b className="overview-hero-asset-price">{formatPrice(price, "price")}</b>
              <span className={`overview-hero-change ${tone(change)}`}>{formatPct(change)}</span>
              <span className="overview-hero-asset-meta">
                <span>Dominance {asset.dominance != null ? `${asset.dominance.toFixed(2)}%` : "—"}</span>
                <span>Rank #{asset.row?.market_cap_rank ?? "—"}</span>
              </span>
            </div>
          );
        })}

        <div className="overview-hero-cell">
          <span className="overview-hero-label">Market breadth · 24h</span>
          <div className="overview-breadth-bar" aria-hidden="true">
            <i
              className="is-up"
              style={{ width: `${(breadth.advancing / breadth.total) * 100}%` }}
            />
            <i
              className="is-down"
              style={{ width: `${(breadth.declining / breadth.total) * 100}%` }}
            />
          </div>
          <div className="overview-breadth-legend">
            <span className="value-up">{breadth.advancing} up</span>
            <span className="value-down">{breadth.declining} down</span>
          </div>
          <span className="overview-hero-sub">
            {breadth.flat > 0 ? `${breadth.flat} flat or unpriced · ` : ""}
            across {markets.length} loaded assets
          </span>
        </div>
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
      </div>

      {watchRows.length > 0 ? (
        <div className="overview-watch-strip" aria-label="Your watchlist">
          <span>Your watchlist</span>
          {watchRows.map((item) => (
            <button
              className="overview-watch-item"
              key={item.symbol}
              onClick={() => onSelectSymbol?.(item.symbol)}
              title={`Open ${item.symbol} on the trading workspace`}
            >
              <b>{item.symbol.replace("-USD", "")}</b>
              <span>{item.price != null ? formatPrice(item.price, "price") : "—"}</span>
              <span className={tone(item.change)}>{formatPct(item.change)}</span>
            </button>
          ))}
        </div>
      ) : null}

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
          rows={markets.slice(0, 10)}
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
