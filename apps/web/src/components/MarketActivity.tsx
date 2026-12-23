"use client";

import { useMemo, useState, type ReactNode } from "react";

import { formatPrice } from "@/lib/format";
import { formatTradeTimeMs } from "@/lib/chartConfig";
import {
  useBinanceDepth,
  type OrderBookState,
  type RealtimeStatus,
} from "@/lib/hooks";
import type { VenueTrade } from "@/lib/liveCandles";
import type { VenueAccountEnvelope } from "@/lib/types";
import VenuePerformance from "./VenuePerformance";

type ActivityTab = "trades" | "book" | "depth" | "performance" | "statistics" | "visuals";

interface MarketActivityProps {
  symbol: string;
  trades: VenueTrade[];
  tradesStatus: RealtimeStatus;
  tradesDetail: string | null;
  onSelectTrade: (trade: VenueTrade) => void;
  performance?: VenueAccountEnvelope["data"]["performance"] | null;
  signedIn?: boolean;
  network?: "testnet" | "mainnet";
  onRequestSignIn?: () => void;
  /** Series statistics panel rendered by the Statistics tab. */
  statistics?: ReactNode;
  /** Visualization gallery rendered by the Visuals tab. */
  visuals?: ReactNode;
}

const TABS: Array<{ id: ActivityTab; label: string }> = [
  { id: "trades", label: "Trades" },
  { id: "book", label: "Order book" },
  { id: "depth", label: "Depth" },
  { id: "performance", label: "Performance" },
  { id: "statistics", label: "Statistics" },
  { id: "visuals", label: "Visuals" },
];

function formatQty(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
  if (value >= 1) return value.toFixed(3);
  if (value >= 0.01) return value.toFixed(4);
  return value.toFixed(6);
}

function BookLadder({ book }: { book: OrderBookState }) {
  const asks = [...book.asks].slice(0, 5).reverse();
  const bids = book.bids.slice(0, 5);
  const bestAsk = book.asks[0]?.price ?? null;
  const bestBid = book.bids[0]?.price ?? null;
  const spread = bestAsk != null && bestBid != null ? bestAsk - bestBid : null;
  const maxTotal = Math.max(
    1,
    ...asks.map((level) => level.total),
    ...bids.map((level) => level.total),
  );
  if (book.bids.length === 0 && book.asks.length === 0) {
    return <p className="activity-empty">No order book yet · {book.status}</p>;
  }
  const row = (level: { price: number; size: number; total: number }, side: "ask" | "bid") => (
    <div className={`activity-book-row is-${side}`} key={`${side}-${level.price}`}>
      <i style={{ width: `${(level.total / maxTotal) * 100}%` }} aria-hidden="true" />
      <span>{formatPrice(level.price)}</span>
      <span>{formatQty(level.size)}</span>
      <span>{formatQty(level.total)}</span>
    </div>
  );
  return (
    <div className="activity-book">
      <div className="activity-book-meta">
        <span>{book.venue || "Order book"} · {book.status}</span>
        <span>
          Spread {spread != null ? formatPrice(spread) : "—"}
          {bestBid != null ? ` · bid ${formatPrice(bestBid)}` : ""}
          {bestAsk != null ? ` · ask ${formatPrice(bestAsk)}` : ""}
        </span>
      </div>
      <div className="activity-book-head">
        <span>Price</span>
        <span>Size</span>
        <span>Total</span>
      </div>
      {asks.map((level) => row(level, "ask"))}
      <div className="activity-book-mid">
        {bestBid != null && bestAsk != null
          ? formatPrice((bestBid + bestAsk) / 2)
          : "mid unavailable"}
      </div>
      {bids.map((level) => row(level, "bid"))}
    </div>
  );
}

function DepthChart({ book }: { book: OrderBookState }) {
  const geometry = useMemo(() => {
    const width = 640;
    const height = 120;
    const padding = { left: 4, right: 4, top: 10, bottom: 16 };
    const bids = book.bids.map((level) => ({ price: level.price, total: level.total }));
    const asks = book.asks.map((level) => ({ price: level.price, total: level.total }));
    const prices = [...bids, ...asks].map((point) => point.price);
    if (prices.length < 2) return null;
    const minPrice = Math.min(...prices);
    const maxPrice = Math.max(...prices);
    const maxTotal = Math.max(1, ...bids.map((point) => point.total), ...asks.map((point) => point.total));
    const x = (price: number) =>
      padding.left +
      ((price - minPrice) / Math.max(maxPrice - minPrice, Number.EPSILON)) *
        (width - padding.left - padding.right);
    const y = (total: number) =>
      height -
      padding.bottom -
      (total / maxTotal) * (height - padding.top - padding.bottom);
    const bidPoints = [...bids]
      .sort((left, right) => left.price - right.price)
      .map((point) => `${x(point.price).toFixed(1)},${y(point.total).toFixed(1)}`);
    const askPoints = [...asks]
      .sort((left, right) => left.price - right.price)
      .map((point) => `${x(point.price).toFixed(1)},${y(point.total).toFixed(1)}`);
    const bestBid = bids.length ? Math.max(...bids.map((point) => point.price)) : null;
    const bestAsk = asks.length ? Math.min(...asks.map((point) => point.price)) : null;
    return {
      width,
      height,
      padding,
      minPrice,
      maxPrice,
      bidPoints,
      askPoints,
      bidX: bestBid != null ? x(bestBid) : null,
      askX: bestAsk != null ? x(bestAsk) : null,
      maxTotal,
    };
  }, [book]);

  if (!geometry) return <p className="activity-empty">No depth snapshot yet · {book.status}</p>;
  return (
    <div className="activity-depth">
      <div className="activity-book-meta">
        <span>Cumulative depth · live snapshot · {book.status}</span>
        <span>
          {geometry.bidX != null && geometry.askX != null
            ? `Bid wall vs ask wall · max ${formatQty(geometry.maxTotal)}`
            : "One side only"}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${geometry.width} ${geometry.height}`}
        role="img"
        aria-label="Cumulative order book depth"
        preserveAspectRatio="none"
      >
        <line
          x1={geometry.padding.left}
          x2={geometry.width - geometry.padding.right}
          y1={geometry.height - geometry.padding.bottom}
          y2={geometry.height - geometry.padding.bottom}
          className="depth-axis"
        />
        {geometry.bidX != null ? (
          <line x1={geometry.bidX} x2={geometry.bidX} y1={8} y2={geometry.height - 16} className="depth-mid" />
        ) : null}
        {geometry.askX != null ? (
          <line x1={geometry.askX} x2={geometry.askX} y1={8} y2={geometry.height - 16} className="depth-mid" />
        ) : null}
        {geometry.bidPoints.length > 1 ? (
          <polyline points={geometry.bidPoints.join(" ")} className="depth-bids" />
        ) : null}
        {geometry.askPoints.length > 1 ? (
          <polyline points={geometry.askPoints.join(" ")} className="depth-asks" />
        ) : null}
      </svg>
      <div className="activity-depth-labels">
        <span>{formatPrice(geometry.minPrice)}</span>
        <span>cumulative size</span>
        <span>{formatPrice(geometry.maxPrice)}</span>
      </div>
    </div>
  );
}

export default function MarketActivity({
  symbol,
  trades,
  tradesStatus,
  tradesDetail,
  onSelectTrade,
  performance = null,
  signedIn = false,
  network = "testnet",
  onRequestSignIn,
  statistics = null,
  visuals = null,
}: MarketActivityProps) {
  const [tab, setTab] = useState<ActivityTab | null>(null);
  const book = useBinanceDepth(symbol);
  const latest = trades[trades.length - 1] ?? null;
  const tabLabel = TABS.find((item) => item.id === tab)?.label ?? "";

  return (
    <section
      className={`market-activity ${tab ? "is-open" : "is-collapsed"}`}
      aria-label="Market analysis"
    >
      {tab ? (
        <div
          className="activity-sheet"
          role="tabpanel"
          aria-label={`${tabLabel} panel`}
        >
          <div className="activity-sheet-head">
            <div className="activity-sheet-title">
              <span className="activity-sheet-kicker">{symbol}</span>
              <b>{tabLabel}</b>
              <span className="activity-sheet-meta">
                {tab === "trades"
                  ? tradesStatus === "connected"
                    ? `${latest?.pair ?? "Binance"} · live`
                    : `tape ${tradesStatus}`
                  : tab === "book" || tab === "depth"
                    ? `${book.venue || "Order book"} · ${book.status}`
                    : tab === "statistics"
                      ? "chart series"
                      : tab === "visuals"
                        ? "chart series, tape and book"
                        : `Hyperliquid ${network}`}
              </span>
            </div>
            <button
              type="button"
              className="activity-close"
              onClick={() => setTab(null)}
              aria-label="Close analysis panel"
              title="Close analysis panel and return to the full chart"
            >
              Close <span aria-hidden="true">×</span>
            </button>
          </div>
          <div className="activity-body">
            {tab === "trades" ? (
              trades.length === 0 ? (
                <p className="activity-empty">
                  {tradesStatus === "unavailable"
                    ? (tradesDetail ?? "No venue trade stream for this instrument.")
                    : "Waiting for the first executed trade…"}
                </p>
              ) : (
                <div className="activity-trade-wrap">
                  <div className="activity-trade-head">
                    <span>Time (UTC)</span>
                    <span>Side</span>
                    <span>Price</span>
                    <span>Quantity</span>
                    <span>Venue</span>
                  </div>
                  <div className="activity-trade-rows">
                    {[...trades].reverse().map((trade) => (
                      <button
                        key={trade.id}
                        className="activity-trade-row"
                        onClick={() => onSelectTrade(trade)}
                        title={`Trade ${trade.id} · trade time ${formatTradeTimeMs(trade.tradeAt)} · event time ${formatTradeTimeMs(trade.at)} · ${trade.source} · click to move the chart crosshair`}
                      >
                        <span>{formatTradeTimeMs(trade.tradeAt)}</span>
                        <span
                          className={
                            trade.side === "buy"
                              ? "trade-side is-buy"
                              : trade.side === "sell"
                                ? "trade-side is-sell"
                                : "trade-side is-unknown"
                          }
                        >
                          {trade.side === "buy" ? "▲ Buy" : trade.side === "sell" ? "▼ Sell" : "—"}
                        </span>
                        <span>{formatPrice(trade.price)}</span>
                        <span>{formatQty(trade.qty)}</span>
                        <span>{trade.venue}</span>
                      </button>
                    ))}
                  </div>
                  <p className="activity-foot">
                    Side is the aggressor reported by the venue ({trades[0]?.sideSource ?? "provider"}).
                    Nothing is inferred from price direction. Times are exchange trade times in UTC.
                    Click a row to move the chart crosshair to that trade.
                  </p>
                </div>
              )
            ) : tab === "book" ? (
              <BookLadder book={book} />
            ) : tab === "depth" ? (
              <DepthChart book={book} />
            ) : tab === "performance" ? (
              <VenuePerformance
                performance={performance}
                signedIn={signedIn}
                network={network}
                onRequestSignIn={onRequestSignIn}
              />
            ) : tab === "visuals" ? (
              visuals
            ) : (
              statistics
            )}
          </div>
        </div>
      ) : null}

      <div className="activity-bar">
        <span className="activity-bar-label">Analysis</span>
        <div className="activity-tabs" role="tablist" aria-label="Market analysis modules">
          {TABS.map((item) => (
            <button
              key={item.id}
              role="tab"
              aria-selected={tab === item.id}
              className={`activity-tab ${tab === item.id ? "is-active" : ""}`}
              onClick={() => setTab(item.id)}
            >
              {item.label}
              {item.id === "trades" ? <span className="activity-count">{trades.length}</span> : null}
            </button>
          ))}
        </div>
        <div className="activity-head-meta">
          <span>
            {tradesStatus === "connected"
              ? `${symbol} · ${latest?.pair ?? "Binance"} · live`
              : `${symbol} · tape ${tradesStatus}`}
          </span>
          <span className="activity-hint">
            {tab ? "overlay panel · chart stays loaded" : "opens over the chart"}
          </span>
        </div>
      </div>
    </section>
  );
}
