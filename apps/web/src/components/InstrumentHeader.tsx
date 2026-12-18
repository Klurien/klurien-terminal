"use client";

import {
  assetLabel,
  assetTone,
  cacheLabel,
  delayLabel,
  formatPct,
  formatPrice,
  formatUtc,
} from "@/lib/format";
import {
  useNow,
  type BarsState,
  type QuotesState,
  type RealtimeStatus,
  type RealtimeTicker,
} from "@/lib/hooks";
import type { QuoteError } from "@/lib/types";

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
      : (quote?.data.change ?? null);
  const changePct =
    realtimeCurrent && previousClose
      ? (realtimeCurrent.price / previousClose - 1) * 100
      : (quote?.data.change_pct ?? null);
  const up = (changePct ?? 0) >= 0;
  const displayTime = realtimeCurrent
    ? new Date(realtimeCurrent.at).toISOString()
    : (quote?.data.market_time ?? quote?.meta.market_time ?? null);
  const dateOnly = realtimeCurrent ? false : quote?.meta.market_time_precision === "date";
  const priceSource = realtimeCurrent
    ? "BINANCE WS · REAL-TIME"
    : meta
      ? delayLabel(meta.delay)
      : "NO SOURCE";

  return (
    <section className="instrument-header" aria-label="Active instrument">
      <div className="instrument-ident">
        <div className="breadcrumb">
          <span>MARKETS</span>
          <span className="breadcrumb-sep">/</span>
          <span>{assetLabel(instrument?.asset_class)}</span>
          <span className="breadcrumb-sep">/</span>
          <span className="breadcrumb-symbol">{symbol}</span>
        </div>
        <div className="instrument-title-row">
          <h1 className="instrument-name">{name}</h1>
          <span className={`asset-tag ${assetTone(instrument?.asset_class)}`}>
            {assetLabel(instrument?.asset_class)}
          </span>
          {instrument?.exchange ? <span className="exchange-tag">{instrument.exchange}</span> : null}
          {meta ? <span className="delay-tag">{delayLabel(meta.delay)}</span> : null}
        </div>
        <div className="instrument-subline">
          <span className="mono-symbol">{symbol}</span>
          <span className="subline-sep">·</span>
          <span>{instrument?.currency ?? "—"}</span>
          <span className="subline-sep">·</span>
          <span>{units.replaceAll("_", " ").toUpperCase()}</span>
          {meta ? (
            <>
              <span className="subline-sep">·</span>
              <span>{cacheLabel(meta.cache)}</span>
            </>
          ) : null}
        </div>
      </div>

      <div className="instrument-quote">
        <div className="quote-topline">
          <span className="quote-label">LAST · {priceSource}</span>
          <span className="quote-time">
            {displayTime ? `${dateOnly ? "" : "AS OF "}${formatUtc(displayTime, !dateOnly)}` : "NO TIMESTAMP"}
          </span>
        </div>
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
                <span>{change != null ? `${change > 0 ? "+" : ""}${formatPrice(change, units)}` : "—"}</span>
                <span className="quote-pct">{formatPct(changePct)}</span>
              </>
            ) : (
              <span className="quote-missing">
                {quoteError ? `QUOTE ERROR · ${quoteError.code}` : quotes.loading ? "FETCHING QUOTE" : "NO QUOTE"}
              </span>
            )}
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
          <span aria-hidden="true">{inWatchlist ? "✓" : "＋"}</span>
          {inWatchlist ? "IN WATCHLIST" : watchLimitReached ? "WATCHLIST FULL" : "ADD TO WATCHLIST"}
        </button>
      </div>
    </section>
  );
}
