"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import * as echarts from "echarts/core";
import { BarChart, CandlestickChart, CustomChart, LineChart, ScatterChart } from "echarts/charts";
import {
  AxisPointerComponent,
  DataZoomComponent,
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
  type ChartMode,
  type ChartTimezone,
} from "@/lib/chartConfig";
import { formatCompact, formatPrice } from "@/lib/format";
import { useNow } from "@/lib/hooks";
import { intervalSeconds, type VenueTrade } from "@/lib/liveCandles";
import type { Bar } from "@/lib/types";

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
  CanvasRenderer,
]);

const UP = "#3fbf8f";
const DOWN = "#e05a5f";
const ACCENT = "#4ade9a";
const TEXT_MUTED = "#8b95a3";
const GRID_LINE = "#141a22";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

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
}

interface AxisParam {
  dataIndex?: number;
  seriesType?: string;
  data?: unknown;
}

function priceUnit(precision: number): string | undefined {
  return precision === 4 ? "exchange_rate" : undefined;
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
  bars: Bar[],
  symbol: string,
  pairLabel: string | undefined,
  precision: number,
  timezone: ChartTimezone,
): string {
  const list = Array.isArray(params) ? (params as AxisParam[]) : [];
  const index = list.find((item) => typeof item.dataIndex === "number")?.dataIndex;
  const bar = index != null ? bars[index] : undefined;
  const unit = priceUnit(precision);
  const lines: string[] = [];
  if (bar) {
    const epoch = barEpoch(bar.time);
    const head = [
      `<b>${escapeHtml(symbol)}</b>`,
      pairLabel ? `<span style="color:#77808f">${escapeHtml(pairLabel)}</span>` : "",
      epoch != null
        ? `<span style="color:#77808f">${escapeHtml(formatChartIso(epoch))} · ${escapeHtml(
            formatChartTime(epoch, timezone, { withDate: true, withSeconds: true, withZone: true }),
          )}</span>`
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    lines.push(head);
    lines.push(`O ${formatPrice(bar.open, unit)} &nbsp; H ${formatPrice(bar.high, unit)}`);
    lines.push(`L ${formatPrice(bar.low, unit)} &nbsp; C ${formatPrice(bar.close, unit)}`);
    lines.push(`VOL ${formatCompact(bar.volume)}`);
  }
  const trades = list
    .map(tradeOf)
    .filter((trade): trade is VenueTrade => Boolean(trade))
    .slice(-3);
  for (const trade of trades) {
    const side =
      trade.side == null
        ? "Side unavailable"
        : `${trade.side === "buy" ? "Buy" : "Sell"} aggressor`;
    lines.push(
      `<span style="color:${trade.side === "sell" ? DOWN : UP}">● ${side}</span> ` +
        `${formatPrice(trade.price, unit)} × ${formatQty(trade.qty)} · ${escapeHtml(trade.venue)}<br/>` +
        `<span style="color:#77808f">${formatTradeTimeMs(trade.tradeAt)} · ${escapeHtml(trade.source)}</span>`,
    );
  }
  return lines.join("<br/>");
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

function lineValues(bars: Bar[], paddedLength: number): Array<number | null> {
  const values: Array<number | null> = bars.map((bar) => bar.close);
  while (values.length < paddedLength) values.push(null);
  return values;
}

function seriesFor(
  bars: Bar[],
  paddedLength: number,
  mode: ChartMode,
  activeIndex: number,
  showVolume: boolean,
): unknown[] {
  const series: unknown[] = [];
  if (mode === "line" || mode === "area") {
    series.push({
      id: "price",
      name: "Close",
      type: "line",
      showSymbol: false,
      symbol: "none",
      lineStyle: { color: ACCENT, width: 1.4 },
      itemStyle: { color: ACCENT },
      areaStyle: mode === "area" ? { color: "rgba(74, 222, 154, 0.12)" } : undefined,
      data: lineValues(bars, paddedLength),
      z: 3,
    });
  } else if (mode === "ohlc") {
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
      data: bars.map((bar, index) => ({
        value: [index, bar.open, bar.high, bar.low, bar.close],
        itemStyle: {
          stroke: bar.close >= bar.open ? UP : DOWN,
          ...(index === activeIndex ? { stroke: ACCENT } : {}),
        },
      })),
      z: 3,
    });
  } else {
    const source = mode === "heikin" ? heikinAshi(bars) : bars;
    const data: unknown[] = source.map((bar, index) => candleItem(bar, index === activeIndex));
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
    series.push({
      id: "volume",
      name: "Volume",
      type: "bar",
      xAxisIndex: 1,
      yAxisIndex: 1,
      barWidth: "58%",
      data: (() => {
        const volumeData: unknown[] = bars.map((bar) => ({
          value: bar.volume ?? 0,
          itemStyle: {
            color: bar.close >= bar.open ? "rgba(63, 191, 143, 0.38)" : "rgba(224, 90, 95, 0.38)",
          },
        }));
        for (let index = bars.length; index < paddedLength; index += 1) volumeData.push("-");
        return volumeData;
      })(),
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
  bars: Bar[],
  interval: string,
): MarkerDatum[] {
  const seconds = intervalSeconds(interval);
  if (seconds == null) return [];
  const indexByBucket = new Map<number, number>();
  bars.forEach((bar, index) => {
    if (typeof bar.time === "number") indexByBucket.set(bar.time, index);
  });
  const markers: MarkerDatum[] = [];
  for (const trade of trades) {
    const bucket = Math.floor(trade.tradeAt / 1000 / seconds) * seconds;
    const index = indexByBucket.get(bucket);
    if (index == null) continue;
    markers.push({ value: [index, trade.price], trade });
  }
  return markers.slice(-140);
}

function axisGutterFor(bars: Bar[], precision: number, lastPrice: number | null): number {
  const sample = lastPrice ?? bars[bars.length - 1]?.close ?? 0;
  return Math.min(132, Math.max(66, Math.ceil(formatPrice(sample, priceUnit(precision)).length * 6.6) + 18));
}

function baseOption(
  bars: Bar[],
  symbol: string,
  pairLabel: string | undefined,
  precision: number,
  interval: string,
  timezone: ChartTimezone,
  mode: ChartMode,
  showVolume: boolean,
  showMarkers: boolean,
  trades: VenueTrade[],
  lastPrice: number | null,
  prevClose: number | null,
  activeIndex: number,
  rightOffsetPct: number,
): EChartsCoreOption {
  const unit = priceUnit(precision);
  const seconds = intervalSeconds(interval);
  const visibleBars = Math.min(bars.length, 180);
  const padCount =
    rightOffsetPct > 0 ? Math.max(3, Math.round(visibleBars * (rightOffsetPct / 100))) : 0;
  const labels = bars.map((bar) => {
    const epoch = barEpoch(bar.time);
    if (epoch == null) return String(bar.time);
    return formatChartTime(epoch, timezone, {
      withDate: seconds != null && seconds >= 86_400,
      withSeconds: seconds != null && seconds < 60,
    });
  });
  for (let index = 0; index < padCount; index += 1) labels.push("");

  const lows = bars.map((bar) => bar.low);
  const highs = bars.map((bar) => bar.high);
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

  const volumeMax = Math.max(0, ...bars.map((bar) => bar.volume ?? 0));
  const gutter = axisGutterFor(bars, precision, lastPrice);
  const markers = showMarkers ? markerData(trades, bars, interval) : [];

  const grid = showVolume
    ? [
        { left: 12, right: gutter, top: 14, height: "60%" },
        { left: 12, right: gutter, top: "76%", height: "12%" },
      ]
    : [{ left: 12, right: gutter, top: 14, height: "74%" }];

  const xAxis = showVolume
    ? [
        {
          type: "category",
          data: labels,
          boundaryGap: true,
          axisLine: { lineStyle: { color: "#1b2028" } },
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
          axisLine: { lineStyle: { color: "#1b2028" } },
          axisTick: { show: false },
          name: timezoneLabel(timezone),
          nameLocation: "end",
          nameGap: 6,
          nameTextStyle: {
            color: "#5f6a78",
            fontFamily: MONO,
            fontSize: 8.5,
            padding: [0, 0, 0, 4],
          },
          axisLabel: {
            color: TEXT_MUTED,
            fontFamily: MONO,
            fontSize: 10,
            hideOverlap: true,
            margin: 8,
          },
          splitLine: { show: false },
          axisPointer: { label: { show: true, formatter: (value: unknown) => String(value ?? "") } },
        },
      ]
    : [
        {
          type: "category",
          data: labels,
          boundaryGap: true,
          axisLine: { lineStyle: { color: "#1b2028" } },
          axisTick: { show: false },
          name: timezoneLabel(timezone),
          nameLocation: "end",
          nameGap: 6,
          nameTextStyle: {
            color: "#5f6a78",
            fontFamily: MONO,
            fontSize: 8.5,
            padding: [0, 0, 0, 4],
          },
          axisLabel: {
            color: TEXT_MUTED,
            fontFamily: MONO,
            fontSize: 10,
            hideOverlap: true,
            margin: 8,
          },
          splitLine: { show: false },
          axisPointer: { label: { show: true, formatter: (value: unknown) => String(value ?? "") } },
        },
      ];

  const priceAxis = {
    scale: false,
    min: minimum,
    max: maximum,
    position: "right",
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { lineStyle: { color: GRID_LINE } },
    axisLabel: {
      color: TEXT_MUTED,
      fontFamily: MONO,
      fontSize: 10,
      margin: 8,
      formatter: (value: number) => formatPrice(value, unit),
    },
  };
  const volumeAxis = {
    scale: true,
    min: 0,
    max: volumeMax > 0 ? volumeMax * 1.15 : 1,
    gridIndex: 1,
    position: "right",
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { show: false },
    axisLabel: { show: false },
  };
  const yAxis = showVolume ? [priceAxis, volumeAxis] : [priceAxis];

  const series = seriesFor(bars, labels.length, mode, activeIndex, showVolume);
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
                : "#8b95a3",
        },
      })),
      tooltip: { show: true },
      z: 5,
    });
  }

  // Dedicated, silent price levels: the live price and the last completed
  // close are visually distinct and never imply an executed trade.
  const levels: unknown[] = [];
  if (lastPrice != null) {
    levels.push({
      yAxis: lastPrice,
      lineStyle: { color: ACCENT, type: "dashed", width: 1, opacity: 0.85 },
      label: {
        show: true,
        position: "insideEndTop",
        formatter: () => `Last ${formatPrice(lastPrice, unit)}`,
        color: "#07100c",
        backgroundColor: ACCENT,
        padding: [2, 4],
        borderRadius: 3,
        fontFamily: MONO,
        fontSize: 9,
      },
    });
  }
  if (prevClose != null && (lastPrice == null || Math.abs(prevClose - lastPrice) > 1e-12)) {
    levels.push({
      yAxis: prevClose,
      lineStyle: { color: "#5b6675", type: "dotted", width: 1, opacity: 0.8 },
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
      label: { backgroundColor: ACCENT, color: "#07090c", fontFamily: MONO, fontSize: 9.5 },
    },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross" },
      backgroundColor: "#0d1218",
      borderColor: "#27313d",
      borderWidth: 1,
      textStyle: { color: "#d5dbe4", fontFamily: MONO, fontSize: 11 },
      formatter: (params: unknown) =>
        tooltipFor(params, bars, symbol, pairLabel, precision, timezone),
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
}: ChartCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const followRef = useRef(follow);
  const onFollowChangeRef = useRef(onFollowChange);
  const windowRef = useRef<{ startIdx: number; endIdx: number } | null>(null);
  const programmaticRef = useRef(false);
  const barsRef = useRef(bars);
  const now = useNow(5_000);

  useEffect(() => {
    barsRef.current = bars;
  }, [bars]);

  useEffect(() => {
    followRef.current = follow;
  }, [follow]);
  useEffect(() => {
    onFollowChangeRef.current = onFollowChange;
  }, [onFollowChange]);

  const activeIndex = useMemo(() => {
    if (!bars.length) return -1;
    const last = bars[bars.length - 1];
    const epoch = barEpoch(last.time);
    const seconds = intervalSeconds(interval);
    if (seconds == null || epoch == null) return -1;
    // The last bucket is still forming when its interval has not ended yet.
    // This works for epoch bars and calendar-date daily/weekly bars alike.
    if (now === 0) return -1;
    return epoch + seconds > now / 1000 ? bars.length - 1 : -1;
  }, [bars, interval, now]);
  const [hovered, setHovered] = useState<Bar | null>(null);
  const focusRef = useRef<VenueTrade | null>(null);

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
    };
    chart.on("dataZoom", handleDataZoom);

    const handleShowTip = (event: unknown) => {
      const dataIndex = (event as { dataIndex?: number }).dataIndex;
      setHovered(
        typeof dataIndex === "number" ? (barsRef.current[dataIndex] ?? null) : null,
      );
    };
    const handleHideTip = () => {
      setHovered(null);
    };
    chart.on("showTip", handleShowTip);
    chart.on("hideTip", handleHideTip);

    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(container);

    return () => {
      observer.disconnect();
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
    const option = baseOption(
      bars,
      symbol,
      pairLabel,
      precision,
      interval,
      timezone,
      mode,
      showVolume,
      showMarkers,
      trades,
      lastPrice,
      prevClose,
      activeIndex,
      rightOffsetPct,
    );
    const total = (option.xAxis as Array<{ data: unknown[] }>)[0].data.length;
    let startPct: number;
    let endPct: number;
    if (followRef.current) {
      const visible = Math.min(total, 180);
      startPct = Math.max(0, (1 - visible / total) * 100);
      endPct = 100;
    } else if (windowRef.current) {
      startPct = Math.min(100, Math.max(0, (windowRef.current.startIdx / (total - 1)) * 100));
      endPct = Math.min(100, Math.max(startPct, (windowRef.current.endIdx / (total - 1)) * 100));
    } else {
      const visible = Math.min(total, 180);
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
    bars,
    symbol,
    pairLabel,
    precision,
    interval,
    timezone,
    mode,
    showVolume,
    showMarkers,
    trades,
    lastPrice,
    prevClose,
    activeIndex,
    rightOffsetPct,
  ]);

  // A Live control flips `follow` on: re-anchor to the newest candle without
  // touching the user's window when it is off.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !follow) return;
    const option = chart.getOption();
    const total = (option.xAxis as Array<{ data?: unknown[] }> | undefined)?.[0]?.data?.length ?? 0;
    if (total < 2) return;
    const visible = Math.min(total, 180);
    const start = Math.max(0, (1 - visible / total) * 100);
    programmaticRef.current = true;
    chart.setOption({ dataZoom: [{ start, end: 100 }] });
    windowRef.current = { startIdx: (start / 100) * (total - 1), endIdx: total - 1 };
    window.setTimeout(() => {
      programmaticRef.current = false;
    }, 0);
  }, [follow]);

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
    const bucket = Math.floor(focusTrade.tradeAt / 1000 / seconds) * seconds;
    const index = bars.findIndex((bar) => Number(bar.time) === bucket);
    if (index < 0) return;
    focusRef.current = focusTrade;
    chart.dispatchAction({ type: "showTip", seriesIndex: 0, dataIndex: index });
  }, [focusTrade, bars, interval]);

  const active = hovered ?? bars[bars.length - 1] ?? null;
  const activeIsForming = useMemo(() => {
    if (!active || now === 0) return false;
    const seconds = intervalSeconds(interval);
    const epoch = barEpoch(active.time);
    if (seconds == null || epoch == null) return false;
    return epoch + seconds > now / 1000;
  }, [active, interval, now]);
  const unit = priceUnit(precision);

  return (
    <div className="chart-canvas-wrap">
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
        </div>
      ) : null}
    </div>
  );
}
