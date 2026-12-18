import type { AssetClass, InstrumentRef } from "./types";

const NUMBER_FORMATTER_CACHE = new Map<string, Intl.NumberFormat>();

function numberFormatter(min: number, max: number): Intl.NumberFormat {
  const key = `${min}:${max}`;
  let formatter = NUMBER_FORMATTER_CACHE.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: min,
      maximumFractionDigits: max,
    });
    NUMBER_FORMATTER_CACHE.set(key, formatter);
  }
  return formatter;
}

export function pricePrecision(units: string | undefined, value?: number | null): number {
  if (units === "exchange_rate") return 4;
  if (units === "percent") return 3;
  if (units === "index_points") return 2;
  if (value == null) return 2;
  const magnitude = Math.abs(value);
  if (magnitude === 0) return 2;
  if (magnitude < 0.000001) return 8;
  if (magnitude < 0.0001) return 7;
  if (magnitude < 0.01) return 6;
  if (magnitude < 1) return 4;
  if (magnitude < 10) return 3;
  return 2;
}

export function formatPrice(value: number | null | undefined, units?: string): string {
  if (value == null || Number.isNaN(value)) return "—";
  const precision = pricePrecision(units, value);
  return numberFormatter(precision, precision).format(value);
}

export function formatSigned(value: number | null | undefined, units?: string): string {
  if (value == null || Number.isNaN(value)) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${formatPrice(value, units)}`;
}

export function formatPct(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${numberFormatter(2, 2).format(value)}%`;
}

export function formatCompact(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) return "—";
  if (Math.abs(value) >= 1_000_000_000) return `${numberFormatter(2, 2).format(value / 1_000_000_000)}B`;
  if (Math.abs(value) >= 1_000_000) return `${numberFormatter(2, 2).format(value / 1_000_000)}M`;
  if (Math.abs(value) >= 1_000) return `${numberFormatter(1, 1).format(value / 1_000)}K`;
  return numberFormatter(0, 0).format(value);
}

export function formatUtc(iso: string | null | undefined, includeTime = true): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const base = date.toISOString().slice(0, 10);
  if (!includeTime) return base;
  return `${date.toISOString().slice(0, 19).replace("T", " ")}Z`;
}

export function formatDateOnly(iso: string | null | undefined): string {
  return formatUtc(iso, false);
}

export function relativeAge(iso: string | null | undefined): string {
  if (!iso) return "—";
  const timestamp = new Date(iso).getTime();
  if (Number.isNaN(timestamp)) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

export function assetLabel(assetClass: AssetClass | string | null | undefined): string {
  switch (assetClass) {
    case "equity":
      return "EQUITY";
    case "etf":
      return "ETF";
    case "index":
      return "INDEX";
    case "fx":
      return "FX";
    case "commodity":
      return "COMMODITY";
    case "crypto":
      return "CRYPTO";
    case "fixed_income":
      return "FIXED INCOME";
    case "derivative":
      return "DERIVATIVE";
    default:
      return "INSTRUMENT";
  }
}

export function assetTone(assetClass: AssetClass | string | null | undefined): string {
  switch (assetClass) {
    case "equity":
      return "tone-equity";
    case "etf":
      return "tone-etf";
    case "index":
      return "tone-index";
    case "fx":
      return "tone-fx";
    case "commodity":
      return "tone-commodity";
    case "crypto":
      return "tone-crypto";
    case "fixed_income":
      return "tone-fi";
    case "derivative":
      return "tone-deriv";
    default:
      return "tone-default";
  }
}

export function delayLabel(delay: string | undefined): string {
  switch (delay) {
    case "end_of_day":
      return "END OF DAY";
    case "delayed":
      return "DELAYED";
    case "delayed_or_realtime_unverified":
      return "DELAYED / UNVERIFIED";
    case "near_realtime_public":
      return "PUBLIC FEED";
    case "indicative_delayed":
      return "INDICATIVE / DELAYED";
    default:
      return (delay ?? "UNKNOWN").replaceAll("_", " ").toUpperCase();
  }
}

export function cacheLabel(cache: string | undefined): string {
  switch (cache) {
    case "miss":
      return "FRESH FETCH";
    case "db_hit":
      return "DB CACHE";
    case "cache_hit":
      return "QUOTE CACHE";
    case "unchanged":
      return "UNCHANGED";
    default:
      return (cache ?? "UNKNOWN").toUpperCase();
  }
}

export function instrumentName(instrument: InstrumentRef | undefined, fallback: string): string {
  return instrument?.name || fallback;
}
