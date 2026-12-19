"use client";

import { useEffect, useRef, useState } from "react";
import * as echarts from "echarts/core";
import { BarChart, CandlestickChart } from "echarts/charts";
import {
  AxisPointerComponent,
  DataZoomComponent,
  GridComponent,
  MarkLineComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsCoreOption, EChartsType } from "echarts/core";

import type { Bar } from "@/lib/types";
import { formatCompact, formatPrice } from "@/lib/format";

echarts.use([
  CandlestickChart,
  BarChart,
  GridComponent,
  TooltipComponent,
  DataZoomComponent,
  AxisPointerComponent,
  MarkLineComponent,
  CanvasRenderer,
]);

interface ChartCanvasProps {
  bars: Bar[];
  symbol: string;
  precision: number;
  isIntraday: boolean;
  lastPrice?: number | null;
  lastPriceIsRealtime?: boolean;
}

function toTime(time: Bar["time"]): string | number {
  return time;
}

function asDate(time: string | number): Date {
  if (typeof time === "number") return new Date(time * 1000);
  if (time.length <= 10) return new Date(`${time}T00:00:00Z`);
  return new Date(time);
}

const dayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "UTC",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const intradayFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function labelFor(time: string | number, intraday: boolean): string {
  const date = asDate(time);
  if (intraday) return `${intradayFormatter.format(date)} ET`;
  const parts = dayFormatter.formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value ?? "";
  const month = parts.find((part) => part.type === "month")?.value ?? "";
  const day = parts.find((part) => part.type === "day")?.value ?? "";
  return `${year}-${month}-${day}`;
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

function tooltipFor(
  params: unknown,
  bars: Bar[],
  symbol: string,
  precision: number,
  isIntraday: boolean,
): string {
  const list = Array.isArray(params) ? params : [];
  const candle = list.find(
    (item): item is { dataIndex?: number; seriesType?: string } =>
      typeof item === "object" && item !== null && "seriesType" in item && item.seriesType === "candlestick",
  );
  const index = candle?.dataIndex;
  if (index == null || !bars[index]) return "";
  const bar = bars[index];
  const unit = priceUnit(precision);
  return [
    `<b>${escapeHtml(symbol)}</b> <span style="color:#77808f">${labelFor(toTime(bar.time), isIntraday)}</span>`,
    `O ${formatPrice(bar.open, unit)} &nbsp; H ${formatPrice(bar.high, unit)}`,
    `L ${formatPrice(bar.low, unit)} &nbsp; C ${formatPrice(bar.close, unit)}`,
    `VOL ${formatCompact(bar.volume)}`,
  ].join("<br/>");
}

function chartOption(
  bars: Bar[],
  symbol: string,
  precision: number,
  isIntraday: boolean,
  lastPrice: number | null,
  lastPriceIsRealtime: boolean,
): EChartsCoreOption {
  const unit = priceUnit(precision);
  const labels = bars.map((bar) => labelFor(toTime(bar.time), isIntraday));
  const hasVolume = bars.some((bar) => bar.volume != null);
  const lineColor = lastPriceIsRealtime ? "#3fbf8f" : "#72a7d8";
  const lineTitle = lastPriceIsRealtime ? "WS" : "QT";
  const visibleBars = 180;
  const start = bars.length > visibleBars ? 100 - (visibleBars / bars.length) * 100 : 0;

  return {
    animation: false,
    backgroundColor: "transparent",
    axisPointer: {
      link: [{ xAxisIndex: "all" }],
      label: { backgroundColor: "#4ade9a", color: "#07090c" },
    },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross" },
      backgroundColor: "#0b0f14",
      borderColor: "#28313d",
      borderWidth: 1,
      textStyle: {
        color: "#d5dbe4",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
        fontSize: 10,
      },
      formatter: (params: unknown) => tooltipFor(params, bars, symbol, precision, isIntraday),
    },
    grid: [
      // Leave a real gutter for the price scale and the last-price tag so
      // neither is clipped, and reserve the bottom band for labels + slider.
      { left: 12, right: 88, top: 14, height: "58%" },
      { left: 12, right: 88, top: "74%", height: "12%" },
    ],
    xAxis: [
      {
        type: "category",
        data: labels,
        boundaryGap: true,
        axisLine: { lineStyle: { color: "#1b2028" } },
        axisTick: { show: false },
        axisLabel: { show: false },
        splitLine: { show: false },
        min: "dataMin",
        max: "dataMax",
      },
      {
        type: "category",
        gridIndex: 1,
        data: labels,
        boundaryGap: true,
        axisLine: { lineStyle: { color: "#1b2028" } },
        axisTick: { show: false },
        axisLabel: {
          color: "#8b95a3",
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          fontSize: 10,
          hideOverlap: true,
        },
        splitLine: { show: false },
        min: "dataMin",
        max: "dataMax",
      },
    ],
    yAxis: [
      {
        scale: true,
        position: "right",
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: "#11151b" } },
        axisLabel: {
          color: "#8b95a3",
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          fontSize: 10,
          margin: 8,
          formatter: (value: number) => formatPrice(value, unit),
        },
      },
      {
        scale: true,
        gridIndex: 1,
        position: "right",
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { show: false },
      },
    ],
    dataZoom: [
      { type: "inside", xAxisIndex: [0, 1], start, end: 100 },
      {
        type: "slider",
        xAxisIndex: [0, 1],
        start,
        end: 100,
        bottom: 2,
        height: 15,
        borderColor: "#1b2028",
        backgroundColor: "#0a0d11",
        fillerColor: "rgba(74, 222, 154, 0.12)",
        handleStyle: { color: "#2f7a5c", borderColor: "#4ade9a" },
        moveHandleStyle: { color: "#2f7a5c" },
        dataBackground: {
          lineStyle: { color: "#28313d" },
          areaStyle: { color: "#121821" },
        },
        selectedDataBackground: {
          lineStyle: { color: "#4ade9a" },
          areaStyle: { color: "rgba(74, 222, 154, 0.16)" },
        },
        textStyle: { color: "#4f5967", fontSize: 9 },
      },
    ],
    series: [
      {
        id: "candles",
        name: symbol,
        type: "candlestick",
        data: bars.map((bar) => [bar.open, bar.close, bar.low, bar.high]),
        itemStyle: {
          color: "#3fbf8f",
          color0: "#e05a5f",
          borderColor: "#3fbf8f",
          borderColor0: "#e05a5f",
        },
        markLine: {
          symbol: "none",
          silent: true,
          animation: false,
          lineStyle: { color: lineColor, type: "dashed", width: 1 },
          label: {
            show: lastPrice != null,
            position: "end",
            formatter: lastPrice != null ? `${lineTitle} ${formatPrice(lastPrice, unit)}` : "",
            color: lineColor,
            fontSize: 10,
            distance: 6,
            padding: [2, 5],
            borderRadius: 3,
            backgroundColor: "#070b0f",
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          },
          data: lastPrice != null ? [{ yAxis: lastPrice }] : [],
        },
      },
      {
        id: "volume",
        name: "Volume",
        type: "bar",
        xAxisIndex: 1,
        yAxisIndex: 1,
        barWidth: "60%",
        data: hasVolume
          ? bars.map((bar) => ({
              value: bar.volume ?? 0,
              itemStyle: {
                color:
                  bar.close >= bar.open ? "rgba(63, 191, 143, 0.42)" : "rgba(224, 90, 95, 0.42)",
              },
            }))
          : [],
      },
    ],
  };
}

export default function ChartCanvas({
  bars,
  symbol,
  precision,
  isIntraday,
  lastPrice = null,
  lastPriceIsRealtime = false,
}: ChartCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const barsRef = useRef(bars);
  const lastPriceRef = useRef(lastPrice);
  const lastPriceIsRealtimeRef = useRef(lastPriceIsRealtime);
  const [hovered, setHovered] = useState<Bar | null>(null);

  useEffect(() => {
    barsRef.current = bars;
  }, [bars]);

  useEffect(() => {
    lastPriceRef.current = lastPrice;
    lastPriceIsRealtimeRef.current = lastPriceIsRealtime;
  }, [lastPrice, lastPriceIsRealtime]);

  useEffect(() => {
    const container = containerRef.current;
    const initialBars = barsRef.current;
    if (!container || initialBars.length === 0) return;

    const chart = echarts.init(container, undefined, { renderer: "canvas" });
    chartRef.current = chart;
    chart.setOption(
      chartOption(
        initialBars,
        symbol,
        precision,
        isIntraday,
        lastPriceRef.current,
        lastPriceIsRealtimeRef.current,
      ),
    );

    const handleShowTip = (event: unknown) => {
      const index = (event as { dataIndex?: number }).dataIndex;
      setHovered(typeof index === "number" ? (barsRef.current[index] ?? null) : null);
    };
    const handleHideTip = () => setHovered(null);
    chart.on("showTip", handleShowTip);
    chart.on("hideTip", handleHideTip);

    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(container);

    return () => {
      observer.disconnect();
      chart.off("showTip", handleShowTip);
      chart.off("hideTip", handleHideTip);
      chart.dispose();
      chartRef.current = null;
      setHovered(null);
    };
  }, [isIntraday, precision, symbol]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const labels = bars.map((bar) => labelFor(toTime(bar.time), isIntraday));
    const hasVolume = bars.some((bar) => bar.volume != null);
    chart.setOption({
      xAxis: [{ data: labels }, { data: labels }],
      tooltip: {
        formatter: (params: unknown) => tooltipFor(params, bars, symbol, precision, isIntraday),
      },
      series: [
        {
          id: "candles",
          data: bars.map((bar) => [bar.open, bar.close, bar.low, bar.high]),
        },
        {
          id: "volume",
          data: hasVolume
            ? bars.map((bar) => ({
                value: bar.volume ?? 0,
                itemStyle: {
                  color:
                    bar.close >= bar.open ? "rgba(63, 191, 143, 0.42)" : "rgba(224, 90, 95, 0.42)",
                },
              }))
            : [],
        },
      ],
    });
  }, [bars, isIntraday, precision, symbol]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const unit = priceUnit(precision);
    const lineColor = lastPriceIsRealtime ? "#3fbf8f" : "#72a7d8";
    const lineTitle = lastPriceIsRealtime ? "WS" : "QT";
    chart.setOption({
      series: [
        {
          id: "candles",
          markLine: {
            symbol: "none",
            silent: true,
            animation: false,
            lineStyle: { color: lineColor, type: "dashed", width: 1 },
            label: {
              show: lastPrice != null,
              position: "end",
              formatter: lastPrice != null ? `${lineTitle} ${formatPrice(lastPrice, unit)}` : "",
              color: lineColor,
              fontSize: 9,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
            },
            data: lastPrice != null ? [{ yAxis: lastPrice }] : [],
          },
        },
      ],
    });
  }, [lastPrice, lastPriceIsRealtime, precision]);

  const active = hovered ?? bars[bars.length - 1] ?? null;

  return (
    <div className="chart-canvas-wrap">
      <div ref={containerRef} className="chart-canvas" aria-label={`${symbol} candlestick chart`} />
      {active ? (
        <div className="chart-legend" aria-live="off">
          <span className="legend-symbol">{symbol}</span>
          <span className="legend-label">O</span>
          <span>{formatPrice(active.open, priceUnit(precision))}</span>
          <span className="legend-label">H</span>
          <span>{formatPrice(active.high, priceUnit(precision))}</span>
          <span className="legend-label">L</span>
          <span>{formatPrice(active.low, priceUnit(precision))}</span>
          <span className="legend-label">C</span>
          <span className={active.close >= active.open ? "value-up" : "value-down"}>
            {formatPrice(active.close, priceUnit(precision))}
          </span>
          <span className="legend-label">VOL</span>
          <span>{formatCompact(active.volume)}</span>
          <span className="legend-time">{labelFor(toTime(active.time), isIntraday)}</span>
        </div>
      ) : null}
    </div>
  );
}
