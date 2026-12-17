"use client";

import { formatPct, formatPrice } from "@/lib/format";
import type { QuoteEnvelope } from "@/lib/types";

interface MarketTapeProps {
  symbols: string[];
  quotes: Record<string, QuoteEnvelope>;
  selected: string;
  onSelect: (symbol: string) => void;
}

export default function MarketTape({
  symbols,
  quotes,
  selected,
  onSelect,
}: MarketTapeProps) {
  return (
    <div className="market-tape" aria-label="Crypto tape">
      <span className="tape-title">CRYPTO</span>
      <div className="tape-items">
        {symbols.map((symbol) => {
          const quote = quotes[symbol.toUpperCase()];
          const change = quote?.data.change_pct ?? null;
          const tone = change == null ? "" : change >= 0 ? "value-up" : "value-down";
          return (
            <button
              key={symbol}
              className={`tape-item ${selected === symbol ? "is-active" : ""}`}
              onClick={() => onSelect(symbol)}
              title={`Focus ${symbol}`}
            >
              <span className="tape-symbol">{symbol}</span>
              <span className={`tape-price ${tone}`}>
                {quote ? formatPrice(quote.data.price, quote.meta.units) : "…"}
              </span>
              <span className={`tape-change ${tone}`}>
                {quote ? formatPct(change) : "…"}
              </span>
            </button>
          );
        })}
      </div>
      <div className="tape-session is-open" title="Crypto trades continuously">
        <span className="tape-session-dot" aria-hidden="true" />
        24 / 7
      </div>
    </div>
  );
}
