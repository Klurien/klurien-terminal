import { barEpoch } from "./chartConfig";
import { buildChartTimeline } from "./chartTimeline";
import { intervalSeconds } from "./liveCandles";
import type {
  ProviderFreshness,
  ProviderHealth,
  ProvenanceMeta,
  QuoteEnvelope,
} from "./types";

/** Minimal shape of the venue WebSocket ticker used for status derivation. */
export interface TickerLike {
  at: number;
  price: number;
  changePct?: number | null;
}

/**
 * One vocabulary for every data surface in the terminal.
 *
 * - live        fresh data inside the provider's expected latency
 * - delayed     real data, published later than real time
 * - stale       last observation is older than the instrument's tolerance
 * - degraded    data is available but a provider or refresh failed
 * - unavailable no usable observation
 * - replay      historical/replayed dataset, not a live observation
 */
export type DataStatus = "live" | "delayed" | "stale" | "degraded" | "unavailable" | "replay";

export const DATA_STATUS_LABEL: Record<DataStatus, string> = {
  live: "LIVE",
  delayed: "DELAYED",
  stale: "STALE",
  degraded: "DEGRADED",
  unavailable: "UNAVAILABLE",
  replay: "REPLAY",
};

export interface DataStatusInfo {
  status: DataStatus;
  label: string;
  provider: string | null;
  /** When the observation was produced, ISO 8601. */
  updatedAt: string | null;
  ageSeconds: number | null;
  latencyMs: number | null;
  /** Missing buckets on the time axis, when the series can be measured. */
  missingSlots: number | null;
  /** Historical coverage, e.g. "2026-12-21 → 2026-12-22". */
  coverage: string | null;
  /** Providers tried in order when a fallback produced this data. */
  fallback: string | null;
  error: string | null;
  recovery: string | null;
  note: string | null;
}

const SEVERITY: Record<DataStatus, number> = {
  live: 0,
  replay: 1,
  delayed: 2,
  stale: 3,
  degraded: 4,
  unavailable: 5,
};

export function worstStatus(infos: Array<DataStatusInfo | null>): DataStatus | null {
  let worst: DataStatus | null = null;
  for (const info of infos) {
    if (!info) continue;
    if (worst == null || SEVERITY[info.status] > SEVERITY[worst]) worst = info.status;
  }
  return worst;
}

export function formatAge(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const value = Math.max(0, Math.round(seconds));
  if (value < 90) return `${value}s`;
  if (value < 5_400) return `${Math.round(value / 60)}m`;
  if (value < 172_800) return `${Math.round(value / 3_600)}h`;
  return `${Math.round(value / 86_400)}d`;
}

function isoAt(value: string | number | null | undefined): string | null {
  if (value == null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return new Date(value).toISOString();
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
}

function ageOf(value: string | number | null | undefined, nowMs: number): number | null {
  if (value == null || nowMs <= 0) return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, (nowMs - ms) / 1000);
}

function delayStatus(delay: string | null | undefined): DataStatus | null {
  const value = (delay ?? "").toLowerCase();
  if (!value) return null;
  if (value.includes("realtime") || value === "live") return "live";
  if (value.includes("delay") || value.includes("end_of_day") || value.includes("eod")) {
    return "delayed";
  }
  // Public feeds without an SLA are timely but not execution-grade quotes.
  if (value.includes("public") || value.includes("no_sla")) return "delayed";
  return null;
}

export function shortProvider(provider: string | null | undefined): string {
  if (!provider) return "";
  const value = provider.toLowerCase();
  if (value.includes("binance")) return "Binance";
  if (value.includes("coinbase")) return "Coinbase";
  if (value.includes("kraken")) return "Kraken";
  if (value.includes("hyperliquid")) return "Hyperliquid";
  if (value.includes("coingecko")) return "CoinGecko";
  if (value.includes("cnbc")) return "CNBC";
  if (value.includes("yahoo")) return "Yahoo";
  if (value.includes("nasdaq")) return "Nasdaq";
  if (value.includes("sec")) return "SEC EDGAR";
  return provider.replace(/\s*\(.*$/, "").split(/[·,]/)[0].trim().slice(0, 22);
}

export function describeStatus(info: DataStatusInfo | null): string {
  if (!info) return "Waiting for the first observation.";
  const lines: string[] = [`Status: ${info.label}`];
  if (info.provider) lines.push(`Provider: ${info.provider}`);
  if (info.updatedAt) {
    lines.push(
      `Updated: ${info.updatedAt}${info.ageSeconds != null ? ` (${formatAge(info.ageSeconds)} ago)` : ""}`,
    );
  }
  if (info.latencyMs != null) lines.push(`Provider latency: ${Math.round(info.latencyMs)} ms`);
  if (info.missingSlots != null) {
    lines.push(
      info.missingSlots === 0
        ? "Missing intervals: none"
        : `Missing intervals: ${info.missingSlots} empty slots on the time axis`,
    );
  }
  if (info.coverage) lines.push(`Coverage: ${info.coverage}`);
  if (info.fallback) lines.push(`Provider chain: ${info.fallback}`);
  if (info.error) lines.push(`Error: ${info.error}`);
  if (info.recovery) lines.push(`Recovery: ${info.recovery}`);
  if (info.note) lines.push(info.note);
  return lines.join("\n");
}

function statusInfo(
  status: DataStatus,
  patch: Partial<Omit<DataStatusInfo, "status" | "label">> = {},
): DataStatusInfo {
  return {
    status,
    label: DATA_STATUS_LABEL[status],
    provider: null,
    updatedAt: null,
    ageSeconds: null,
    latencyMs: null,
    missingSlots: null,
    coverage: null,
    fallback: null,
    error: null,
    recovery: null,
    note: null,
    ...patch,
  };
}

/* --------------------------------------------------------------- instrument */

interface QuoteStatusInput {
  quote?: QuoteEnvelope | null;
  ticker?: TickerLike | null;
  nowMs: number;
  error?: string | null;
  source?: string | null;
}

export function quoteStatus({
  quote,
  ticker,
  nowMs,
  error = null,
  source = null,
}: QuoteStatusInput): DataStatusInfo | null {
  const tickerFresh =
    ticker != null && (nowMs === 0 || nowMs - ticker.at < 15_000);
  if (ticker && tickerFresh) {
    return statusInfo("live", {
      provider: source ?? "venue stream",
      updatedAt: isoAt(ticker.at),
      ageSeconds: ageOf(ticker.at, nowMs),
      note: "WebSocket trade stream · executed prints",
    });
  }
  if (quote) {
    const provider = quote.meta.provider_name ?? quote.meta.provider;
    const updatedAt = quote.meta.market_time ?? quote.meta.retrieved_at;
    const age = ageOf(updatedAt, nowMs);
    let status = delayStatus(quote.meta.delay) ?? "delayed";
    if (age != null && age > 900) status = "stale";
    if (error) status = "degraded";
    return statusInfo(status, {
      provider,
      updatedAt: isoAt(updatedAt),
      ageSeconds: age,
      fallback: source && !provider.toLowerCase().includes(source.toLowerCase()) ? source : null,
      error,
      recovery:
        status === "degraded" && quote.data.price != null
          ? "Serving the last good quote while the provider recovers."
          : null,
      note: `Quote delay policy: ${quote.meta.delay}`,
    });
  }
  if (error) {
    return statusInfo("unavailable", { error, recovery: "No cached quote for this instrument." });
  }
  return null;
}

export function barsStatus(
  bars: {
    envelope: { data: { bars: unknown[] }; meta: ProvenanceMeta } | null;
    error: string | null;
    refreshing: boolean;
    loading: boolean;
    attempts?: string[];
  },
  interval: string,
  nowMs: number,
): DataStatusInfo | null {
  if (!bars.envelope) {
    if (bars.error) {
      return statusInfo("unavailable", {
        error: bars.error,
        fallback: bars.attempts && bars.attempts.length > 0 ? bars.attempts.join(" → ") : null,
      });
    }
    return null;
  }
  const meta = bars.envelope.meta;
  const rows = bars.envelope.data.bars as Parameters<typeof buildChartTimeline>[0];
  const seconds = intervalSeconds(interval);
  const last = rows[rows.length - 1];
  const lastEpoch = last ? barEpoch(last.time) : null;
  const candleAge =
    lastEpoch != null && nowMs > 0 ? Math.max(0, nowMs / 1000 - lastEpoch) : null;
  let status = delayStatus(meta.delay) ?? "live";
  if (candleAge != null && seconds != null && candleAge > seconds * 2) status = "stale";
  if (meta.delay === "end_of_day") status = "delayed";
  if (bars.error) status = "degraded";

  const timeline = buildChartTimeline(rows, interval);
  const attempts = bars.attempts ?? [];
  return statusInfo(status, {
    provider: meta.provider_name ?? meta.provider,
    updatedAt: isoAt(meta.served_at ?? meta.retrieved_at),
    ageSeconds: ageOf(meta.served_at ?? meta.retrieved_at, nowMs),
    missingSlots: timeline.gapExpansionCapped ? null : timeline.gapCount,
    coverage:
      meta.observation_start && meta.observation_end
        ? `${meta.observation_start} → ${meta.observation_end}`
        : null,
    fallback: attempts.length > 1 ? attempts.join(" → ") : null,
    error: bars.error,
    recovery: bars.error
      ? bars.refreshing
        ? "Refreshing in the background; the last good series stays visible."
        : "Retrying on the next refresh."
      : null,
    note: `Delay policy: ${meta.delay} · quality ${meta.quality.status}`,
  });
}

export function metaStatus(
  meta: ProvenanceMeta | null,
  error: string | null,
): DataStatusInfo | null {
  if (!meta) {
    return error ? statusInfo("unavailable", { error }) : null;
  }
  let status = delayStatus(meta.delay) ?? "live";
  if (error) status = "degraded";
  return statusInfo(status, {
    provider: meta.provider_name ?? meta.provider,
    updatedAt: isoAt(meta.served_at ?? meta.retrieved_at),
    error,
    coverage:
      meta.observation_start && meta.observation_end
        ? `${meta.observation_start} → ${meta.observation_end}`
        : null,
    note: `Delay policy: ${meta.delay}`,
  });
}

/* ------------------------------------------------------------- provider health */

export function healthProviderStatus(
  health: ProviderHealth,
  freshness?: ProviderFreshness,
): DataStatusInfo {
  let status: DataStatus;
  const freshStatus = freshness?.status;
  if (freshStatus === "fresh") {
    status = health.status === "ok" ? "live" : "degraded";
  } else if (freshStatus === "stale") {
    status = "stale";
  } else if (freshStatus === "unknown") {
    status = health.status === "ok" ? "degraded" : "unavailable";
  } else {
    status =
      health.status === "ok"
        ? "live"
        : health.status === "degraded"
          ? "degraded"
          : "unavailable";
  }
  const lastSuccess = freshness?.last_success_at ?? null;
  const lastAttempt = freshness?.last_attempt_at ?? null;
  const lastAttemptStatus = freshness?.last_attempt_status ?? null;
  return statusInfo(status, {
    provider: health.provider,
    updatedAt: isoAt(lastSuccess ?? health.checked_at),
    ageSeconds: freshness?.age_s ?? null,
    latencyMs: freshness?.latency_ms ?? health.latency_ms,
    error: freshness?.last_error_code
      ? `${freshness.last_error_code}${health.detail ? ` · ${health.detail}` : ""}`
      : health.detail,
    recovery:
      lastAttempt && lastAttemptStatus === "error"
        ? lastSuccess
          ? `Last attempt ${lastAttempt} failed; serving data from ${lastSuccess}.`
          : `Last attempt ${lastAttempt} failed; no successful fetch recorded.`
        : lastAttempt
          ? `Last attempt ${lastAttempt} (${lastAttemptStatus ?? "unknown"}).`
          : "No fetch recorded yet.",
    note: freshness?.stale_after_s
      ? `Stale after ${Math.round(freshness.stale_after_s / 60)} minutes without a successful fetch.`
      : null,
  });
}
