import type { Bar } from "./types";

export type ChartMode = "candles" | "ohlc" | "line" | "area" | "heikin";
export type ChartTimezone = "utc" | "local" | "newyork";

export type ChartTool = "cursor" | "hline" | "trend" | "rect";

export interface ChartPoint {
  time: Bar["time"];
  price: number;
}

export interface ChartDrawing {
  id: string;
  type: "hline" | "trend" | "rect";
  points: ChartPoint[];
}

/**
 * A locally sketched trade, never an order. Levels are prices; notional is the
 * position size in quote currency used for the risk estimate. It is persisted
 * per symbol and has no path to execution.
 */
export interface TradePlan {
  side: "long" | "short";
  entry: number | null;
  stop: number | null;
  target: number | null;
  notional: number | null;
}

export const EMPTY_TRADE_PLAN: TradePlan = {
  side: "long",
  entry: null,
  stop: null,
  target: null,
  notional: null,
};

/** Venue-reported position levels, used to mark the live trade on the chart. */
export interface ChartPositionLevel {
  coin: string;
  szi: string;
  entryPx: string | null;
  liquidationPx: string | null;
}

export interface TradePlanStats {
  riskPerUnit: number | null;
  rewardPerUnit: number | null;
  riskUsd: number | null;
  rewardUsd: number | null;
  ratio: number | null;
  stopPct: number | null;
  targetPct: number | null;
  quantity: number | null;
  valid: boolean;
}

/** Plan arithmetic only: distances and ratios, never a PnL promise. */
export function tradePlanStats(plan: TradePlan): TradePlanStats {
  const { entry, stop, target, notional } = plan;
  const empty: TradePlanStats = {
    riskPerUnit: null,
    rewardPerUnit: null,
    riskUsd: null,
    rewardUsd: null,
    ratio: null,
    stopPct: null,
    targetPct: null,
    quantity: null,
    valid: false,
  };
  if (entry == null || entry <= 0) return empty;
  const riskPerUnit = stop != null ? Math.abs(entry - stop) : null;
  const rewardPerUnit = target != null ? Math.abs(target - entry) : null;
  const quantity = notional != null && notional > 0 ? notional / entry : null;
  const riskUsd = riskPerUnit != null && quantity != null ? riskPerUnit * quantity : null;
  const rewardUsd = rewardPerUnit != null && quantity != null ? rewardPerUnit * quantity : null;
  const ratio =
    riskPerUnit != null && riskPerUnit > 0 && rewardPerUnit != null
      ? rewardPerUnit / riskPerUnit
      : null;
  const stopPct = stop != null ? ((stop - entry) / entry) * 100 : null;
  const targetPct = target != null ? ((target - entry) / entry) * 100 : null;
  const valid =
    stop != null &&
    (plan.side === "long" ? stop < entry : stop > entry) &&
    (target == null || (plan.side === "long" ? target > entry : target < entry));
  return {
    riskPerUnit,
    rewardPerUnit,
    riskUsd,
    rewardUsd,
    ratio,
    stopPct,
    targetPct,
    quantity,
    valid,
  };
}

export interface ChartSettings {
  mode: ChartMode;
  rightOffsetPct: number;
  timezone: ChartTimezone;
  showMarkers: boolean;
  /** Optional for settings saved before venue fill markers existed. */
  showExecutions?: boolean;
  showVolume: boolean;
  sma: number;
  ema: number;
  bollinger: boolean;
  vwap: boolean;
  logScale: boolean;
}

export const DEFAULT_CHART_SETTINGS: ChartSettings = {
  mode: "candles",
  rightOffsetPct: 10,
  timezone: "utc",
  showMarkers: true,
  showExecutions: true,
  showVolume: true,
  sma: 0,
  ema: 0,
  bollinger: false,
  vwap: false,
  logScale: false,
};

export const SMA_WINDOWS = [0, 10, 20, 50, 200] as const;
export const EMA_WINDOWS = [0, 9, 21, 50, 200] as const;

export const CHART_MODES: Array<{ id: ChartMode; label: string; hint: string }> = [
  { id: "candles", label: "Candles", hint: "OHLC candlestick" },
  { id: "ohlc", label: "OHLC", hint: "Open-high-low-close bars" },
  { id: "line", label: "Line", hint: "Close price line" },
  { id: "area", label: "Area", hint: "Close price with filled area" },
  { id: "heikin", label: "Heikin-Ashi", hint: "Smoothed HA candles (transformed, not raw OHLC)" },
];

export const CHART_TIMEZONES: Array<{ id: ChartTimezone; label: string }> = [
  { id: "utc", label: "UTC" },
  { id: "local", label: "Local" },
  { id: "newyork", label: "New York" },
];

const TIMEZONE_IDS: Record<ChartTimezone, string> = {
  utc: "UTC",
  local: "UTC",
  newyork: "America/New_York",
};

const TIMEZONE_LABELS: Record<ChartTimezone, string> = {
  utc: "UTC",
  local: "Local",
  newyork: "ET",
};

export function timezoneLabel(timezone: ChartTimezone): string {
  return TIMEZONE_LABELS[timezone];
}

export function isDailyInterval(interval: string): boolean {
  return interval === "1d" || interval === "1wk" || interval === "1mo";
}

/** Epoch seconds for a bar time. Daily bars arrive as calendar dates. */
export function barEpoch(time: Bar["time"]): number | null {
  if (typeof time === "number") return time;
  if (time.length <= 10) {
    const parsed = Date.parse(`${time}T00:00:00Z`);
    return Number.isNaN(parsed) ? null : parsed / 1000;
  }
  const parsed = Date.parse(time);
  return Number.isNaN(parsed) ? null : parsed / 1000;
}

function formatterFor(timezone: ChartTimezone, options: Intl.DateTimeFormatOptions) {
  const zoneId = timezone === "local" ? undefined : TIMEZONE_IDS[timezone];
  return new Intl.DateTimeFormat("en-GB", {
    ...(zoneId ? { timeZone: zoneId } : {}),
    hour12: false,
    ...options,
  });
}

/**
 * Deliberate time semantics:
 * - `utc` is the default and matches the footer diagnostics.
 * - `local` uses the browser zone and is labelled as such.
 * - `newyork` is the venue session zone for US markets and is labelled ET.
 * Exchange timestamps are never replaced by the browser clock; this only
 * controls how an already-known exchange time is displayed.
 */
export function formatChartTime(
  epochSeconds: number,
  timezone: ChartTimezone,
  options: { withSeconds?: boolean; withDate?: boolean; withZone?: boolean } = {},
): string {
  if (!Number.isFinite(epochSeconds)) return "";
  const date = new Date(epochSeconds * 1000);
  const withDate = options.withDate ?? false;
  const withSeconds = options.withSeconds ?? false;
  const parts = formatterFor(timezone, {
    ...(withDate ? { year: "2-digit", month: "2-digit", day: "2-digit" } : {}),
    hour: "2-digit",
    minute: "2-digit",
    ...(withSeconds ? { second: "2-digit" } : {}),
  }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const datePart = withDate ? `${pick("year")}-${pick("month")}-${pick("day")} ` : "";
  const timePart = `${pick("hour")}:${pick("minute")}${withSeconds ? `:${pick("second")}` : ""}`;
  return `${datePart}${timePart}${options.withZone ? ` ${TIMEZONE_LABELS[timezone]}` : ""}`;
}

export function formatChartIso(epochSeconds: number): string {
  return `${new Date(epochSeconds * 1000).toISOString().slice(0, 19)}Z`;
}

export function formatTradeTime(ms: number, timezone: ChartTimezone): string {
  return formatChartTime(ms / 1000, timezone, { withSeconds: true, withZone: false });
}

export function formatTradeTimeMs(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(11, 19)}.${iso.slice(20, 23)}Z`;
}

/** Heikin-Ashi transform. Display only: the raw OHLC series stays intact. */
export function heikinAshi(bars: Bar[]): Bar[] {
  const output: Bar[] = [];
  let previousOpen: number | null = null;
  let previousClose: number | null = null;
  for (const bar of bars) {
    const close: number = (bar.open + bar.high + bar.low + bar.close) / 4;
    const open: number =
      previousOpen == null || previousClose == null
        ? (bar.open + bar.close) / 2
        : (previousOpen + previousClose) / 2;
    const high = Math.max(bar.high, open, close);
    const low = Math.min(bar.low, open, close);
    output.push({
      time: bar.time,
      open,
      high,
      low,
      close,
      volume: bar.volume,
      adj_close: null,
    });
    previousOpen = open;
    previousClose = close;
  }
  return output;
}
