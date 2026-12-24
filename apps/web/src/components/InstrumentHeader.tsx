"use client";

import { delayLabel, formatPct, formatPrice, formatUtc } from "@/lib/format";
import { quoteStatus } from "@/lib/dataStatus";
import {
  tickerSourceLabel,
  useNow,
  type BarsState,
  type QuotesState,
  type RealtimeStatus,
  type RealtimeTicker,
} from "@/lib/hooks";
import type { QuoteError } from "@/lib/types";
import DataStatusBadge from "./DataStatusBadge";

interface InstrumentHeaderProps {
  symbol: string;
  bars: BarsState;
  quotes: QuotesState;
  quoteError?: QuoteError;
  realtime?: RealtimeTicker | null;
  realtimeStatus?: RealtimeStatus;
  inWatchlist: boolean;
  watchLimitReached: boolean;
  onToggleWatch: () => void;
}

export default function InstrumentHeader({
  symbol,
  bars,
  quotes,
  quoteError,
  realtime = null,
  realtimeStatus = "idle",
  inWatchlist,
  watchLimitReached,
  onToggleWatch,
}: InstrumentHeaderProps) {
  const quote = quotes.bySymbol[symbol.toUpperCase()];
  const meta = bars.envelope?.meta ?? quote?.meta;
  const instrument = meta?.instrument;
  const name = instrument?.name ?? symbol;
  const units = meta?.units ?? instrument?.units ?? "price";
  const now = useNow(5_000);
  const realtimeCurrent =
    realtime !== null &&
    realtimeStatus === "connected" &&
    (now === 0 || now - realtime.at < 30_000)
      ? realtime
      : null;
  const previousClose = quote?.data.previous_close ?? null;
  const price = realtimeCurrent?.price ?? quote?.data.price ?? null;
  const change =
    realtimeCurrent && previousClose != null
      ? realtimeCurrent.price - previousClose
      : realtimeCurrent && realtimeCurrent.open != null
        ? realtimeCurrent.price - realtimeCurrent.open
        : (quote?.data.change ?? null);
  const changePct =
    realtimeCurrent && previousClose
      ? (realtimeCurrent.price / previousClose - 1) * 100
      : realtimeCurrent
        ? (realtimeCurrent.changePct ?? quote?.data.change_pct ?? null)
        : (quote?.data.change_pct ?? null);
  const up = (changePct ?? 0) >= 0;
  const displayTime = realtimeCurrent
    ? new Date(realtimeCurrent.at).toISOString()
    : (quote?.data.market_time ?? quote?.meta.market_time ?? null);
  const dateOnly = realtimeCurrent ? false : quote?.meta.market_time_precision === "date";
  const priceSource = realtimeCurrent
    ? `${tickerSourceLabel(realtimeCurrent.source)} WS`
    : quote
      ? quote.meta.provider
      : meta
        ? delayLabel(meta.delay)
        : "No source";
  const base = symbol.split("-")[0] ?? symbol;
  const quoteInfo = quoteStatus({
    quote,
    ticker: realtimeCurrent,
    nowMs: now,
    source: priceSource,
    error: quoteError ? `${quoteError.code} · ${quoteError.message}` : null,
  });

  return (
    <section className="instrument-header" aria-label="Active instrument">
      <div className="instrument-ident">
        <span className="instrument-mark" aria-hidden="true">
          {base.slice(0, 3)}
        </span>
        <div className="instrument-name-block">
          <h1 className="instrument-name">{name}</h1>
          <div className="instrument-subline">
            <span className="mono-symbol">{symbol}</span>
            <span className="subline-sep">·</span>
            <span>{instrument?.exchange ?? "Public venue"}</span>
            <span className="subline-sep">·</span>
            <span className={realtimeCurrent ? "live-note is-live" : "live-note"}>
              {realtimeCurrent ? "Market data live" : priceSource}
            </span>
          </div>
        </div>
      </div>

      <div className="instrument-quote">
        <div className="quote-figure-row">
          <span
            className={`quote-figure ${up ? "value-up" : "value-down"} ${
              realtimeCurrent ? "is-realtime" : ""
            }`}
          >
            {price != null ? formatPrice(price, units) : "—"}
          </span>
          <span className={`quote-change ${up ? "value-up" : "value-down"}`}>
            {price != null ? (
              <>
                <span>
                  {change != null
                    ? `${change > 0 ? "+" : ""}${formatPrice(change, units)}`
                    : "—"}
                </span>
                <span className="quote-pct">{formatPct(changePct)}</span>
              </>
            ) : (
              <span className="quote-missing">
                {quoteError
                  ? `Quote error · ${quoteError.code}`
                  : quotes.loading
                    ? "Fetching quote…"
                    : "No quote"}
              </span>
            )}
          </span>
        </div>
        <div className="quote-topline">
          <span className="quote-label">Last price</span>
          <DataStatusBadge info={quoteInfo} />
          <span className="quote-time">
            {displayTime ? formatUtc(displayTime, !dateOnly) : "No timestamp"}
          </span>
        </div>
      </div>

      <div className="instrument-actions">
        <button
          className={`watch-toggle ${inWatchlist ? "is-on" : ""}`}
          onClick={onToggleWatch}
          aria-pressed={inWatchlist}
          disabled={!inWatchlist && watchLimitReached}
          title={
            !inWatchlist && watchLimitReached
              ? "Watchlist limit is 12 instruments. Remove one first."
              : inWatchlist
                ? "Remove from watchlist"
                : "Add to watchlist"
          }
        >
          <span aria-hidden="true">{inWatchlist ? "★" : "☆"}</span>
          {inWatchlist ? "Watching" : watchLimitReached ? "Watchlist full" : "Watch"}
        </button>
      </div>
    </section>
  );
}
