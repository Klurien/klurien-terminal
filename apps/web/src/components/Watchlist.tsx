"use client";

import { assetTone, formatPct, formatPrice } from "@/lib/format";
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
}: WatchlistProps) {
  const now = useNow(5_000);
  return (
    <aside className="watchlist panel" aria-label="Watchlist">
      <div className="panel-head">
        <div>
          <span className="panel-kicker">CRYPTO SPOT</span>
          <h2 className="panel-title">Watchlist</h2>
        </div>
        <span className="panel-count">{String(symbols.length).padStart(2, "0")}</span>
      </div>

      <div className="watchlist-columns" aria-hidden="true">
        <span>INSTRUMENT</span>
        <span>LAST</span>
        <span>CHG%</span>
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
          const change =
            ws && quote?.data.previous_close
              ? (ws.price / quote.data.previous_close - 1) * 100
              : (quote?.data.change_pct ?? null);
          const tone = change == null ? "" : change >= 0 ? "value-up" : "value-down";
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
                    {ws ? (
                      <em className="watch-ws" title="Binance WebSocket trade price">
                        WS
                      </em>
                    ) : null}
                  </span>
                  <span className="watch-name">
                    {quote?.meta.instrument.name ?? (ws ? "BINANCE WS" : error ? "NO QUOTE" : "—")}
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
        {canAdd ? "ADD CRYPTO PAIR" : "WATCHLIST FULL · 12"}
      </button>

      <div className="watch-foot">
        <span className={`feed-dot ${quotes.error ? "is-error" : ""}`} aria-hidden="true" />
        {quotes.error
          ? "QUOTE FEED UNAVAILABLE"
          : quotes.loading
            ? "SYNCING QUOTES"
            : quotes.retrievedAt
              ? `SNAPSHOT ${new Date(quotes.retrievedAt).toISOString().slice(11, 16)}Z`
              : "NO SNAPSHOT"}
      </div>
    </aside>
  );
}
