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
import type { BarsState, QuotesState } from "@/lib/hooks";
import type { QuoteError } from "@/lib/types";

interface InstrumentHeaderProps {
  symbol: string;
  bars: BarsState;
  quotes: QuotesState;
  quoteError?: QuoteError;
  inWatchlist: boolean;
  watchLimitReached: boolean;
  onToggleWatch: () => void;
}

export default function InstrumentHeader({
  symbol,
  bars,
  quotes,
  quoteError,
  inWatchlist,
  watchLimitReached,
  onToggleWatch,
}: InstrumentHeaderProps) {
  const quote = quotes.bySymbol[symbol.toUpperCase()];
  const meta = bars.envelope?.meta ?? quote?.meta;
  const instrument = meta?.instrument;
  const name = instrument?.name ?? symbol;
  const units = meta?.units ?? instrument?.units ?? "price";
  const up = (quote?.data.change_pct ?? 0) >= 0;
  const displayTime = quote?.data.market_time ?? quote?.meta.market_time ?? null;
  const dateOnly = quote?.meta.market_time_precision === "date";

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
          <span className="quote-label">LAST {meta ? `· ${delayLabel(meta.delay)}` : ""}</span>
          <span className="quote-time">
            {displayTime ? `${dateOnly ? "" : "AS OF "}${formatUtc(displayTime, !dateOnly)}` : "NO TIMESTAMP"}
          </span>
        </div>
        <div className="quote-figure-row">
          <span className={`quote-figure ${up ? "value-up" : "value-down"}`}>
            {quote ? formatPrice(quote.data.price, units) : "—"}
          </span>
          <span className={`quote-change ${up ? "value-up" : "value-down"}`}>
            {quote ? (
              <>
                <span>{quote.data.change != null ? `${quote.data.change > 0 ? "+" : ""}${formatPrice(quote.data.change, units)}` : "—"}</span>
                <span className="quote-pct">{formatPct(quote.data.change_pct)}</span>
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
