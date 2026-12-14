"use client";

import { formatPct, formatPrice } from "@/lib/format";
import { useClock } from "@/lib/hooks";
import type { QuoteEnvelope } from "@/lib/types";

interface MarketTapeProps {
  symbols: string[];
  quotes: Record<string, QuoteEnvelope>;
  selected: string;
  onSelect: (symbol: string) => void;
}

function usEquitySession(now: Date): { label: string; tone: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const weekday = get("weekday");
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  const minutes = hour * 60 + minute;
  if (weekday === "Sat" || weekday === "Sun") return { label: "CLOSED", tone: "is-closed" };
  if (minutes < 4 * 60) return { label: "CLOSED", tone: "is-closed" };
  if (minutes < 9 * 60 + 30) return { label: "PRE", tone: "is-pre" };
  if (minutes < 16 * 60) return { label: "OPEN", tone: "is-open" };
  if (minutes < 20 * 60) return { label: "AFTER", tone: "is-after" };
  return { label: "CLOSED", tone: "is-closed" };
}

export default function MarketTape({
  symbols,
  quotes,
  selected,
  onSelect,
}: MarketTapeProps) {
  const now = useClock();
  // The clock is null during the server render: never evaluate the current
  // time in render, or Next.js flags it as an unstable prerender value.
  const session = now ? usEquitySession(now) : null;

  return (
    <div className="market-tape" aria-label="Market tape">
      <span className="tape-title">TAPE</span>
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
      <div
        className={`tape-session ${session ? session.tone : "is-closed"}`}
        title="US cash equities session, America/New_York"
      >
        <span className="tape-session-dot" aria-hidden="true" />
        US EQUITIES · {session ? session.label : "SYNC"}
      </div>
    </div>
  );
}
