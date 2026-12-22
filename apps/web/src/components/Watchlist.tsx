"use client";

import type { KeyboardEvent, PointerEvent } from "react";

import { assetTone, formatPct, formatPrice } from "@/lib/format";
import { describeStatus, quoteStatus } from "@/lib/dataStatus";
import { useNow, type QuotesState, type RealtimeTicker } from "@/lib/hooks";
import type { QuoteError } from "@/lib/types";

interface WatchlistProps {
  symbols: string[];
  selected: string;
  quotes: QuotesState;
  realtime: Record<string, RealtimeTicker>;
  onSelect: (symbol: string) => void;
  onRemove: (symbol: string) => void;
  onAdd: () => void;
  canAdd: boolean;
  onResizeStart?: (event: PointerEvent<HTMLDivElement>) => void;
  onResizeKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
}

function findError(errors: QuoteError[], symbol: string): QuoteError | undefined {
  return errors.find((error) => error.symbol.toUpperCase() === symbol.toUpperCase());
}

export default function Watchlist({
  symbols,
  selected,
  quotes,
  realtime,
  onSelect,
  onRemove,
  onAdd,
  canAdd,
  onResizeStart,
  onResizeKeyDown,
}: WatchlistProps) {
  const now = useNow(5_000);
  const liveCount = symbols.filter((symbol) => {
    const ticker = realtime[symbol.toUpperCase()];
    return ticker != null && (now === 0 || now - ticker.at < 15_000);
  }).length;
  return (
    <aside className="watchlist panel" aria-label="Watchlist">
      <div className="panel-head">
        <div>
          <span className="panel-kicker">Crypto spot</span>
          <h2 className="panel-title">Watchlist</h2>
        </div>
        <span className="panel-count" title={`${symbols.length} of 12 instruments`}>
          {symbols.length}
        </span>
      </div>

      <div className="watchlist-columns" aria-hidden="true">
        <span>Instrument</span>
        <span>Last</span>
        <span>24h</span>
      </div>

      <div className="watchlist-rows">
        {symbols.map((symbol) => {
          const key = symbol.toUpperCase();
          const quote = quotes.bySymbol[key];
          const error = findError(quotes.errors, symbol);
          const ticker = realtime[key];
          const ws =
            ticker && (now === 0 || now - ticker.at < 15_000) ? ticker : null;
          const price = ws?.price ?? quote?.data.price ?? null;
          const change = ws?.changePct ?? quote?.data.change_pct ?? null;
          const tone = change == null ? "" : change >= 0 ? "value-up" : "value-down";
          const status = quoteStatus({
            quote,
            ticker: ws,
            nowMs: now,
            error: error ? `${error.code} · ${error.message}` : null,
          });
          return (
            <div
              key={symbol}
              className={`watch-row ${selected.toUpperCase() === symbol.toUpperCase() ? "is-selected" : ""}`}
            >
              <button
                className="watch-main"
                onClick={() => onSelect(symbol)}
                aria-current={selected.toUpperCase() === symbol.toUpperCase()}
              >
                <span className={`asset-dot ${assetTone(quote?.meta.instrument.asset_class)}`} aria-hidden="true" />
                <span className="watch-ident">
                  <span className="watch-symbol">
                    {symbol}
                    <span
                      className={`watch-status is-${status?.status ?? "pending"}`}
                      title={describeStatus(status)}
                      aria-label={`Quote ${status?.label ?? "pending"}`}
                      role="img"
                    />
                  </span>
                  <span className="watch-name">
                    {quote?.meta.instrument.name ??
                      (ws
                        ? "Venue stream"
                        : error
                          ? "Quote unavailable"
                          : quotes.loading
                            ? "Loading quote…"
                            : "No quote")}
                  </span>
                </span>
                <span className={`watch-price ${ws ? "is-ws" : ""}`}>
                  {price != null
                    ? formatPrice(price, quote?.meta.units ?? "price")
                    : error
                      ? "ERR"
                      : quotes.loading
                        ? "···"
                        : "—"}
                </span>
                <span className={`watch-change ${tone}`}>
                  {change != null ? formatPct(change) : error ? "—" : ""}
                </span>
              </button>
              <button
                className="watch-remove"
                onClick={() => onRemove(symbol)}
                aria-label={`Remove ${symbol} from watchlist`}
                title={`Remove ${symbol}`}
              >
                ×
              </button>
            </div>
          );
        })}

        {symbols.length === 0 ? (
          <div className="watch-empty">
            Watchlist is empty. Use <kbd>⌘K</kbd> to find a crypto pair.
          </div>
        ) : null}
      </div>

      <button
        className="watch-add"
        onClick={onAdd}
        disabled={!canAdd}
        title={canAdd ? "Search for a crypto pair to add" : "Watchlist limit is 12 pairs"}
      >
        <span aria-hidden="true">{canAdd ? "＋" : "×"}</span>{" "}
        {canAdd ? "Add crypto pair" : "Watchlist full · 12"}
      </button>

      <div className="watch-foot">
        <span
          className={`feed-dot ${quotes.error ? "is-error" : liveCount > 0 ? "is-live" : ""}`}
          aria-hidden="true"
        />
        <span
          title={
            quotes.error
              ? quotes.error
              : `Live streams: ${liveCount}/${symbols.length} · last quote batch ${quotes.retrievedAt ?? "none"}`
          }
        >
          {quotes.error
            ? "Quote feed unavailable"
            : liveCount > 0
              ? `Live · ${liveCount}/${symbols.length} streams`
              : quotes.loading
                ? "Syncing quotes…"
                : quotes.retrievedAt
                  ? `Quotes · ${new Date(quotes.retrievedAt).toISOString().slice(11, 16)}Z`
                  : "No quotes yet"}
        </span>
      </div>

      {onResizeStart ? (
        <div
          className="layout-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize watchlist"
          tabIndex={0}
          title="Drag or use arrow keys to resize"
          onPointerDown={onResizeStart}
          onKeyDown={onResizeKeyDown}
        />
      ) : null}
    </aside>
  );
}
