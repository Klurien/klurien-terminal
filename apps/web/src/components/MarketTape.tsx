"use client";

import { formatPct, formatPrice } from "@/lib/format";
import { useNow, type RealtimeTicker } from "@/lib/hooks";
import type { QuoteEnvelope } from "@/lib/types";

interface MarketTapeProps {
  symbols: string[];
  quotes: Record<string, QuoteEnvelope>;
  realtime: Record<string, RealtimeTicker>;
  selected: string;
  onSelect: (symbol: string) => void;
}

export default function MarketTape({
  symbols,
  quotes,
  realtime,
  selected,
  onSelect,
}: MarketTapeProps) {
  const now = useNow(5_000);
  return (
    <div className="market-tape" aria-label="Crypto tape">
      <span className="tape-title">Crypto</span>
      <div className="tape-items">
        {symbols.map((symbol) => {
          const key = symbol.toUpperCase();
          const quote = quotes[key];
          const ticker = realtime[key];
          const ws = ticker && (now === 0 || now - ticker.at < 15_000) ? ticker : null;
          const price = ws?.price ?? quote?.data.price ?? null;
          const change = ws?.changePct ?? quote?.data.change_pct ?? null;
          const tone = change == null ? "" : change >= 0 ? "value-up" : "value-down";
          return (
            <button
              key={symbol}
              className={`tape-item ${selected === symbol ? "is-active" : ""}`}
              onClick={() => onSelect(symbol)}
              title={`Focus ${symbol}`}
            >
              <span className="tape-symbol">{symbol.replace("-USD", "")}</span>
              <span className={`tape-price ${ws ? "is-ws" : tone}`}>
                {price != null ? formatPrice(price, quote?.meta.units ?? "price") : "…"}
              </span>
              <span className={`tape-change ${tone}`}>
                {change != null ? formatPct(change) : ws ? "" : "…"}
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
