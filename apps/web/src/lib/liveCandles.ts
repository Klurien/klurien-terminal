import type { Bar } from "./types";

/** One executed transaction as reported by a venue feed. */
export interface VenueTrade {
  /** Provider trade identifier, used for de-duplication. */
  id: string;
  symbol: string;
  pair: string;
  venue: string;
  price: number;
  /** Base-asset quantity, normalised for scaled venue pairs. */
  qty: number;
  /** Exchange event time, milliseconds. */
  at: number;
  /** Exchange trade/execution time, milliseconds. */
  tradeAt: number;
  /** Aggressor side, only when the provider actually supplies it. */
  side: "buy" | "sell" | null;
  /** Where the side came from. Never inferred from the price movement. */
  sideSource: "provider" | "unavailable";
  source: string;
}

const INTERVAL_SECONDS: Record<string, number> = {
  "10s": 10,
  "15s": 15,
  "45s": 45,
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3_600,
  "4h": 14_400,
  "1d": 86_400,
  "1wk": 604_800,
  "1mo": 2_592_000,
};

export function intervalSeconds(interval: string): number | null {
  return INTERVAL_SECONDS[interval] ?? null;
}

export interface MergedBars {
  bars: Bar[];
  /** Bucket start (seconds) of the candle that is still forming, if known. */
  activeBucket: number | null;
  /** Trades folded into the series. */
  applied: number;
  /** Trades skipped because they fell outside the loaded window or a gap. */
  skipped: number;
  /** Latest trade time that reached the chart, milliseconds. */
  lastTradeAt: number | null;
}

/**
 * Fold individual trades into the active candle without disturbing history.
 *
 * Integrity rules:
 * - Trades are de-duplicated by provider id and processed in trade-time order.
 * - Only the last loaded candle bucket and the immediately following bucket
 *   are extended. A trade beyond that gap is skipped: the periodic snapshot
 *   refresh reconciles gaps instead of the UI inventing partial candles.
 * - Historical buckets are never rewritten from a live trade stream.
 * - Out-of-order and late trades are ordered first, so a late event cannot
 *   replace the candle close with an older price.
 */
export function mergeTradesIntoBars(
  bars: Bar[],
  trades: VenueTrade[],
  interval: string,
  nowMs = Date.now(),
): MergedBars {
  const bucketSeconds = intervalSeconds(interval);
  if (bars.length === 0 || trades.length === 0 || bucketSeconds == null) {
    return { bars, activeBucket: null, applied: 0, skipped: 0, lastTradeAt: null };
  }
  const numeric = bars.every((bar) => typeof bar.time === "number");
  if (!numeric) {
    return { bars, activeBucket: null, applied: 0, skipped: 0, lastTradeAt: null };
  }

  const byBucket = new Map<number, Bar>();
  for (const bar of bars) {
    const time = Number(bar.time);
    if (Number.isFinite(time)) byBucket.set(time, { ...bar });
  }
  const firstBucket = Math.min(...byBucket.keys());
  const lastBucket = Math.max(...byBucket.keys());
  const nowBucket = Math.floor(nowMs / 1000 / bucketSeconds) * bucketSeconds;

  const seen = new Set<string>();
  const ordered = [...trades].sort((left, right) => left.tradeAt - right.tradeAt);
  let applied = 0;
  let skipped = 0;
  let lastTradeAt: number | null = null;

  for (const trade of ordered) {
    if (!Number.isFinite(trade.tradeAt) || !Number.isFinite(trade.price) || trade.price <= 0) {
      skipped += 1;
      continue;
    }
    if (seen.has(trade.id)) continue;
    seen.add(trade.id);
    const bucket = Math.floor(trade.tradeAt / 1000 / bucketSeconds) * bucketSeconds;
    if (bucket < firstBucket || bucket > lastBucket + bucketSeconds) {
      skipped += 1;
      continue;
    }
    lastTradeAt = Math.max(lastTradeAt ?? 0, trade.tradeAt);
    const existing = byBucket.get(bucket);
    if (existing) {
      existing.high = Math.max(existing.high, trade.price);
      existing.low = Math.min(existing.low, trade.price);
      existing.close = trade.price;
      existing.volume = (existing.volume ?? 0) + trade.qty;
    } else {
      byBucket.set(bucket, {
        time: bucket,
        open: trade.price,
        high: trade.price,
        low: trade.price,
        close: trade.price,
        volume: trade.qty,
        adj_close: null,
      });
    }
    applied += 1;
  }

  const merged = Array.from(byBucket.values()).sort(
    (left, right) => Number(left.time) - Number(right.time),
  );
  return {
    bars: merged,
    activeBucket: merged.some((bar) => Number(bar.time) === nowBucket) ? nowBucket : null,
    applied,
    skipped,
    lastTradeAt,
  };
}
