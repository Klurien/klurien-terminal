"use client";

import { useMemo, useState } from "react";

import { mergeCatalogs } from "@/lib/cryptoCatalog";

import { formatCompact, formatPrice, formatUtc } from "@/lib/format";
import {
  CRYPTO_SYMBOLS,
  CRYPTO_VENUES,
  VENUE_LABELS,
  useBinanceCatalog,
  useBinanceDepth,
  useCryptoCatalog,
  useCryptoVenues,
  useHyperliquidMarket,
  useNow,
  type VenueQuote,
  type VenueStatus,
} from "@/lib/hooks";
import type { CryptoCatalogAsset } from "@/lib/types";

const STATUS_TEXT: Record<VenueStatus, string> = {
  connected: "Connected",
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  unavailable: "Unavailable",
  idle: "Idle",
  not_listed: "Not listed",
  stale: "Stale",
};

function statusLabel(status: VenueStatus): string {
  return STATUS_TEXT[status] ?? status.replaceAll("_", " ").replace(/^\w/, (char) => char.toUpperCase());
}

function venueTone(status: VenueStatus): string {
  if (status === "connected") return "is-connected";
  if (status === "not_listed" || status === "idle") return "is-muted";
  return "is-warning";
}

function effectiveVenueStatus(status: VenueStatus, at: number | null, now: number): VenueStatus {
  return status === "connected" && at != null && now > 0 && now - at > 60_000
    ? "stale"
    : status;
}

function ageLabel(at: number | null): string {
  if (!at) return "No timestamp";
  return `${new Date(at).toISOString().slice(11, 19)}Z`;
}

function formatBookQty(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value >= 1000) return formatCompact(value);
  if (value >= 1) return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (value >= 0.01) return value.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return value.toLocaleString("en-US", { maximumFractionDigits: 6 });
}

const PRIORITY_SYMBOLS = [
  "BTC-USD",
  "ETH-USD",
  "SOL-USD",
  "XRP-USD",
  "ADA-USD",
  "DOGE-USD",
  "BNB-USD",
  "AVAX-USD",
  "LINK-USD",
  "DOT-USD",
  "LTC-USD",
  "BCH-USD",
];

const FALLBACK_ASSETS: CryptoCatalogAsset[] = CRYPTO_SYMBOLS.map((item) => ({
  symbol: item,
  base: item.replace("-USD", ""),
  venues: {},
}));

function CryptoOrderBook({
  symbol,
  binanceSymbol,
}: {
  symbol: string;
  binanceSymbol?: string;
}) {
  const book = useBinanceDepth(symbol, binanceSymbol);
  const maxDepth = Math.max(book.bids.at(-1)?.total ?? 0, book.asks.at(-1)?.total ?? 0, 1);
  const bidSize = book.bids.reduce((sum, level) => sum + level.size, 0);
  const askSize = book.asks.reduce((sum, level) => sum + level.size, 0);
  const imbalance = bidSize + askSize > 0 ? (bidSize / (bidSize + askSize)) * 100 : null;
  const bookBestBid = book.bids[0]?.price ?? null;
  const bookBestAsk = book.asks[0]?.price ?? null;
  const bookMid =
    bookBestBid != null && bookBestAsk != null ? (bookBestBid + bookBestAsk) / 2 : null;

  return (
    <div className="crypto-book">
      <div className="crypto-book-head">
        <div>
          <span className="provider-section-label">Binance USDT order book</span>
          <p>Top 20 levels · 100 ms public depth stream · not a USD book</p>
        </div>
        <div className="crypto-book-meta">
          <span className={book.status === "connected" ? "value-up" : "value-warn"}>
            {statusLabel(book.status)}
          </span>
          <span>{imbalance != null ? `${imbalance.toFixed(1)}% bid` : "No imbalance"}</span>
          <span>{ageLabel(book.at)}</span>
        </div>
      </div>

      {book.bids.length === 0 && book.asks.length === 0 ? (
        <p className="crypto-book-empty">
          {book.status === "not_listed" || book.status === "idle"
            ? "No Binance depth stream is available for this asset."
            : "Waiting for the first depth snapshot. No placeholder book is drawn."}
        </p>
      ) : (
        <div className="crypto-ladder">
          <div className="crypto-ladder-head">
            <span>Price</span>
            <span>Size</span>
            <span>Total</span>
          </div>
          <div className="crypto-ladder-side is-asks">
            {[...book.asks].reverse().map((level) => (
              <div className="crypto-book-row is-ask" key={`ask-${level.price}`}>
                <i style={{ width: `${(level.total / maxDepth) * 100}%` }} />
                <span>{formatPrice(level.price)}</span>
                <span>{formatBookQty(level.size)}</span>
                <span>{formatBookQty(level.total)}</span>
              </div>
            ))}
          </div>
          <div className="crypto-ladder-mid">
            <b>{bookMid != null ? formatPrice(bookMid) : "—"}</b>
            <span>
              {bookBestAsk != null && bookBestBid != null
                ? `${formatPrice(bookBestAsk - bookBestBid)} USDT spread`
                : "No two-sided Binance book"}
            </span>
          </div>
          <div className="crypto-ladder-side is-bids">
            {book.bids.map((level) => (
              <div className="crypto-book-row is-bid" key={`bid-${level.price}`}>
                <i style={{ width: `${(level.total / maxDepth) * 100}%` }} />
                <span>{formatPrice(level.price)}</span>
                <span>{formatBookQty(level.size)}</span>
                <span>{formatBookQty(level.total)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function HyperliquidContext({ symbol, coin }: { symbol: string; coin?: string }) {
  const hyperliquid = useHyperliquidMarket(symbol, coin);
  return (
    <div className="crypto-hyper">
      <div className="crypto-book-head">
        <div>
          <span className="provider-section-label">Hyperliquid perp context</span>
          <p>Public info endpoint + allMids stream · read-only · perp, not spot</p>
        </div>
        <div className="crypto-book-meta">
          <span className={hyperliquid.status === "connected" ? "value-up" : "value-warn"}>
            {statusLabel(hyperliquid.status)}
          </span>
          <span>{ageLabel(hyperliquid.at)}</span>
        </div>
      </div>
      <div className="crypto-hyper-grid">
        <div>
          <span>Mid</span>
          <b>{hyperliquid.mid != null ? formatPrice(hyperliquid.mid) : "—"}</b>
        </div>
        <div>
          <span>Mark</span>
          <b>{hyperliquid.mark != null ? formatPrice(hyperliquid.mark) : "—"}</b>
        </div>
        <div>
          <span>Oracle</span>
          <b>{hyperliquid.oracle != null ? formatPrice(hyperliquid.oracle) : "—"}</b>
        </div>
        <div>
          <span>Funding</span>
          <b>
            {hyperliquid.funding != null
              ? `${(hyperliquid.funding * 100).toFixed(4)}%`
              : "—"}
          </b>
        </div>
        <div>
          <span>Open interest</span>
          <b>
            {hyperliquid.openInterest != null
              ? `${formatCompact(hyperliquid.openInterest)} ${symbol.replace("-USD", "")}`
              : "—"}
          </b>
        </div>
        <div>
          <span>24h notional</span>
          <b>{hyperliquid.dayVolume != null ? formatCompact(hyperliquid.dayVolume) : "—"}</b>
        </div>
      </div>
      <p className="crypto-hyper-note">
        Funding is shown as reported, not annualized. Open interest is in base units.
        Hyperliquid is a separate perpetual venue and is not part of the spot best-bid/best-ask
        calculation above.
      </p>
      {hyperliquid.detail ? <p className="crypto-venue-detail">{hyperliquid.detail}</p> : null}
    </div>
  );
}

interface CryptoViewProps {
  symbol: string;
  onSymbolChange: (symbol: string) => void;
}

export default function CryptoView({ symbol, onSymbolChange }: CryptoViewProps) {
  const catalog = useCryptoCatalog();
  const [query, setQuery] = useState("");
  const [binanceSync, setBinanceSync] = useState(false);
  const binanceCatalog = useBinanceCatalog(binanceSync);
  const assets = useMemo(
    () =>
      mergeCatalogs(
        catalog.assets.length > 0 ? catalog.assets : FALLBACK_ASSETS,
        binanceCatalog.assets,
      ),
    [catalog.assets, binanceCatalog.assets],
  );
  const selected =
    assets.find((asset) => asset.symbol === symbol) ??
    assets.find((asset) => asset.symbol === "BTC-USD") ??
    null;
  const hasSpotVenue = ["binance", "coinbase", "kraken"].some(
    (venue) => selected?.venues[venue] != null,
  );
  const perpOnly = !hasSpotVenue && selected?.venues.hyperliquid != null;
  // The Binance directory can be unreachable from the API region, but the
  // browser stream still works. Attempt the conventional USDT pair; the
  // socket reports failure explicitly when the market does not exist.
  const binanceSymbol =
    selected?.venues.binance?.symbol ?? (selected ? `${selected.base}USDT` : undefined);
  const venues = useCryptoVenues(
    symbol,
    binanceSymbol,
    selected?.venues.coinbase?.symbol,
    selected?.venues.kraken?.symbol,
  );
  const now = useNow(5_000);
  const quickAssets = useMemo(() => {
    const priority = PRIORITY_SYMBOLS.map((item) =>
      assets.find((asset) => asset.symbol === item),
    ).filter((asset): asset is CryptoCatalogAsset => Boolean(asset));
    const head = selected ? [selected] : [];
    const headSet = new Set(head.map((asset) => asset.symbol));
    const prioritySet = new Set(priority.map((asset) => asset.symbol));
    return [
      ...head,
      ...priority.filter((asset) => !headSet.has(asset.symbol)),
      ...assets.filter((asset) => !headSet.has(asset.symbol) && !prioritySet.has(asset.symbol)),
    ].slice(0, 12);
  }, [assets, selected]);
  const queryText = query.trim().toUpperCase();
  const matches = useMemo(() => {
    if (!queryText) return [];
    const score = (asset: CryptoCatalogAsset) => {
      if (asset.base === queryText || asset.symbol === queryText) return 0;
      if (asset.base.startsWith(queryText)) return 1;
      if (asset.symbol.startsWith(queryText)) return 2;
      return 3;
    };
    return assets
      .filter(
        (asset) => asset.symbol.includes(queryText) || asset.base.includes(queryText),
      )
      .sort(
        (left, right) =>
          score(left) - score(right) ||
          Object.keys(right.venues).length - Object.keys(left.venues).length ||
          left.symbol.localeCompare(right.symbol),
      )
      .slice(0, 12);
  }, [assets, queryText]);

  const venueRows = useMemo(
    () =>
      Object.keys(VENUE_LABELS).map((venue) => {
        const quote = venues.byVenue[venue] ?? null;
        const status = venues.statuses[venue] ?? "idle";
        return {
          venue,
          label: VENUE_LABELS[venue],
          quote,
          status: effectiveVenueStatus(status, quote?.at ?? null, now),
        };
      }),
    [now, venues.byVenue, venues.statuses],
  );

  const priced = venueRows.filter((row): row is typeof row & { quote: VenueQuote } =>
    Boolean(row.quote),
  );
  // Binance quotes in USDT; Coinbase and Kraken quote in USD. Never compute a
  // "best bid/ask" across two different quote currencies as if they were equal.
  const usdPriced = priced.filter((row) => row.quote.quoteCurrency === "USD");
  const usdtPriced = priced.filter((row) => row.quote.quoteCurrency === "USDT");
  const comparable = usdPriced.length > 0 ? usdPriced : priced;
  const compareCurrency = usdPriced.length > 0 ? "USD" : "USDT";
  const bids = comparable
    .map((row) => row.quote.bid)
    .filter((value): value is number => value != null);
  const asks = comparable
    .map((row) => row.quote.ask)
    .filter((value): value is number => value != null);
  const bestBid = bids.length ? Math.max(...bids) : null;
  const bestAsk = asks.length ? Math.min(...asks) : null;
  const mid =
    bestBid != null && bestAsk != null
      ? (bestBid + bestAsk) / 2
      : comparable.length
        ? comparable.reduce((sum, row) => sum + row.quote.price, 0) / comparable.length
        : null;
  const crossed = bestBid != null && bestAsk != null && bestBid > bestAsk;
  const spreadBps =
    !crossed && bestBid != null && bestAsk != null && mid
      ? ((bestAsk - bestBid) / mid) * 10_000
      : null;
  const prices = comparable.map((row) => row.quote.price);
  const dispersionBps =
    prices.length > 1 && mid ? ((Math.max(...prices) - Math.min(...prices)) / mid) * 10_000 : null;
  const usdtQuote = usdtPriced[0]?.quote ?? null;
  const usdtBasisBps =
    usdtQuote && mid ? ((usdtQuote.price - mid) / mid) * 10_000 : null;
  const connected = venueRows.filter((row) => row.status === "connected").length;

  return (
    <section className="crypto-desk" aria-label="Crypto desk">
      <div className="crypto-controls">
        <div className="crypto-symbol-strip" role="group" aria-label="Crypto asset">
          {quickAssets.map((item) => (
            <button
              key={item.symbol}
              className={`crypto-symbol ${symbol === item.symbol ? "is-active" : ""}`}
              onClick={() => onSymbolChange(item.symbol)}
              aria-pressed={symbol === item.symbol}
              title={item.symbol}
            >
              {item.base}
            </button>
          ))}
        </div>

        <div className="crypto-market-search">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value.toUpperCase())}
            placeholder={`Search ${assets.length} markets`}
            aria-label="Search all crypto markets"
            spellCheck={false}
          />
          <button
            type="button"
            className="crypto-market-sync"
            onClick={() => {
              if (binanceCatalog.error) binanceCatalog.retry();
              setBinanceSync(true);
            }}
            disabled={binanceCatalog.loading || binanceCatalog.assets.length > 0}
            title="Fetch Binance's public market directory in this browser; the Vercel region cannot reach it."
          >
            {binanceCatalog.loading
              ? "Syncing Binance…"
              : binanceCatalog.error
                ? "Binance sync failed · Retry"
                : binanceCatalog.assets.length > 0
                  ? `${binanceCatalog.assets.length} Binance markets`
                  : "Sync Binance markets"}
          </button>
          <span>
            {catalog.loading
              ? "Discovering venues…"
              : catalog.error
                ? `Catalog unavailable · ${catalog.error}`
                : `${assets.length} markets discovered`}
          </span>
          {matches.length > 0 ? (
            <div className="crypto-market-results" role="listbox" aria-label="Matching markets">
              {matches.map((asset) => (
                <button
                  key={asset.symbol}
                  role="option"
                  aria-selected={asset.symbol === symbol}
                  onClick={() => {
                    onSymbolChange(asset.symbol);
                    setQuery("");
                  }}
                >
                  <b>{asset.base}</b>
                  <span>{asset.symbol}</span>
                  <em>{Object.keys(asset.venues).length} venues</em>
                </button>
              ))}
            </div>
          ) : queryText ? (
            <div className="crypto-market-results is-empty">No market matches {queryText}.</div>
          ) : null}
        </div>
      </div>

      <div className="crypto-layout">
        <div className="crypto-main">
          <header className="crypto-head">
            <div>
              <h2>{symbol}</h2>
              <p>Independent public books across venues. No synthetic consolidated price.</p>
            </div>
            <div className="crypto-head-mid">
              <span>Mid · {compareCurrency}</span>
              <b>{mid != null ? formatPrice(mid) : "—"}</b>
              <small className={crossed ? "value-warn" : undefined}>
                {crossed
                  ? "Crossed venues · check timestamps"
                  : spreadBps != null
                    ? `Spread ${spreadBps.toFixed(2)} bps`
                    : "Spread unavailable"}
              </small>
            </div>
          </header>

          <div className="crypto-panel">
            {perpOnly ? (
              <div className="crypto-perp-only">
                Hyperliquid perp only · no spot venue for this market
              </div>
            ) : null}

            <div className="crypto-venue-table" role="table" aria-label="Spot venues">
              <div className="crypto-venue-row is-head" role="row">
                <span>Venue</span>
                <span>Pair</span>
                <span>Last</span>
                <span>Bid</span>
                <span>Ask</span>
                <span>Status</span>
                <span>Updated</span>
              </div>
              {venueRows.map((row) => {
                const staticSymbol =
                  (CRYPTO_VENUES[symbol] as Record<string, string | undefined> | undefined)?.[
                    row.venue
                  ] ?? null;
                const venueSymbol =
                  row.quote?.symbol ??
                  selected?.venues[row.venue]?.symbol ??
                  staticSymbol ??
                  (row.venue === "binance" && selected ? `${selected.base}USDT` : null);
                const venueQuoteCurrency =
                  row.quote?.quoteCurrency ??
                  selected?.venues[row.venue]?.quote ??
                  (row.venue === "binance" ? "USDT" : "USD");
                const isComparable = row.quote?.quoteCurrency === compareCurrency;
                const isBestBid =
                  isComparable && row.quote?.bid != null && row.quote.bid === bestBid;
                const isBestAsk =
                  isComparable && row.quote?.ask != null && row.quote.ask === bestAsk;
                return (
                  <div
                    className={`crypto-venue-row ${venueTone(row.status)}`}
                    role="row"
                    key={row.venue}
                  >
                    <span className="crypto-venue-name">{row.label}</span>
                    <span className="crypto-venue-pair">
                      {venueSymbol ? `${venueSymbol} · ${venueQuoteCurrency}` : "Not listed"}
                    </span>
                    <span className="crypto-venue-last">
                      {row.quote ? formatPrice(row.quote.price) : "—"}
                    </span>
                    <span className={`crypto-venue-cell ${isBestBid ? "is-best" : ""}`}>
                      {row.quote?.bid != null ? formatPrice(row.quote.bid) : "—"}
                    </span>
                    <span className={`crypto-venue-cell ${isBestAsk ? "is-best" : ""}`}>
                      {row.quote?.ask != null ? formatPrice(row.quote.ask) : "—"}
                    </span>
                    <span className="crypto-venue-status">
                      <i aria-hidden="true" />
                      {statusLabel(row.status)}
                    </span>
                    <span
                      className="crypto-venue-updated"
                      title={
                        row.quote?.at
                          ? formatUtc(new Date(row.quote.at).toISOString())
                          : undefined
                      }
                    >
                      {ageLabel(row.quote?.at ?? null)}
                    </span>
                  </div>
                );
              })}
            </div>

            {venues.detail ? <p className="crypto-venue-detail">{venues.detail}</p> : null}
          </div>

          <HyperliquidContext symbol={symbol} coin={selected?.venues.hyperliquid?.symbol} />
        </div>

        <aside className="crypto-side">
          <div className="crypto-side-block">
            <span className="provider-section-label">Cross-venue pulse</span>
            <div className="crypto-metric">
              <span>{compareCurrency} best bid</span>
              <b>{bestBid != null ? formatPrice(bestBid) : "—"}</b>
            </div>
            <div className="crypto-metric">
              <span>{compareCurrency} best ask</span>
              <b>{bestAsk != null ? formatPrice(bestAsk) : "—"}</b>
            </div>
            <div className="crypto-metric">
              <span>{compareCurrency} cross-venue book</span>
              <b className={crossed ? "value-warn" : undefined}>
                {crossed ? "Crossed" : bestBid != null && bestAsk != null ? "Normal" : "One-sided"}
              </b>
            </div>
            <div className="crypto-metric">
              <span>{compareCurrency} venue dispersion</span>
              <b>{dispersionBps != null ? `${dispersionBps.toFixed(2)} bps` : "—"}</b>
            </div>
            {usdtQuote && usdPriced.length > 0 ? (
              <div className="crypto-metric">
                <span>Binance USDT vs USD mid</span>
                <b>{usdtBasisBps != null ? `${usdtBasisBps.toFixed(2)} bps` : "—"}</b>
              </div>
            ) : null}
            <div className="crypto-metric">
              <span>Venues online</span>
              <b>
                {connected} / {venueRows.length}
              </b>
            </div>
            {crossed ? (
              <p className="crypto-crossed-note">
                Best bid is above best ask among {compareCurrency}-quoted venues. That can be a
                real arbitrage window or, more often, stale timestamps and asymmetric liquidity.
                Treat it as a prompt to inspect, not a guaranteed fill.
              </p>
            ) : null}
          </div>

          <CryptoOrderBook symbol={symbol} binanceSymbol={binanceSymbol} />

          <div className="crypto-side-block">
            <span className="provider-section-label">Venue coverage</span>
            {venueRows.map((row) => (
              <div className="crypto-metric" key={`coverage-${row.venue}`}>
                <span>{row.label}</span>
                <b className={row.status === "connected" ? "value-up" : "value-warn"}>
                  {statusLabel(row.status)}
                </b>
              </div>
            ))}
            <p>
              Best bid, ask and dispersion compare same-currency venues only. Streams are public
              venue data, not execution quotes.
            </p>
          </div>
        </aside>
      </div>
      <p className="crypto-desk-footnote">
        Public exchange WebSocket data. Not execution quotes. No orders are placed. Best bid/ask
        and dispersion use same-currency venues only.
      </p>
    </section>
  );
}
