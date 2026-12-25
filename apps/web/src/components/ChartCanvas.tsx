"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import * as echarts from "echarts/core";
import { BarChart, CandlestickChart, CustomChart, LineChart, ScatterChart } from "echarts/charts";
import {
  AxisPointerComponent,
  DataZoomComponent,
  GraphicComponent,
  GridComponent,
  MarkLineComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsCoreOption, EChartsType } from "echarts/core";

import {
  barEpoch,
  formatChartIso,
  formatChartTime,
  formatTradeTimeMs,
  heikinAshi,
  timezoneLabel,
  type ChartDrawing,
  type ChartMode,
  type ChartPoint,
  type ChartPositionLevel,
  type ChartTimezone,
  type ChartTool,
  type TradePlan,
} from "@/lib/chartConfig";
import { formatCompact, formatPrice } from "@/lib/format";
import { useNow } from "@/lib/hooks";
import { intervalSeconds, type VenueTrade } from "@/lib/liveCandles";
import {
  buildChartTimeline,
  slotIndexForEpoch,
  type ChartSlot,
  type ChartTimeline,
} from "@/lib/chartTimeline";
import type { Bar, VenueFill } from "@/lib/types";

echarts.use([
  CandlestickChart,
  BarChart,
  LineChart,
  ScatterChart,
  CustomChart,
  GridComponent,
  TooltipComponent,
  DataZoomComponent,
  AxisPointerComponent,
  MarkLineComponent,
  GraphicComponent,
  CanvasRenderer,
]);

const UP = "#3fb968";
const DOWN = "#f0616d";
const ACCENT = "#f2f2f2";
const TEXT_MUTED = "#949494";
const GRID_LINE = "#232323";
const AXIS_LINE = "#2b2b2b";
const MONO = "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace";

export interface ChartCanvasProps {
  bars: Bar[];
  symbol: string;
  pairLabel?: string;
  precision: number;
  isIntraday: boolean;
  interval: string;
  lastPrice?: number | null;
  lastPriceIsRealtime?: boolean;
  prevClose?: number | null;
  referencePrice?: number | null;
  trades?: VenueTrade[];
  mode?: ChartMode;
  rightOffsetPct?: number;
  timezone?: ChartTimezone;
  showMarkers?: boolean;
  showVolume?: boolean;
  follow?: boolean;
  onFollowChange?: (follow: boolean) => void;
  focusTrade?: VenueTrade | null;
  sma?: number;
  ema?: number;
  bollinger?: boolean;
  vwap?: boolean;
  logScale?: boolean;
  tool?: ChartTool;
  drawings?: ChartDrawing[];
  onAddDrawing?: (drawing: ChartDrawing) => void;
  plan?: TradePlan | null;
  position?: ChartPositionLevel | null;
  executions?: VenueFill[];
  showExecutions?: boolean;
  onMovePlanLevel?: (key: "entry" | "stop" | "target", price: number) => void;
}

type PlanLevelKey = "entry" | "stop" | "target";

interface AxisParam {
  dataIndex?: number;
  seriesType?: string;
  data?: unknown;
}

function priceUnit(precision: number): string | undefined {
  return precision === 4 ? "exchange_rate" : undefined;
}

/* ---------------------------------------------------------- indicators */
function smaValues(values: number[], window: number): Array<number | null> {
  if (window <= 0) return values.map(() => null);
  const output: Array<number | null> = [];
  let sum = 0;
  for (let index = 0; index < values.length; index += 1) {
    sum += values[index];
    if (index >= window) sum -= values[index - window];
    output.push(index >= window - 1 ? sum / window : null);
  }
  return output;
}

function emaValues(values: number[], window: number): Array<number | null> {
  if (window <= 0) return values.map(() => null);
  const multiplier = 2 / (window + 1);
  const output: Array<number | null> = [];
  let previous: number | null = null;
  for (let index = 0; index < values.length; index += 1) {
    if (index < window - 1) {
      output.push(null);
      continue;
    }
    if (previous == null) {
      const seed = values.slice(0, window).reduce((sum, value) => sum + value, 0) / window;
      previous = seed;
      output.push(seed);
      continue;
    }
    previous = (values[index] - previous) * multiplier + previous;
    output.push(previous);
  }
  return output;
}

function bollingerValues(
  values: number[],
  window = 20,
  deviation = 2,
): { middle: Array<number | null>; upper: Array<number | null>; lower: Array<number | null> } {
  const middle = smaValues(values, window);
  const upper: Array<number | null> = [];
  const lower: Array<number | null> = [];
  for (let index = 0; index < values.length; index += 1) {
    const average = middle[index];
    if (average == null) {
      upper.push(null);
      lower.push(null);
      continue;
    }
    const slice = values.slice(index - window + 1, index + 1);
    const variance =
      slice.reduce((sum, value) => sum + (value - average) ** 2, 0) / Math.max(1, window - 1);
    const sigma = Math.sqrt(variance);
    upper.push(average + deviation * sigma);
    lower.push(average - deviation * sigma);
  }
  return { middle, upper, lower };
}

/** Session VWAP: anchored to the UTC day for intraday bars, full series otherwise. */
function vwapValues(bars: Bar[]): Array<number | null> {
  const output: Array<number | null> = [];
  let day = "";
  let cumulativePriceVolume = 0;
  let cumulativeVolume = 0;
  for (const bar of bars) {
    const epoch = barEpoch(bar.time);
    const barDay = epoch == null ? "" : new Date(epoch * 1000).toISOString().slice(0, 10);
    if (barDay !== day) {
      day = barDay;
      cumulativePriceVolume = 0;
      cumulativeVolume = 0;
    }
    const typical = (bar.high + bar.low + bar.close) / 3;
    const volume = bar.volume ?? 0;
    cumulativePriceVolume += typical * volume;
    cumulativeVolume += volume;
    output.push(cumulativeVolume > 0 ? cumulativePriceVolume / cumulativeVolume : null);
  }
  return output;
}

function indexFromPixel(chart: EChartsType, px: number, count: number): number | null {
  if (count === 0) return null;
  const option = chart.getOption();
  const zoom = (option.dataZoom as Array<{ start?: number; end?: number }> | undefined)?.[0];
  const start = Math.max(0, Math.floor(((zoom?.start ?? 0) / 100) * (count - 1)));
  const end = Math.min(count - 1, Math.ceil(((zoom?.end ?? 100) / 100) * (count - 1)));
  let low = start;
  let high = end;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const at = chart.convertToPixel({ xAxisIndex: 0 }, middle);
    if (typeof at === "number" && at < px) low = middle + 1;
    else high = middle;
  }
  return low;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function axisPointerText(params: unknown, labels: string[]): string {
  const raw =
    params != null && typeof params === "object" && "value" in params
      ? (params as { value?: unknown }).value
      : params;
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return labels[Math.round(raw)] ?? "";
  }
  return "";
}

function tradeOf(param: AxisParam): VenueTrade | null {
  const data = param.data as { trade?: VenueTrade } | undefined;
  return data?.trade ?? null;
}

function formatQty(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
  if (value >= 1) return value.toFixed(3);
  if (value >= 0.01) return value.toFixed(4);
  return value.toFixed(6);
}

function usdAmount(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return formatCompact(abs);
  return abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function signedUsd(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}$${usdAmount(value)}`;
}

type ExecutionSide = "buy" | "sell";

interface ExecutionGroup {
  index: number;
  side: ExecutionSide;
  price: number;
  size: number;
  notional: number;
  closedPnl: number;
  fee: number;
  dir: string | null;
  dirs: Set<string>;
  fills: VenueFill[];
}

interface ExecutionSets {
  buys: Array<{ value: [number, number] }>;
  sells: Array<{ value: [number, number] }>;
  byBar: Map<number, ExecutionGroup[]>;
}

const EXECUTION_RENDER_LIMIT = 40;
const NO_EXECUTIONS: VenueFill[] = [];
const NO_EXECUTION_SETS: ExecutionSets = { buys: [], sells: [], byBar: new Map() };

function executionSide(fill: VenueFill): ExecutionSide | null {
  const side = (fill.side ?? "").trim().toUpperCase();
  if (side === "B" || side === "BUY" || side === "LONG") return "buy";
  if (side === "A" || side === "S" || side === "SELL" || side === "SHORT") return "sell";
  const dir = (fill.dir ?? "").trim().toLowerCase();
  if (dir.startsWith("buy") || dir.startsWith("open long") || dir.startsWith("close short")) {
    return "buy";
  }
  if (dir.startsWith("sell") || dir.startsWith("open short") || dir.startsWith("close long")) {
    return "sell";
  }
  return null;
}

/**
 * Aggregate the linked wallet's venue fills onto chart bars. One marker per
 * bar and side keeps heavy scalping readable; the tooltip still reports the
 * fill count, average price, size, realized PnL and fees.
 */
function executionSets(
  executions: VenueFill[],
  timeline: ChartTimeline,
  interval: string,
): ExecutionSets {
  const seconds = intervalSeconds(interval);
  if (seconds == null || executions.length === 0 || timeline.slots.length === 0) {
    return { buys: [], sells: [], byBar: new Map() };
  }
  const grouped = new Map<string, ExecutionGroup>();
  const flat: ExecutionGroup[] = [];
  for (const fill of executions) {
    const px = Number(fill.px);
    const sz = Number(fill.sz);
    const time = Number(fill.time);
    if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(sz) || sz <= 0 || !Number.isFinite(time)) {
      continue;
    }
    const side = executionSide(fill);
    if (!side) continue;
    const index = slotIndexForEpoch(timeline, time / 1000);
    if (index == null || !timeline.slots[index]?.bar) continue;
    const closedPnl = Number(fill.closedPnl);
    const fee = Number(fill.fee);
    const dir = fill.dir?.trim() ?? "";
    const key = `${index}:${side}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.notional += px * sz;
      existing.size += sz;
      existing.price = existing.notional / existing.size;
      existing.closedPnl += Number.isFinite(closedPnl) ? closedPnl : 0;
      existing.fee += Number.isFinite(fee) ? fee : 0;
      existing.fills.push(fill);
      existing.dirs.add(dir);
      continue;
    }
    const group: ExecutionGroup = {
      index,
      side,
      price: px,
      size: sz,
      notional: px * sz,
      closedPnl: Number.isFinite(closedPnl) ? closedPnl : 0,
      fee: Number.isFinite(fee) ? fee : 0,
      dir: null,
      dirs: new Set([dir]),
      fills: [fill],
    };
    grouped.set(key, group);
    flat.push(group);
  }
  flat.sort((left, right) => left.index - right.index);
  const byBar = new Map<number, ExecutionGroup[]>();
  for (const group of flat) {
    group.dir = group.dirs.size === 1 ? [...group.dirs][0] || null : null;
    const list = byBar.get(group.index) ?? [];
    list.push(group);
    byBar.set(group.index, list);
  }
  const recent = flat.slice(-EXECUTION_RENDER_LIMIT);
  return {
    buys: recent
      .filter((group) => group.side === "buy")
      .map((group) => ({ value: [group.index, group.price] as [number, number] })),
    sells: recent
      .filter((group) => group.side === "sell")
      .map((group) => ({ value: [group.index, group.price] as [number, number] })),
    byBar,
  };
}

function barLabel(bar: Bar, timezone: ChartTimezone, interval: string): string {
  const epoch = barEpoch(bar.time);
  if (epoch == null) return String(bar.time);
  const seconds = intervalSeconds(interval);
  const daily = seconds != null && seconds >= 86_400;
  return formatChartTime(epoch, timezone, {
    withDate: daily,
    withSeconds: seconds != null && seconds < 60,
    withZone: true,
  });
}

function tooltipFor(
  params: unknown,
  timeline: ChartTimeline,
  symbol: string,
  pairLabel: string | undefined,
  precision: number,
  timezone: ChartTimezone,
  interval: string,
  executionsByBar: Map<number, ExecutionGroup[]>,
): string {
  const list = Array.isArray(params) ? (params as AxisParam[]) : [];
  const index = list.find((item) => typeof item.dataIndex === "number")?.dataIndex;
  if (index == null) return "";
  const slot = timeline.slots[index];
  // Right-offset padding has no slot and hovering it shows nothing.
  if (!slot) return "";
  const unit = priceUnit(precision);
  const sections: string[] = [];
  const bar = slot.bar;
  if (!bar) {
    const epoch = slot.epoch;
    const dateText = formatChartIso(epoch);
    const timeText = formatChartTime(epoch, timezone, {
      withDate: true,
      withSeconds: (intervalSeconds(interval) ?? 60) < 60,
      withZone: true,
    });
    return (
      `<div style="padding:10px 12px;font-family:${MONO};font-size:11px;line-height:1.5;min-width:190px;max-width:260px">` +
      `<div style="display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding-bottom:6px;margin-bottom:7px;border-bottom:1px solid #2c2c2c">` +
      `<b style="color:#f0f3f8;font-weight:600">${escapeHtml(symbol)}</b>` +
      `<span style="color:#8a8a8a;font-size:10px">${escapeHtml(dateText)}</span></div>` +
      `<div style="color:#d9a757;font-weight:600;margin-bottom:3px">No candle for this interval</div>` +
      `<div style="color:#949494">The provider returned no OHLCV row for this bucket. The empty time slot is kept on the axis rather than compressing past it.</div>` +
      (timeText
        ? `<div style="color:#8a8a8a;margin-top:6px;padding-top:6px;border-top:1px solid #2c2c2c">Bucket time · ${escapeHtml(timeText)}</div>`
        : "") +
      `</div>`
    );
  }
  {
    const epoch = slot.epoch;
    const direction = bar.close >= bar.open;
    const tone = direction ? UP : DOWN;
    const change = bar.open !== 0 ? ((bar.close - bar.open) / bar.open) * 100 : null;
    const changeText =
      change == null
        ? "—"
        : `${change >= 0 ? "+" : "−"}${Math.abs(change).toFixed(2)}%`;
    const dateText = epoch != null ? formatChartIso(epoch) : "";
    const timeText =
      epoch != null
        ? formatChartTime(epoch, timezone, { withDate: false, withSeconds: true, withZone: true })
        : "";
    const exchange = pairLabel?.includes("·")
      ? pairLabel.split("·").slice(1).join("·").trim()
      : pairLabel ?? "";
    const cell = (label: string, value: string, color = "#e9e9e9") =>
      `<span style="color:#8a8a8a">${label}</span><span style="color:${color};text-align:right;font-variant-numeric:tabular-nums">${value}</span>`;
    const stat = (label: string, value: string, color = "#e9e9e9") =>
      `<div style="display:flex;align-items:baseline;justify-content:space-between;gap:16px"><span style="color:#8a8a8a">${label}</span><span style="color:${color};font-variant-numeric:tabular-nums">${value}</span></div>`;
    const head = `
      <div style="display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding-bottom:6px;margin-bottom:7px;border-bottom:1px solid #2c2c2c">
        <span><b style="color:#f0f3f8;font-weight:600">${escapeHtml(symbol)}</b>${
          exchange ? ` <span style="color:#8a8a8a">· ${escapeHtml(exchange)}</span>` : ""
        }</span>
        <span style="color:#8a8a8a;font-size:10px">${escapeHtml(dateText)}</span>
      </div>`;
    const grid = `
      <div style="display:grid;grid-template-columns:auto 1fr auto 1fr;gap:3px 10px;font-size:10.5px">
        ${cell("Open", formatPrice(bar.open, unit))}
        ${cell("High", formatPrice(bar.high, unit))}
        ${cell("Low", formatPrice(bar.low, unit))}
        ${cell("Close", formatPrice(bar.close, unit), tone)}
      </div>`;
    const stats = `
      <div style="display:flex;flex-direction:column;gap:2px;margin-top:7px;padding-top:6px;border-top:1px solid #2c2c2c;font-size:10.5px">
        ${stat("Change", changeText, tone)}
        ${stat("Volume", formatCompact(bar.volume))}
        ${timeText ? stat("Bar time", timeText, "#b6b6b6") : ""}
      </div>`;
    sections.push(`<div>${head}${grid}${stats}</div>`);
  }
  const barExecutions = index != null ? (executionsByBar.get(index) ?? []) : [];
  for (const execution of barExecutions.slice(-4)) {
    const count = execution.fills.length;
    const label = `${execution.side === "buy" ? "Buy" : "Sell"}${count > 1 ? ` ×${count}` : ""}`;
    const detail = `${formatQty(execution.size)} @ ${formatPrice(execution.price, unit)}`;
    const dir = execution.dir ? ` · ${escapeHtml(execution.dir)}` : "";
    const extras: string[] = [];
    if (Math.abs(execution.closedPnl) > 1e-12) {
      extras.push(`closed ${signedUsd(execution.closedPnl)}`);
    }
    if (Math.abs(execution.fee) > 1e-12) extras.push(`fee $${usdAmount(execution.fee)}`);
    const tone = execution.side === "sell" ? DOWN : UP;
    sections.push(
      `<div style="margin-top:7px;padding-top:6px;border-top:1px solid #2c2c2c;font-size:10.5px">` +
        `<div style="display:flex;align-items:baseline;justify-content:space-between;gap:14px">` +
        `<span style="color:${tone};font-weight:600">◆ Venue fill · ${label}${dir}</span>` +
        `<span style="color:#e9e9e9;font-variant-numeric:tabular-nums">${detail}</span></div>` +
        (extras.length
          ? `<div style="color:#8a8a8a;margin-top:1px">${extras.join(" · ")}</div>`
          : "") +
        `</div>`,
    );
  }
  const trades = list
    .map(tradeOf)
    .filter((trade): trade is VenueTrade => Boolean(trade))
    .slice(-3);
  for (const trade of trades) {
    const tone = trade.side === "sell" ? DOWN : UP;
    const side =
      trade.side == null
        ? "Side unavailable"
        : trade.side === "buy"
          ? "▲ Buy aggressor"
          : "▼ Sell aggressor";
    sections.push(
      `<div style="margin-top:7px;padding-top:6px;border-top:1px solid #2c2c2c;font-size:10.5px">` +
        `<div style="display:flex;align-items:baseline;justify-content:space-between;gap:14px">` +
        `<span style="color:${tone};font-weight:600">${side}</span>` +
        `<span style="color:#e9e9e9;font-variant-numeric:tabular-nums">${formatPrice(trade.price, unit)} × ${formatQty(trade.qty)}</span></div>` +
        `<div style="color:#8a8a8a;margin-top:1px">${escapeHtml(trade.venue)} · ${formatTradeTimeMs(trade.tradeAt)} · ${escapeHtml(trade.source)}</div>` +
        `</div>`,
    );
  }
  return `<div style="padding:10px 12px;font-family:${MONO};font-size:11px;line-height:1.5;min-width:224px;max-width:300px">${sections.join("")}</div>`;
}

function candleItem(bar: Bar, active: boolean): unknown {
  const value = [bar.open, bar.close, bar.low, bar.high];
  if (!active) return value;
  return {
    value,
    itemStyle: {
      borderColor: ACCENT,
      borderWidth: 1.4,
    },
  };
}

function slotLineValues(timeline: ChartTimeline, paddedLength: number): Array<number | null> {
  const values: Array<number | null> = timeline.slots.map((slot) =>
    slot.bar ? slot.bar.close : null,
  );
  while (values.length < paddedLength) values.push(null);
  return values;
}

/** Expand values computed over real bars onto the gap-aware slot axis. */
function expandOverSlots(
  values: Array<number | null>,
  timeline: ChartTimeline,
  paddedLength: number,
): Array<number | null> {
  const expanded: Array<number | null> = timeline.slots.map((slot) =>
    slot.realIndex != null ? (values[slot.realIndex] ?? null) : null,
  );
  while (expanded.length < paddedLength) expanded.push(null);
  return expanded;
}

function seriesFor(
  timeline: ChartTimeline,
  paddedLength: number,
  mode: ChartMode,
  activeIndex: number,
  showVolume: boolean,
): unknown[] {
  const slots = timeline.slots;
  const series: unknown[] = [];
  if (mode === "line" || mode === "area") {
    series.push({
      id: "price",
      name: "Close",
      type: "line",
      showSymbol: false,
      symbol: "none",
      connectNulls: false,
      lineStyle: { color: ACCENT, width: 1.4 },
      itemStyle: { color: ACCENT },
      areaStyle: mode === "area" ? { color: "rgba(255, 255, 255, 0.074)" } : undefined,
      data: slotLineValues(timeline, paddedLength),
      z: 3,
    });
  } else if (mode === "ohlc") {
    const data: unknown[] = [];
    slots.forEach((slot, index) => {
      if (!slot.bar) return;
      data.push({
        value: [index, slot.bar.open, slot.bar.high, slot.bar.low, slot.bar.close],
        itemStyle: {
          stroke: slot.bar.close >= slot.bar.open ? UP : DOWN,
          ...(index === activeIndex ? { stroke: ACCENT } : {}),
        },
      });
    });
    series.push({
      id: "price",
      name: "OHLC",
      type: "custom",
      renderItem: (_params: unknown, api: OhlcApi) => {
        const index = api.value(0);
        const x = api.coord([index, api.value(2)])[0];
        const yOpen = api.coord([index, api.value(1)])[1];
        const yClose = api.coord([index, api.value(4)])[1];
        const yHigh = api.coord([index, api.value(2)])[1];
        const yLow = api.coord([index, api.value(3)])[1];
        const isActive = index === activeIndex;
        const color = isActive ? ACCENT : api.value(4) >= api.value(1) ? UP : DOWN;
        const width = isActive ? 1.5 : 1;
        const tick = 3;
        return {
          type: "group",
          children: [
            {
              type: "line",
              shape: { x1: x, y1: yHigh, x2: x, y2: yLow },
              style: { stroke: color, lineWidth: width },
            },
            {
              type: "line",
              shape: { x1: x - tick, y1: yOpen, x2: x, y2: yOpen },
              style: { stroke: color, lineWidth: width },
            },
            {
              type: "line",
              shape: { x1: x, y1: yClose, x2: x + tick, y2: yClose },
              style: { stroke: color, lineWidth: width },
            },
          ],
        };
      },
      data,
      z: 3,
    });
  } else {
    const heikin = mode === "heikin" ? heikinAshi(timeline.realBars) : null;
    const data: unknown[] = slots.map((slot, index) => {
      if (!slot.bar || slot.realIndex == null) return "-";
      const source = heikin ? heikin[slot.realIndex] : slot.bar;
      return candleItem(source, index === activeIndex);
    });
    while (data.length < paddedLength) data.push("-");
    series.push({
      id: "price",
      name: mode === "heikin" ? "Heikin-Ashi" : "Candles",
      type: "candlestick",
      data,
      itemStyle: {
        color: UP,
        color0: DOWN,
        borderColor: UP,
        borderColor0: DOWN,
        borderWidth: 1,
      },
      z: 3,
    });
  }
  if (showVolume) {
    const volumeData: unknown[] = slots.map((slot) => {
      if (!slot.bar) return "-";
      return {
        value: slot.bar.volume ?? 0,
        itemStyle: {
          color: slot.bar.close >= slot.bar.open ? "rgba(63, 185, 104, 0.5)" : "rgba(240, 97, 109, 0.5)",
        },
      };
    });
    for (let index = slots.length; index < paddedLength; index += 1) volumeData.push("-");
    series.push({
      id: "volume",
      name: "Volume",
      type: "bar",
      xAxisIndex: 1,
      yAxisIndex: 1,
      barWidth: "58%",
      data: volumeData,
      z: 2,
    });
  }
  return series;
}

interface OhlcApi {
  value(index: number): number;
  coord(point: number[]): number[];
}

interface MarkerDatum {
  value: [number, number];
  trade: VenueTrade;
}

function markerData(
  trades: VenueTrade[],
  timeline: ChartTimeline,
  interval: string,
): MarkerDatum[] {
  const seconds = intervalSeconds(interval);
  if (seconds == null || timeline.slots.length === 0) return [];
  const markers: MarkerDatum[] = [];
  for (const trade of trades) {
    const index = slotIndexForEpoch(timeline, trade.tradeAt / 1000);
    if (index == null || !timeline.slots[index]?.bar) continue;
    markers.push({ value: [index, trade.price], trade });
  }
  return markers.slice(-140);
}

function axisGutterFor(bars: Bar[], precision: number, lastPrice: number | null): number {
  const sample = lastPrice ?? bars[bars.length - 1]?.close ?? 0;
  return Math.min(132, Math.max(66, Math.ceil(formatPrice(sample, priceUnit(precision)).length * 6.6) + 18));
}

function baseOption(
  timeline: ChartTimeline,
  symbol: string,
  pairLabel: string | undefined,
  precision: number,
  interval: string,
  timezone: ChartTimezone,
  mode: ChartMode,
  showVolume: boolean,
  showMarkers: boolean,
  trades: VenueTrade[],
  executions: VenueFill[],
  showExecutions: boolean,
  lastPrice: number | null,
  prevClose: number | null,
  activeIndex: number,
  rightOffsetPct: number,
  indicators: { sma: number; ema: number; bollinger: boolean; vwap: boolean },
  logScale: boolean,
  visibleBars: number,
): EChartsCoreOption {
  const unit = priceUnit(precision);
  const seconds = intervalSeconds(interval);
  const slots: ChartSlot[] = timeline.slots;
  const realBars = timeline.realBars;
  const padCount =
    rightOffsetPct > 0 ? Math.max(3, Math.round(visibleBars * (rightOffsetPct / 100))) : 0;
  const labels = slots.map((slot) =>
    formatChartTime(slot.epoch, timezone, {
      withDate: seconds != null && seconds >= 86_400,
      withSeconds: seconds != null && seconds < 60,
    }),
  );
  for (let index = 0; index < padCount; index += 1) labels.push("");

  const lows = realBars.map((bar) => bar.low);
  const highs = realBars.map((bar) => bar.high);
  const extras = [lastPrice, prevClose].filter((value): value is number => value != null);
  let minimum = Math.min(...lows, ...extras);
  let maximum = Math.max(...highs, ...extras);
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum)) {
    minimum = 0;
    maximum = 1;
  }
  if (minimum === maximum) {
    minimum -= 1;
    maximum += 1;
  }
  const padding = (maximum - minimum) * 0.06;
  minimum -= padding;
  maximum += padding;

  const volumeMax = Math.max(0, ...realBars.map((bar) => bar.volume ?? 0));
  const gutter = axisGutterFor(realBars, precision, lastPrice);
  const markers = showMarkers ? markerData(trades, timeline, interval) : [];
  const myExecutions = showExecutions
    ? executionSets(executions, timeline, interval)
    : NO_EXECUTION_SETS;

  const grid = showVolume
    ? [
        { left: 10, right: gutter, top: 34, height: "58%" },
        { left: 10, right: gutter, top: "72%", height: "15%" },
      ]
    : [{ left: 10, right: gutter, top: 34, height: "76%" }];

  const xAxis = showVolume
    ? [
        {
          type: "category",
          data: labels,
          boundaryGap: true,
          axisLine: { lineStyle: { color: AXIS_LINE } },
          axisTick: { show: false },
          axisLabel: { show: false },
          splitLine: { show: false },
          axisPointer: { label: { show: false } },
        },
        {
          type: "category",
          gridIndex: 1,
          data: labels,
          boundaryGap: true,
          axisLine: { lineStyle: { color: AXIS_LINE } },
          axisTick: { show: false },
          name: timezoneLabel(timezone),
          nameLocation: "end",
          nameGap: 6,
          nameTextStyle: {
            color: "#878787",
            fontFamily: MONO,
            fontSize: 9.5,
            padding: [0, 0, 0, 4],
          },
          axisLabel: {
            color: TEXT_MUTED,
            fontFamily: MONO,
            fontSize: 10.5,
            hideOverlap: true,
            margin: 10,
          },
          splitLine: { show: false },
          axisPointer: { label: { show: true, formatter: (params: unknown) => axisPointerText(params, labels) } },
        },
      ]
    : [
        {
          type: "category",
          data: labels,
          boundaryGap: true,
          axisLine: { lineStyle: { color: AXIS_LINE } },
          axisTick: { show: false },
          name: timezoneLabel(timezone),
          nameLocation: "end",
          nameGap: 6,
          nameTextStyle: {
            color: "#878787",
            fontFamily: MONO,
            fontSize: 9.5,
            padding: [0, 0, 0, 4],
          },
          axisLabel: {
            color: TEXT_MUTED,
            fontFamily: MONO,
            fontSize: 10.5,
            hideOverlap: true,
            margin: 10,
          },
          splitLine: { show: false },
          axisPointer: { label: { show: true, formatter: (params: unknown) => axisPointerText(params, labels) } },
        },
      ];

  const useLog = logScale && minimum > 0 && maximum > 0 && maximum / minimum > 1.0001;
  const priceAxis = {
    type: useLog ? "log" : "value",
    scale: false,
    min: minimum,
    max: maximum,
    position: "right",
    splitNumber: 5,
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { lineStyle: { color: GRID_LINE, width: 1 } },
    axisLabel: {
      color: TEXT_MUTED,
      fontFamily: MONO,
      fontSize: 10.5,
      margin: 10,
      // The last-price badge is drawn on the axis edge. Hide any tick label
      // that would sit under it so the current price is never obscured.
      formatter: (value: number) => {
        const span = maximum - minimum;
        if (lastPrice != null && span > 0 && Math.abs(value - lastPrice) < span * 0.055) {
          return "";
        }
        return formatPrice(value, unit);
      },
    },
    axisPointer: {
      label: {
        show: true,
        formatter: (params: { value?: number }) =>
          formatPrice(Number(params.value), unit),
      },
    },
  };
  const volumeAxis = {
    scale: true,
    min: 0,
    max: volumeMax > 0 ? volumeMax * 1.15 : 1,
    gridIndex: 1,
    position: "right",
    splitNumber: 2,
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { show: false },
    axisLabel: {
      show: true,
      color: "#7b7b7b",
      fontFamily: MONO,
      fontSize: 9.5,
      margin: 10,
      formatter: (value: number) => (value > 0 ? formatCompact(value) : ""),
    },
  };
  const yAxis = showVolume ? [priceAxis, volumeAxis] : [priceAxis];

  const series = seriesFor(timeline, labels.length, mode, activeIndex, showVolume);
  const closes = realBars.map((bar) => bar.close);
  const overlay = (
    id: string,
    name: string,
    values: Array<number | null>,
    color: string,
    dashed = false,
  ) => ({
    id,
    name,
    type: "line",
    showSymbol: false,
    symbol: "none",
    connectNulls: false,
    lineStyle: { color, width: 1.25, type: dashed ? "dashed" : "solid", opacity: 0.95 },
    itemStyle: { color },
    data: expandOverSlots(values, timeline, labels.length),
    z: 4,
  });
  if (indicators.sma > 0) {
    series.push(overlay(`sma-${indicators.sma}`, `SMA ${indicators.sma}`, smaValues(closes, indicators.sma), "#d7a45a"));
  }
  if (indicators.ema > 0) {
    series.push(overlay(`ema-${indicators.ema}`, `EMA ${indicators.ema}`, emaValues(closes, indicators.ema), "#c8c8c8"));
  }
  if (indicators.bollinger) {
    const bands = bollingerValues(closes);
    series.push(overlay("bb-mid", "BB 20", bands.middle, "#a8a8a8"));
    series.push(overlay("bb-upper", "BB upper", bands.upper, "#a8a8a8", true));
    series.push(overlay("bb-lower", "BB lower", bands.lower, "#a8a8a8", true));
  }
  if (indicators.vwap) {
    series.push(overlay("vwap", "VWAP", vwapValues(realBars), "#b5b5b5"));
  }
  if (markers.length > 0) {
    series.push({
      id: "tradeMarkers",
      name: "Trades",
      type: "scatter",
      symbolSize: 5,
      itemStyle: { opacity: 0.9 },
      data: markers.map((marker) => ({
        value: marker.value,
        trade: marker.trade,
        itemStyle: {
          color:
            marker.trade.side === "sell"
              ? DOWN
              : marker.trade.side === "buy"
                ? UP
                : "#949494",
        },
      })),
      tooltip: { show: true },
      z: 5,
    });
  }

  if (myExecutions.buys.length > 0) {
    series.push({
      id: "venueBuys",
      name: "Venue buys",
      type: "scatter",
      symbol: "triangle",
      symbolSize: 10,
      symbolOffset: [0, 7],
      itemStyle: { color: UP, borderColor: "#090909", borderWidth: 1 },
      tooltip: { show: false },
      silent: true,
      data: myExecutions.buys,
      z: 12,
    });
  }
  if (myExecutions.sells.length > 0) {
    series.push({
      id: "venueSells",
      name: "Venue sells",
      type: "scatter",
      symbol: "triangle",
      symbolSize: 10,
      symbolRotate: 180,
      symbolOffset: [0, -7],
      itemStyle: { color: DOWN, borderColor: "#090909", borderWidth: 1 },
      tooltip: { show: false },
      silent: true,
      data: myExecutions.sells,
      z: 12,
    });
  }

  // Dedicated, silent price levels: the live price and the last completed
  // close are visually distinct and never imply an executed trade.
  const levels: unknown[] = [];
  if (lastPrice != null) {
    const lastTone =
      prevClose != null && lastPrice < prevClose ? DOWN : prevClose != null ? UP : ACCENT;
    levels.push({
      yAxis: lastPrice,
      lineStyle: { color: lastTone, type: "dashed", width: 1, opacity: 0.65 },
      label: {
        show: true,
        position: "end",
        distance: 4,
        formatter: () => formatPrice(lastPrice, unit),
        color: "#0f0f0f",
        backgroundColor: lastTone,
        padding: [3, 5],
        borderRadius: 4,
        fontFamily: MONO,
        fontSize: 10,
        fontWeight: 600,
      },
    });
  }
  if (prevClose != null && (lastPrice == null || Math.abs(prevClose - lastPrice) > 1e-12)) {
    levels.push({
      yAxis: prevClose,
      lineStyle: { color: "#646464", type: "dotted", width: 1, opacity: 0.65 },
      label: { show: false },
    });
  }
  series.push({
    id: "priceLevels",
    name: "Price levels",
    type: "line",
    data: [],
    silent: true,
    markLine: {
      symbol: "none",
      silent: true,
      animation: false,
      data: levels,
    },
    z: 4,
  });

  return {
    animation: false,
    backgroundColor: "transparent",
    axisPointer: {
      link: [{ xAxisIndex: "all" }],
      lineStyle: { color: "#575757", width: 1, type: "dashed" },
      crossStyle: { color: "#575757", width: 1, type: "dashed" },
      label: {
        backgroundColor: "#303030",
        borderColor: "#494949",
        borderWidth: 1,
        color: "#f2f2f2",
        padding: [4, 7],
        borderRadius: 4,
        fontFamily: MONO,
        fontSize: 10,
      },
    },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross" },
      confine: true,
      backgroundColor: "#141414",
      borderColor: "#373737",
      borderWidth: 1,
      padding: 0,
      extraCssText: "border-radius:10px;box-shadow:0 16px 40px rgba(0,0,0,.52);",
      textStyle: { color: "#e9e9e9", fontFamily: MONO, fontSize: 11 },
      formatter: (params: unknown) =>
        tooltipFor(params, timeline, symbol, pairLabel, precision, timezone, interval, myExecutions.byBar),
    },
    grid,
    xAxis,
    yAxis,
    series,
  };
}

export default function ChartCanvas({
  bars,
  symbol,
  pairLabel,
  precision,
  interval,
  lastPrice = null,
  prevClose = null,
  trades = [],
  mode = "candles",
  timezone = "utc",
  rightOffsetPct = 10,
  showMarkers = true,
  showVolume = true,
  follow = true,
  onFollowChange,
  focusTrade = null,
  sma = 0,
  ema = 0,
  bollinger = false,
  vwap = false,
  logScale = false,
  tool = "cursor",
  drawings = [],
  onAddDrawing,
  plan = null,
  position = null,
  executions = NO_EXECUTIONS,
  showExecutions = true,
  onMovePlanLevel,
}: ChartCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const followRef = useRef(follow);
  const onFollowChangeRef = useRef(onFollowChange);
  const windowRef = useRef<{ startIdx: number; endIdx: number } | null>(null);
  const programmaticRef = useRef(false);
  const barsRef = useRef(bars);
  const timeline = useMemo(() => buildChartTimeline(bars, interval), [bars, interval]);
  const timelineRef = useRef(timeline);
  const now = useNow(5_000);

  useEffect(() => {
    barsRef.current = bars;
  }, [bars]);

  useEffect(() => {
    timelineRef.current = timeline;
  }, [timeline]);

  useEffect(() => {
    followRef.current = follow;
  }, [follow]);
  useEffect(() => {
    onFollowChangeRef.current = onFollowChange;
  }, [onFollowChange]);

  const activeIndex = useMemo(() => {
    const lastIndex = timeline.lastRealIndex;
    if (lastIndex < 0) return -1;
    const last = timeline.slots[lastIndex];
    const epoch = last?.epoch ?? barEpoch(last?.time ?? "");
    const seconds = intervalSeconds(interval);
    if (seconds == null || epoch == null) return -1;
    // The last bucket is still forming when its interval has not ended yet.
    // This works for epoch bars and calendar-date daily/weekly bars alike.
    if (now === 0) return -1;
    return epoch + seconds > now / 1000 ? lastIndex : -1;
  }, [timeline, interval, now]);
  const [hovered, setHovered] = useState<Bar | null>(null);
  const focusRef = useRef<VenueTrade | null>(null);
  const toolRef = useRef<ChartTool>(tool);
  const onAddDrawingRef = useRef(onAddDrawing);
  const pendingPointRef = useRef<ChartPoint | null>(null);
  const pendingToolRef = useRef<ChartTool | null>(null);
  const [pendingVersion, setPendingVersion] = useState(0);
  const [zoomVersion, setZoomVersion] = useState(0);
  const graphicIdsRef = useRef<string[]>([]);
  const drawingSeqRef = useRef(0);
  const onMovePlanLevelRef = useRef(onMovePlanLevel);
  const planLinesRef = useRef<Array<{ key: PlanLevelKey; y: number }>>([]);
  const planDragRef = useRef<{ pointerId: number; key: PlanLevelKey } | null>(null);
  const [planHoverKey, setPlanHoverKey] = useState<PlanLevelKey | null>(null);
  const [planDragKey, setPlanDragKey] = useState<PlanLevelKey | null>(null);

  useEffect(() => {
    toolRef.current = tool;
  }, [tool]);

  useEffect(() => {
    onAddDrawingRef.current = onAddDrawing;
  }, [onAddDrawing]);

  useEffect(() => {
    onMovePlanLevelRef.current = onMovePlanLevel;
  }, [onMovePlanLevel]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || barsRef.current.length === 0) return;
    const chart = echarts.init(container, undefined, { renderer: "canvas" });
    chartRef.current = chart;

    const handleDataZoom = () => {
      if (programmaticRef.current) return;
      const option = chart.getOption();
      const first = (option.dataZoom as Array<{ start?: number; end?: number }> | undefined)?.[0];
      const total = (option.xAxis as Array<{ data?: unknown[] }> | undefined)?.[0]?.data?.length ?? 0;
      if (!first || total < 2) return;
      const start = first.start ?? 0;
      const end = first.end ?? 100;
      windowRef.current = {
        startIdx: (start / 100) * (total - 1),
        endIdx: (end / 100) * (total - 1),
      };
      const atEnd = end > 99;
      if (atEnd !== followRef.current) {
        followRef.current = atEnd;
        onFollowChangeRef.current?.(atEnd);
      }
      setZoomVersion((value) => value + 1);
    };
    chart.on("dataZoom", handleDataZoom);

    const handleCanvasClick = (event: unknown) => {
      const activeTool = toolRef.current;
      if (activeTool === "cursor") return;
      const offset = event as { offsetX?: number; offsetY?: number };
      const x = Number(offset.offsetX);
      const y = Number(offset.offsetY);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const source = timelineRef.current;
      const optionData = (chart.getOption().xAxis as Array<{ data?: unknown[] }> | undefined)?.[0]
        ?.data;
      const total = optionData?.length ?? source.slots.length;
      const index = indexFromPixel(chart, x, total);
      const slot = index != null ? source.slots[index] : undefined;
      if (index == null || !slot) return;
      const price = chart.convertFromPixel({ yAxisIndex: 0 }, y);
      if (typeof price !== "number" || !Number.isFinite(price)) return;
      // Drawings anchor to slot time, including empty gap slots, so their
      // horizontal position stays faithful to the time axis.
      const point: ChartPoint = { time: slot.time, price };
      if (activeTool === "hline") {
        drawingSeqRef.current += 1;
        onAddDrawingRef.current?.({
          id: `drawing-${drawingSeqRef.current}`,
          type: "hline",
          points: [point],
        });
        return;
      }
      const pending = pendingPointRef.current;
      if (!pending || pendingToolRef.current !== activeTool) {
        pendingPointRef.current = point;
        pendingToolRef.current = activeTool;
        setPendingVersion((value) => value + 1);
        return;
      }
      drawingSeqRef.current += 1;
      onAddDrawingRef.current?.({
        id: `drawing-${drawingSeqRef.current}`,
        type: activeTool,
        points: [pending, point],
      });
      pendingPointRef.current = null;
      pendingToolRef.current = null;
      setPendingVersion((value) => value + 1);
    };
    chart.getZr().on("click", handleCanvasClick);

    const handleShowTip = (event: unknown) => {
      const dataIndex = (event as { dataIndex?: number }).dataIndex;
      const slot = typeof dataIndex === "number" ? timelineRef.current.slots[dataIndex] : undefined;
      setHovered(slot?.bar ?? null);
    };
    const handleHideTip = () => {
      setHovered(null);
    };
    chart.on("showTip", handleShowTip);
    chart.on("hideTip", handleHideTip);

    const observer = new ResizeObserver(() => {
      chart.resize();
      setZoomVersion((value) => value + 1);
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      chart.getZr().off("click", handleCanvasClick);
      chart.off("dataZoom", handleDataZoom);
      chart.off("showTip", handleShowTip);
      chart.off("hideTip", handleHideTip);
      chart.dispose();
      chartRef.current = null;
      windowRef.current = null;
    };
  }, [symbol]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || bars.length === 0) return;
    const chartWidth = chart.getWidth() || 760;
    const targetBars = Math.max(64, Math.min(148, Math.round(chartWidth / 6.6)));
    const visibleBars = Math.min(timeline.slots.length, targetBars);
    const option = baseOption(
      timeline,
      symbol,
      pairLabel,
      precision,
      interval,
      timezone,
      mode,
      showVolume,
      showMarkers,
      trades,
      executions,
      showExecutions,
      lastPrice,
      prevClose,
      activeIndex,
      rightOffsetPct,
      { sma, ema, bollinger, vwap },
      logScale,
      visibleBars,
    );
    const total = (option.xAxis as Array<{ data: unknown[] }>)[0].data.length;
    const padCount =
      rightOffsetPct > 0 ? Math.max(3, Math.round(visibleBars * (rightOffsetPct / 100))) : 0;
    const visibleSpan = Math.min(total, visibleBars + padCount);
    let startPct: number;
    let endPct: number;
    if (followRef.current) {
      const visible = visibleSpan;
      startPct = Math.max(0, (1 - visible / total) * 100);
      endPct = 100;
    } else if (windowRef.current) {
      startPct = Math.min(100, Math.max(0, (windowRef.current.startIdx / (total - 1)) * 100));
      endPct = Math.min(100, Math.max(startPct, (windowRef.current.endIdx / (total - 1)) * 100));
    } else {
      const visible = visibleSpan;
      startPct = Math.max(0, (1 - visible / total) * 100);
      endPct = 100;
    }
    windowRef.current = {
      startIdx: (startPct / 100) * (total - 1),
      endIdx: (endPct / 100) * (total - 1),
    };

    programmaticRef.current = true;
    chart.setOption(
      {
        ...option,
        dataZoom: [
          {
            type: "inside",
            xAxisIndex: showVolume ? [0, 1] : [0],
            start: startPct,
            end: endPct,
            minValueSpan: Math.min(12, total),
            zoomOnMouseWheel: true,
            moveOnMouseMove: true,
            moveOnMouseWheel: false,
            preventDefaultMouseMove: true,
          },
        ],
      },
      { replaceMerge: ["series"] },
    );
    window.setTimeout(() => {
      programmaticRef.current = false;
    }, 0);
  }, [
    timeline,
    bars.length,
    symbol,
    pairLabel,
    precision,
    interval,
    timezone,
    mode,
    showVolume,
    showMarkers,
    trades,
    executions,
    showExecutions,
    lastPrice,
    prevClose,
    activeIndex,
    rightOffsetPct,
    sma,
    ema,
    bollinger,
    vwap,
    logScale,
  ]);

  // Drawings are kept in data space and re-projected after every data or zoom
  // change, so they stay attached to their bars instead of drifting.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || bars.length === 0) return;
    const pending = pendingPointRef.current;
    const hasPlan =
      plan != null &&
      [plan.entry, plan.stop, plan.target].some(
        (level) => level != null && Number.isFinite(level),
      );
    const positionEntry = position?.entryPx != null ? Number(position.entryPx) : null;
    const positionLiq = position?.liquidationPx != null ? Number(position.liquidationPx) : null;
    const hasPosition = [positionEntry, positionLiq].some(
      (level) => level != null && Number.isFinite(level),
    );
    if (
      drawings.length === 0 &&
      !pending &&
      !hasPlan &&
      !hasPosition &&
      graphicIdsRef.current.length === 0
    ) {
      planLinesRef.current = [];
      return;
    }

    const toPixel = (point: ChartPoint): [number, number] | null => {
      const index = timeline.slotIndexByTime.get(String(point.time));
      if (index == null) return null;
      const x = chart.convertToPixel({ xAxisIndex: 0 }, index);
      const y = chart.convertToPixel({ yAxisIndex: 0 }, point.price);
      if (typeof x !== "number" || typeof y !== "number") return null;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      return [x, y];
    };

    const items: unknown[] = [];
    const ids: string[] = [];
    for (const drawing of drawings) {
      const first = drawing.points[0] ? toPixel(drawing.points[0]) : null;
      if (!first) continue;
      ids.push(drawing.id);
      if (drawing.type === "hline") {
        items.push({
          id: drawing.id,
          $action: "replace",
          type: "line",
          z: 20,
          silent: true,
          shape: { x1: 0, y1: first[1], x2: chart.getWidth(), y2: first[1] },
          style: { stroke: ACCENT, lineWidth: 1, lineDash: [4, 3] },
        });
        continue;
      }
      const second = drawing.points[1] ? toPixel(drawing.points[1]) : null;
      if (!second) continue;
      if (drawing.type === "trend") {
        items.push({
          id: drawing.id,
          $action: "replace",
          type: "line",
          z: 20,
          silent: true,
          shape: { x1: first[0], y1: first[1], x2: second[0], y2: second[1] },
          style: { stroke: ACCENT, lineWidth: 1.2 },
        });
      } else {
        items.push({
          id: drawing.id,
          $action: "replace",
          type: "rect",
          z: 20,
          silent: true,
          shape: {
            x: Math.min(first[0], second[0]),
            y: Math.min(first[1], second[1]),
            width: Math.abs(second[0] - first[0]),
            height: Math.abs(second[1] - first[1]),
          },
          style: { fill: "rgba(255, 255, 255, 0.05)", stroke: ACCENT, lineWidth: 1 },
        });
      }
    }
    if (pending) {
      const at = toPixel(pending);
      if (at) {
        ids.push("pending-point");
        items.push({
          id: "pending-point",
          $action: "replace",
          type: "circle",
          z: 21,
          silent: true,
          shape: { cx: at[0], cy: at[1], r: 3.5 },
          style: { fill: ACCENT },
        });
      }
    }
    if (hasPlan || hasPosition) {
      const width = chart.getWidth();
      const unit = priceUnit(precision);
      const lastEdge = chart.convertToPixel(
        { xAxisIndex: 0 },
        Math.max(0, timeline.slots.length - 1),
      );
      const labelX = Math.min(
        width - 10,
        (typeof lastEdge === "number" && Number.isFinite(lastEdge) ? lastEdge : width) - 6,
      );
      const priceToY = (price: number): number | null => {
        const y = chart.convertToPixel({ yAxisIndex: 0 }, price);
        return typeof y === "number" && Number.isFinite(y) ? y : null;
      };
      const entryY = plan?.entry != null ? priceToY(plan.entry) : null;
      const stopY = plan?.stop != null ? priceToY(plan.stop) : null;
      const targetY = plan?.target != null ? priceToY(plan.target) : null;
      const zones = [
        { id: "plan-risk-zone", from: entryY, to: stopY, fill: "rgba(240, 97, 109, 0.07)" },
        { id: "plan-reward-zone", from: entryY, to: targetY, fill: "rgba(63, 185, 104, 0.06)" },
      ];
      for (const zone of zones) {
        if (zone.from == null || zone.to == null) continue;
        ids.push(zone.id);
        items.push({
          id: zone.id,
          $action: "replace",
          type: "rect",
          z: 17,
          silent: true,
          shape: {
            x: 0,
            y: Math.min(zone.from, zone.to),
            width,
            height: Math.abs(zone.to - zone.from),
          },
          style: { fill: zone.fill },
        });
      }
      const overlays = [
        ...(plan
          ? [
              { key: "entry", price: plan.entry, color: "#e7e9ed", label: "ENTRY", dashed: false },
              { key: "stop", price: plan.stop, color: "#f0616d", label: "SL", dashed: true },
              { key: "target", price: plan.target, color: "#3fb968", label: "TP", dashed: true },
            ]
          : []),
        ...(position
          ? [
              {
                key: "pos-entry",
                price: positionEntry,
                color: "#a8a8a8",
                label: `POS ${Number(position.szi) < 0 ? "SHORT" : "LONG"}`,
                dashed: false,
              },
              {
                key: "pos-liq",
                price: positionLiq,
                color: "#d7a45a",
                label: "LIQ",
                dashed: true,
              },
            ]
          : []),
      ];
      const planLines: Array<{ key: PlanLevelKey; y: number }> = [];
      const labelEntries: Array<{
        key: string;
        y: number;
        labelY: number;
        color: string;
        text: string;
      }> = [];
      for (const level of overlays) {
        if (level.price == null || !Number.isFinite(level.price)) continue;
        const y = priceToY(level.price);
        if (y == null) continue;
        const isPlanLevel =
          plan != null && (level.key === "entry" || level.key === "stop" || level.key === "target");
        if (isPlanLevel && y >= 0 && y <= chart.getHeight()) {
          planLines.push({ key: level.key as PlanLevelKey, y });
        }
        const activeLevel = planDragKey === level.key;
        ids.push(`plan-${level.key}`);
        items.push({
          id: `plan-${level.key}`,
          $action: "replace",
          type: "line",
          z: 19,
          silent: true,
          shape: { x1: 0, y1: y, x2: width, y2: y },
          style: {
            stroke: level.color,
            lineWidth: activeLevel ? 2 : 1,
            lineDash: level.dashed ? [5, 4] : undefined,
            opacity: activeLevel ? 1 : 0.9,
          },
        });
        if (y >= 6 && y <= chart.getHeight() - 6) {
          labelEntries.push({
            key: level.key,
            y,
            labelY: y - 4,
            color: level.color,
            text: `${level.label} ${formatPrice(level.price, unit)}`,
          });
        }
      }
      // Keep level labels legible when prices cluster: push overlapping labels
      // apart vertically, then pull the stack back inside the canvas.
      const sortedLabels = [...labelEntries].sort((a, b) => a.y - b.y);
      for (let index = 0; index < sortedLabels.length; index += 1) {
        const entry = sortedLabels[index];
        const minimum = index > 0 ? sortedLabels[index - 1].labelY + 11 : 12;
        entry.labelY = Math.max(minimum, Math.min(chart.getHeight() - 4, entry.y - 4));
      }
      for (let index = sortedLabels.length - 1; index >= 0; index -= 1) {
        const limit =
          index === sortedLabels.length - 1
            ? chart.getHeight() - 4
            : sortedLabels[index + 1].labelY - 11;
        if (sortedLabels[index].labelY > limit) sortedLabels[index].labelY = limit;
      }
      for (const entry of sortedLabels) {
        ids.push(`plan-${entry.key}-label`);
        items.push({
          id: `plan-${entry.key}-label`,
          $action: "replace",
          type: "text",
          z: 23,
          silent: true,
          style: {
            text: entry.text,
            x: labelX,
            y: entry.labelY,
            fill: entry.color,
            font: "10px ui-monospace, SFMono-Regular, Menlo, monospace",
            align: "right",
            verticalAlign: "bottom",
            stroke: "#090909",
            lineWidth: 2,
          },
        });
      }
      planLinesRef.current = planLines;
    } else {
      planLinesRef.current = [];
    }
    for (const id of graphicIdsRef.current) {
      if (!ids.includes(id)) items.push({ id, $action: "remove" });
    }
    graphicIdsRef.current = ids;
    if (items.length > 0) chart.setOption({ graphic: items });
  }, [drawings, pendingVersion, zoomVersion, timeline, bars.length, plan, position, precision, planDragKey]);

  // A Live control flips `follow` on: re-anchor to the newest candle without
  // touching the user's window when it is off.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !follow) return;
    const option = chart.getOption();
    const total = (option.xAxis as Array<{ data?: unknown[] }> | undefined)?.[0]?.data?.length ?? 0;
    if (total < 2) return;
    const chartWidth = chart.getWidth() || 760;
    const sourceTotal = timelineRef.current.slots.length || total;
    const targetBars = Math.min(sourceTotal, Math.max(64, Math.min(148, Math.round(chartWidth / 6.6))));
    const padCount = rightOffsetPct > 0 ? Math.max(3, Math.round(targetBars * (rightOffsetPct / 100))) : 0;
    const visible = Math.min(total, targetBars + padCount);
    const start = Math.max(0, (1 - visible / total) * 100);
    programmaticRef.current = true;
    chart.setOption({ dataZoom: [{ start, end: 100 }] });
    windowRef.current = { startIdx: (start / 100) * (total - 1), endIdx: total - 1 };
    window.setTimeout(() => {
      programmaticRef.current = false;
    }, 0);
  }, [follow, rightOffsetPct]);

  // Selecting a tape row moves the chart crosshair to that transaction's
  // candle. It reads only already-loaded data.
  useEffect(() => {
    const chart = chartRef.current;
    if (!focusTrade) {
      focusRef.current = null;
      return;
    }
    if (!chart || focusRef.current === focusTrade) return;
    const seconds = intervalSeconds(interval);
    if (seconds == null) return;
    const index = slotIndexForEpoch(timeline, focusTrade.tradeAt / 1000);
    if (index == null) return;
    focusRef.current = focusTrade;
    chart.dispatchAction({ type: "showTip", seriesIndex: 0, dataIndex: index });
  }, [focusTrade, timeline, interval]);

  // Plan levels (entry / stop / target) can be dragged vertically on the
  // canvas. Pointer capture keeps ECharts from panning the chart under the
  // drag, and prices snap to the symbol's display precision.
  const planLevelNear = (clientY: number): PlanLevelKey | null => {
    const container = containerRef.current;
    if (!container) return null;
    const y = clientY - container.getBoundingClientRect().top;
    let hit: { key: PlanLevelKey; distance: number } | null = null;
    for (const line of planLinesRef.current) {
      const distance = Math.abs(line.y - y);
      if (distance <= 7 && (hit == null || distance < hit.distance)) {
        hit = { key: line.key, distance };
      }
    }
    return hit?.key ?? null;
  };

  const handlePlanPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || tool !== "cursor" || !plan) return;
    const key = planLevelNear(event.clientY);
    if (!key) return;
    event.preventDefault();
    event.stopPropagation();
    planDragRef.current = { pointerId: event.pointerId, key };
    setPlanDragKey(key);
    setPlanHoverKey(null);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is an enhancement; drag still works without it.
    }
  };

  const handlePlanPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = planDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      if (tool !== "cursor" || !plan) {
        if (planHoverKey != null) setPlanHoverKey(null);
        return;
      }
      const hit = planLevelNear(event.clientY);
      if (hit !== planHoverKey) setPlanHoverKey(hit);
      return;
    }
    const chart = chartRef.current;
    const container = containerRef.current;
    if (!chart || !container) return;
    const y = event.clientY - container.getBoundingClientRect().top;
    const raw = chart.convertFromPixel({ yAxisIndex: 0 }, y);
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return;
    const factor = 10 ** Math.max(0, Math.min(8, precision));
    const price = Math.max(1 / factor, Math.round(raw * factor) / factor);
    event.preventDefault();
    onMovePlanLevelRef.current?.(drag.key, price);
  };

  const endPlanDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = planDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    planDragRef.current = null;
    setPlanDragKey(null);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Capture may already be released by the browser.
    }
  };

  const active = hovered ?? timeline.realBars[timeline.realBars.length - 1] ?? null;
  const activeIsForming = useMemo(() => {
    if (!active || now === 0) return false;
    const seconds = intervalSeconds(interval);
    const epoch = barEpoch(active.time);
    if (seconds == null || epoch == null) return false;
    return epoch + seconds > now / 1000;
  }, [active, interval, now]);
  const unit = priceUnit(precision);
  const indicatorChips = [
    ...(sma > 0 ? [{ label: `SMA ${sma}`, color: "#d7a45a" }] : []),
    ...(ema > 0 ? [{ label: `EMA ${ema}`, color: "#c8c8c8" }] : []),
    ...(bollinger ? [{ label: "BB 20", color: "#a8a8a8" }] : []),
    ...(vwap ? [{ label: "VWAP", color: "#b5b5b5" }] : []),
  ];

  return (
    <div
      className={`chart-canvas-wrap ${tool !== "cursor" ? "is-drawing" : ""} ${
        planDragKey ? "is-plan-drag" : planHoverKey ? "is-plan-hover" : ""
      }`}
      onPointerDownCapture={handlePlanPointerDown}
      onPointerMove={handlePlanPointerMove}
      onPointerUp={endPlanDrag}
      onPointerCancel={endPlanDrag}
      onPointerLeave={() => {
        if (!planDragRef.current) setPlanHoverKey(null);
      }}
    >
      <div ref={containerRef} className="chart-canvas" aria-label={`${symbol} price chart`} />
      {active ? (
        <div className="chart-legend" aria-live="off">
          <span className="legend-symbol">{symbol}</span>
          <span className="legend-label">O</span>
          <span>{formatPrice(active.open, unit)}</span>
          <span className="legend-label">H</span>
          <span>{formatPrice(active.high, unit)}</span>
          <span className="legend-label">L</span>
          <span>{formatPrice(active.low, unit)}</span>
          <span className="legend-label">C</span>
          <span className={active.close >= active.open ? "value-up" : "value-down"}>
            {formatPrice(active.close, unit)}
          </span>
          <span className="legend-label">VOL</span>
          <span>{formatCompact(active.volume)}</span>
          <span className="legend-time">
            {barLabel(active, timezone, interval)}
            {activeIsForming ? " · forming" : " · closed"}
          </span>
          {indicatorChips.length > 0 ? (
            <span className="legend-indicators">
              {indicatorChips.map((chip) => (
                <span key={chip.label}>
                  <i style={{ background: chip.color }} />
                  {chip.label}
                </span>
              ))}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
