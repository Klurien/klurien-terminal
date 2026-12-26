"use client";

import { formatCompact, formatPct, formatPrice, formatUtc } from "@/lib/format";
import {
  isTickerFresh,
  tickerSourceLabel,
  useBinanceTickers,
  useCryptoAsset,
  useNow,
} from "@/lib/hooks";
import Dialog from "./Dialog";
import Sparkline from "./Sparkline";

interface AssetDrawerProps {
  assetId: string | null;
  onClose: () => void;
  onOpenChart: (symbol: string) => void;
}

function tone(value: number | null | undefined): string {
  if (value == null) return "";
  return value >= 0 ? "value-up" : "value-down";
}

function money(value: number | null | undefined): string {
  return value == null ? "—" : `$${formatCompact(value)}`;
}

export default function AssetDrawer({ assetId, onClose, onOpenChart }: AssetDrawerProps) {
  const asset = useCryptoAsset(assetId);
  const data = asset.data?.data;
  const market = data?.market;
  const chartSymbol = data?.symbol ? `${data.symbol}-USD` : null;
  const tickers = useBinanceTickers(chartSymbol ? [chartSymbol] : []);
  const live = chartSymbol ? tickers.bySymbol[chartSymbol.toUpperCase()] : undefined;
  const now = useNow(10_000);
  const liveFresh = isTickerFresh(live, now);
  const liveAge = live && now > 0 ? Math.max(0, Math.round((now - live.at) / 1000)) : 0;
  const price = live?.price ?? market?.current_price;
  const previous24 =
    market?.current_price != null &&
    market.price_change_pct_24h != null &&
    market.price_change_pct_24h > -100
      ? market.current_price / (1 + market.price_change_pct_24h / 100)
      : null;
  const change24 =
    live && previous24 != null && previous24 > 0
      ? (live.price / previous24 - 1) * 100
      : (live?.changePct ?? market?.price_change_pct_24h);
  const sparkline =
    live?.price != null && data?.sparkline_7d?.length
      ? [...data.sparkline_7d.slice(0, -1), live.price]
      : (data?.sparkline_7d ?? []);

  return (
    <Dialog
      open={Boolean(assetId)}
      label="Asset detail"
      className="asset-drawer"
      onClose={onClose}
    >
      <div className="command-head">
        <span className="command-kicker">Asset research</span>
        <button type="button" className="command-close" onClick={onClose} aria-label="Close asset detail">
          Close ✕
        </button>
      </div>

      {asset.loading ? (
        <div className="asset-drawer-loading">
          <span className="state-kicker">Loading asset</span>
          <p>Fetching identity, market data and description from the aggregate source.</p>
        </div>
      ) : asset.error ? (
        <div className="overview-error" role="alert">
          <b>Asset unavailable</b>
          <span>{asset.error}</span>
          <button className="workspace-action" onClick={asset.reload}>
            Retry
          </button>
        </div>
      ) : data ? (
        <div className="asset-detail">
          <header className="asset-detail-head">
            <span className="asset-avatar is-large">{(data.symbol ?? "?").slice(0, 3)}</span>
            <div>
              <span className="state-kicker">
                {data.market_cap_rank ? `Rank #${data.market_cap_rank}` : "Unranked"}
              </span>
              <h2>{data.name}</h2>
              <p>{data.symbol} · {data.categories.slice(0, 3).join(" · ")}</p>
            </div>
            <div className="asset-detail-actions">
              {chartSymbol ? (
                <button className="workspace-action" onClick={() => onOpenChart(chartSymbol)}>
                  Open chart
                </button>
              ) : null}
              <a
                className="workspace-action"
                href={`https://www.coingecko.com/en/coins/${data.id}`}
                target="_blank"
                rel="noreferrer noopener"
              >
                Source
              </a>
            </div>
          </header>

          <div className="asset-detail-price">
            <b>
              {formatPrice(price, "price")}
              {live ? (
                <span
                  className={`market-live-dot is-after ${liveFresh ? "" : "is-stale"}`}
                  title={
                    liveFresh
                      ? `Live ${tickerSourceLabel(live.source).toLowerCase()} spot stream`
                      : `Last ${tickerSourceLabel(live.source).toLowerCase()} tick ${liveAge}s ago`
                  }
                  aria-label={liveFresh ? "Live" : "Stale tick"}
                />
              ) : null}
            </b>
            <span className={tone(change24)}>{formatPct(change24)} 24h</span>
          </div>

          <div className="asset-detail-stats">
            {[
              ["1h", formatPct(market?.price_change_pct_1h)],
              ["7d", formatPct(market?.price_change_pct_7d)],
              ["30d", formatPct(market?.price_change_pct_30d)],
              ["1y", formatPct(market?.price_change_pct_1y)],
              ["Market cap", money(market?.market_cap)],
              ["Volume 24h", money(market?.total_volume)],
              ["ATH", formatPrice(market?.ath, "price")],
              ["ATL", formatPrice(market?.atl, "price")],
              ["Circulating supply", market?.circulating_supply != null ? formatCompact(market.circulating_supply) : "—"],
              ["Total supply", market?.total_supply != null ? formatCompact(market.total_supply) : "—"],
              ["Max supply", market?.max_supply != null ? formatCompact(market.max_supply) : "—"],
              ["Updated", formatUtc(market?.last_updated)],
            ].map(([label, value]) => (
              <div key={label}>
                <span>{label}</span>
                <b>{value}</b>
              </div>
            ))}
          </div>

          <div className="asset-detail-spark">
            <span className="provider-section-label">7-day price</span>
            <Sparkline values={sparkline} width={520} height={90} />
          </div>

          {data.description ? (
            <details className="asset-detail-about section-disclosure asset-about-details">
              <summary>About {data.name}</summary>
              <p>{data.description}</p>
            </details>
          ) : null}

          <div className="asset-detail-links">
            {[
              ["Website", data.links.homepage],
              ["Whitepaper", data.links.whitepaper],
              ["Explorer", data.links.blockchain_site],
              ["Reddit", data.links.subreddit],
              [
                "X",
                data.links.twitter ? `https://x.com/${data.links.twitter}` : null,
              ],
            ].map(([label, href]) =>
              href ? (
                <a key={label} href={href} target="_blank" rel="noreferrer noopener">
                  {label} ↗
                </a>
              ) : null,
            )}
          </div>

          <footer className="overview-attribution">
            Aggregate market data via CoinGecko. Contract identity and exchange prices are separate
            concerns; the Crypto Desk shows venue-level books.
          </footer>
        </div>
      ) : null}
    </Dialog>
  );
}
