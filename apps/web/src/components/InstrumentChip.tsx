"use client";

import { DATA_STATUS_LABEL, describeStatus, quoteStatus } from "@/lib/dataStatus";
import { formatPct, formatPrice } from "@/lib/format";
import {
  tickerSourceLabel,
  useNow,
  type RealtimeStatus,
  type RealtimeTicker,
} from "@/lib/hooks";
import type { QuoteEnvelope, QuoteError } from "@/lib/types";

interface InstrumentChipProps {
  symbol: string;
  quote?: QuoteEnvelope | null;
  realtime?: RealtimeTicker | null;
  realtimeStatus?: RealtimeStatus;
  quoteError?: QuoteError | null;
  onOpen: () => void;
}

/**
 * Live context for the active pair in the workspace tab strip. Every
 * workspace carries the same instrument, price, 24h change and honest status,
 * so a user never has to guess which market the page is describing.
 */
export default function InstrumentChip({
  symbol,
  quote = null,
  realtime = null,
  realtimeStatus = "idle",
  quoteError = null,
  onOpen,
}: InstrumentChipProps) {
  const now = useNow(5_000);
  const realtimeCurrent =
    realtime !== null &&
    realtimeStatus === "connected" &&
    (now === 0 || now - realtime.at < 15_000)
      ? realtime
      : null;
  const previousClose = quote?.data.previous_close ?? null;
  const price = realtimeCurrent?.price ?? quote?.data.price ?? null;
  const changePct =
    realtimeCurrent && previousClose
      ? (realtimeCurrent.price / previousClose - 1) * 100
      : realtimeCurrent
        ? (realtimeCurrent.changePct ?? quote?.data.change_pct ?? null)
        : (quote?.data.change_pct ?? null);
  const info = quoteStatus({
    quote,
    ticker: realtimeCurrent,
    nowMs: now,
    source: realtimeCurrent
      ? `${tickerSourceLabel(realtimeCurrent.source)} WS`
      : quote
        ? quote.meta.provider
        : null,
    error: quoteError ? `${quoteError.code} · ${quoteError.message}` : null,
  });
  const status = info?.status ?? "unavailable";
  const up = (changePct ?? 0) >= 0;
  const title = info
    ? `${describeStatus(info)}\nClick to open the trading chart.`
    : quoteError
      ? `Quote error: ${quoteError.message}\nClick to open the trading chart.`
      : "Waiting for the first quote.\nClick to open the trading chart.";

  return (
    <button
      type="button"
      className="workspace-instrument"
      onClick={onOpen}
      title={title}
      aria-label={`${symbol} ${price != null ? formatPrice(price, "price") : "no price"} ${
        changePct != null ? formatPct(changePct) : ""
      } ${info ? DATA_STATUS_LABEL[status] : "no quote"}. Open trading chart.`}
    >
      <span className={`workspace-instrument-dot is-${status}`} aria-hidden="true" />
      <span className="workspace-instrument-symbol">{symbol}</span>
      <span className="workspace-instrument-price">
        {price != null ? formatPrice(price, "price") : "—"}
      </span>
      {changePct != null ? (
        <span
          className={`workspace-instrument-change ${up ? "value-up" : "value-down"}`}
        >
          {formatPct(changePct)}
        </span>
      ) : null}
      <span className={`workspace-instrument-status is-${status}`}>
        {info ? DATA_STATUS_LABEL[status] : "UNPRICED"}
      </span>
    </button>
  );
}
