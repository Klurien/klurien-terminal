"use client";

import { useMemo } from "react";

import { formatCompact, formatPrice, formatUtc } from "@/lib/format";
import {
  CRYPTO_SYMBOLS,
  CRYPTO_VENUES,
  VENUE_LABELS,
  useBinanceDepth,
  useCryptoVenues,
  useHyperliquidMarket,
  useNow,
  type VenueQuote,
  type VenueStatus,
} from "@/lib/hooks";

function statusLabel(status: VenueStatus): string {
  return status.replaceAll("_", " ").toUpperCase();
}

function venueTone(status: VenueStatus): string {
  if (status === "connected") return "is-connected";
  if (status === "not_listed" || status === "idle") return "is-muted";
  return "is-warning";
}

function effectiveVenueStatus(status: VenueStatus, at: number | null, now: number): VenueStatus {
  return status === "connected" && at != null && now > 0 && now - at > 20_000
    ? "stale"
    : status;
}

function ageLabel(at: number | null): string {
  if (!at) return "NO TIMESTAMP";
  return formatUtc(new Date(at).toISOString());
}

interface CryptoViewProps {
  symbol: string;
  onSymbolChange: (symbol: string) => void;
}

export default function CryptoView({ symbol, onSymbolChange }: CryptoViewProps) {
  const venues = useCryptoVenues(symbol);
  const book = useBinanceDepth(symbol);
  const hyperliquid = useHyperliquidMarket(symbol);
  const now = useNow(5_000);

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

  const maxDepth = Math.max(
    book.bids.at(-1)?.total ?? 0,
    book.asks.at(-1)?.total ?? 0,
    1,
  );
  const bookBestBid = book.bids[0]?.price ?? null;
  const bookBestAsk = book.asks[0]?.price ?? null;
  const bookMid =
    bookBestBid != null && bookBestAsk != null ? (bookBestBid + bookBestAsk) / 2 : null;
  const bidSize = book.bids.reduce((sum, level) => sum + level.size, 0);
  const askSize = book.asks.reduce((sum, level) => sum + level.size, 0);
  const imbalance =
    bidSize + askSize > 0 ? (bidSize / (bidSize + askSize)) * 100 : null;

  return (
    <section className="crypto-desk" aria-label="Crypto desk">
      <div className="crypto-toolbar">
        <span className="company-toolbar-label">CRYPTO DESK</span>
        <span className="crypto-toolbar-note">
          PUBLIC EXCHANGE WEBSOCKETS · NO KEYS · SPOT · VENUE-LEVEL TRUTH
        </span>
      </div>

      <div className="crypto-symbol-strip" role="group" aria-label="Crypto asset">
        {CRYPTO_SYMBOLS.map((item) => (
          <button
            key={item}
            className={`crypto-symbol ${symbol === item ? "is-active" : ""}`}
            onClick={() => onSymbolChange(item)}
            aria-pressed={symbol === item}
          >
            {item.replace("-USD", "")}
          </button>
        ))}
        <span className="crypto-symbol-note">SPOT · USD + USDT</span>
      </div>

      <div className="crypto-layout">
        <div className="crypto-main">
          <header className="crypto-head">
            <div>
              <span className="state-kicker">MULTI-VENUE SPOT OBSERVATORY</span>
              <h2>{symbol}</h2>
              <p>
                Three independent public books, shown as they are. No synthetic consolidated
                price, no hidden venue substitution.
              </p>
            </div>
            <div className="crypto-head-mid">
              <span>MID · {compareCurrency}</span>
              <b>{mid != null ? formatPrice(mid) : "—"}</b>
              <small className={crossed ? "value-warn" : undefined}>
                {crossed
                  ? "CROSSED VENUES · CHECK TIMESTAMPS"
                  : spreadBps != null
                    ? `SPREAD ${spreadBps.toFixed(2)} bps`
                    : "SPREAD UNAVAILABLE"}
              </small>
            </div>
          </header>

          <div className="crypto-venue-table" role="table" aria-label="Spot venues">
            <div className="crypto-venue-row is-head" role="row">
              <span>VENUE</span>
              <span>PAIR</span>
              <span>LAST</span>
              <span>BID</span>
              <span>ASK</span>
              <span>STATUS</span>
              <span>UPDATED</span>
            </div>
            {venueRows.map((row) => {
              const venueSymbol =
                (CRYPTO_VENUES[symbol] as Record<string, string | undefined> | undefined)?.[
                  row.venue
                ] ?? null;
              const isComparable = row.quote?.quoteCurrency === compareCurrency;
              const isBestBid = isComparable && row.quote?.bid != null && row.quote.bid === bestBid;
              const isBestAsk = isComparable && row.quote?.ask != null && row.quote.ask === bestAsk;
              return (
                <div
                  className={`crypto-venue-row ${venueTone(row.status)}`}
                  role="row"
                  key={row.venue}
                >
                  <span className="crypto-venue-name">{row.label}</span>
                  <span className="crypto-venue-pair">
                    {venueSymbol
                      ? `${row.quote?.symbol ?? venueSymbol} · ${row.venue === "binance" ? "USDT" : "USD"}`
                      : "NOT LISTED"}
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
                  <span className="crypto-venue-updated">{ageLabel(row.quote?.at ?? null)}</span>
                </div>
              );
            })}
          </div>

          {venues.detail ? <p className="crypto-venue-detail">{venues.detail}</p> : null}

          <div className="crypto-book">
            <div className="crypto-book-head">
              <div>
                <span className="provider-section-label">BINANCE USDT ORDER BOOK</span>
                <p>Top 20 levels · 100 ms public depth stream · not a USD book</p>
              </div>
              <div className="crypto-book-meta">
                <span className={book.status === "connected" ? "value-up" : "value-warn"}>
                  {statusLabel(book.status)}
                </span>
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
                  <span>PRICE</span>
                  <span>SIZE</span>
                  <span>TOTAL</span>
                </div>
                <div className="crypto-ladder-side is-asks">
                  {[...book.asks].reverse().map((level) => (
                    <div className="crypto-book-row is-ask" key={`ask-${level.price}`}>
                      <i style={{ width: `${(level.total / maxDepth) * 100}%` }} />
                      <span>{formatPrice(level.price)}</span>
                      <span>{formatCompact(level.size)}</span>
                      <span>{formatCompact(level.total)}</span>
                    </div>
                  ))}
                </div>
                <div className="crypto-ladder-mid">
                  <b>{bookMid != null ? formatPrice(bookMid) : "—"}</b>
                  <span>
                    {bookBestAsk != null && bookBestBid != null
                      ? `${formatPrice(bookBestAsk - bookBestBid)} USDT spread`
                      : "no two-sided Binance book"}
                  </span>
                </div>
                <div className="crypto-ladder-side is-bids">
                  {book.bids.map((level) => (
                    <div className="crypto-book-row is-bid" key={`bid-${level.price}`}>
                      <i style={{ width: `${(level.total / maxDepth) * 100}%` }} />
                      <span>{formatPrice(level.price)}</span>
                      <span>{formatCompact(level.size)}</span>
                      <span>{formatCompact(level.total)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="crypto-hyper">
            <div className="crypto-book-head">
              <div>
                <span className="provider-section-label">HYPERLIQUID PERP CONTEXT</span>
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
                <span>MID</span>
                <b>{hyperliquid.mid != null ? formatPrice(hyperliquid.mid) : "—"}</b>
              </div>
              <div>
                <span>MARK</span>
                <b>{hyperliquid.mark != null ? formatPrice(hyperliquid.mark) : "—"}</b>
              </div>
              <div>
                <span>ORACLE</span>
                <b>{hyperliquid.oracle != null ? formatPrice(hyperliquid.oracle) : "—"}</b>
              </div>
              <div>
                <span>FUNDING</span>
                <b>
                  {hyperliquid.funding != null
                    ? `${(hyperliquid.funding * 100).toFixed(4)}%`
                    : "—"}
                </b>
              </div>
              <div>
                <span>OPEN INTEREST</span>
                <b>
                  {hyperliquid.openInterest != null
                    ? `${formatCompact(hyperliquid.openInterest)} ${symbol.replace("-USD", "")}`
                    : "—"}
                </b>
              </div>
              <div>
                <span>24H NOTIONAL</span>
                <b>{hyperliquid.dayVolume != null ? formatCompact(hyperliquid.dayVolume) : "—"}</b>
              </div>
            </div>
            <p className="crypto-hyper-note">
              Funding is shown as reported, not annualized. Open interest is in base units.
              Hyperliquid is a separate perpetual venue and is not part of the spot best-bid/best-ask
              calculation above.
            </p>
            {hyperliquid.detail ? (
              <p className="crypto-venue-detail">{hyperliquid.detail}</p>
            ) : null}
          </div>
        </div>

        <aside className="crypto-side">
          <div className="crypto-side-block">
            <span className="provider-section-label">CROSS-VENUE PULSE</span>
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
                {crossed ? "CROSSED" : bestBid != null && bestAsk != null ? "NORMAL" : "ONE-SIDED"}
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
            <div className="crypto-metric">
              <span>Binance USDT book imbalance</span>
              <b>{imbalance != null ? `${imbalance.toFixed(1)}% bid` : "—"}</b>
            </div>
            {crossed ? (
              <p className="crypto-crossed-note">
                Best bid is above best ask among {compareCurrency}-quoted venues. That can be a
                real arbitrage window or, more often, stale timestamps and asymmetric liquidity.
                Treat it as a prompt to inspect, not a guaranteed fill.
              </p>
            ) : null}
          </div>

          <div className="crypto-side-block">
            <span className="provider-section-label">MARKET STRUCTURE</span>
            <p>
              Crypto has no consolidated tape. Each venue is shown independently; best bid/ask
              and dispersion use only same-currency observations.
            </p>
          </div>

          <div className="crypto-side-block is-warning">
            <span className="provider-section-label">DATA CONTRACT</span>
            <p>
              Public WebSocket market data, not execution quotes. No orders are placed.
            </p>
          </div>
        </aside>
      </div>
    </section>
  );
}
