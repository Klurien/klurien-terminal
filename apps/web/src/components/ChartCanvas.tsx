"use client";

import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  createChart,
  type CandlestickData,
  type HistogramData,
  type IPriceLine,
  type ISeriesApi,
  type MouseEventParams,
  type Time,
} from "lightweight-charts";

import type { Bar } from "@/lib/types";
import { formatCompact, formatPrice } from "@/lib/format";

interface ChartCanvasProps {
  bars: Bar[];
  symbol: string;
  precision: number;
  isIntraday: boolean;
  lastPrice?: number | null;
  lastPriceIsRealtime?: boolean;
}

function toTime(time: Bar["time"]): Time {
  return (typeof time === "number" ? time : time) as Time;
}

function asDate(time: Time): Date {
  if (typeof time === "number") return new Date(time * 1000);
  if (typeof time === "string") return new Date(`${time}T00:00:00Z`);
  return new Date(Date.UTC(time.year, time.month - 1, time.day));
}

function toBarTime(time: Time): string | number {
  if (typeof time === "number" || typeof time === "string") return time;
  return `${time.year}-${String(time.month).padStart(2, "0")}-${String(time.day).padStart(2, "0")}`;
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

function labelFor(time: Time, intraday: boolean): string {
  const date = asDate(time);
  if (intraday) return `${intradayFormatter.format(date)} ET`;
  const parts = dayFormatter.formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value ?? "";
  const month = parts.find((part) => part.type === "month")?.value ?? "";
  const day = parts.find((part) => part.type === "day")?.value ?? "";
  return `${year}-${month}-${day}`;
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
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const priceLineRef = useRef<IPriceLine | null>(null);
  const lastPriceRef = useRef(lastPrice);
  const lastPriceIsRealtimeRef = useRef(lastPriceIsRealtime);
  const [hovered, setHovered] = useState<Bar | null>(null);

  useEffect(() => {
    lastPriceRef.current = lastPrice;
    lastPriceIsRealtimeRef.current = lastPriceIsRealtime;
  }, [lastPrice, lastPriceIsRealtime]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || bars.length === 0) return;

    const chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "#0a0c0f" },
        textColor: "#77808f",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
        fontSize: 10,
        attributionLogo: true,
      },
      grid: {
        vertLines: { color: "#11151b" },
        horzLines: { color: "#11151b" },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: "#3a4250", width: 1, labelBackgroundColor: "#c9a86a" },
        horzLine: { color: "#3a4250", width: 1, labelBackgroundColor: "#c9a86a" },
      },
      rightPriceScale: {
        borderColor: "#1b2028",
        scaleMargins: { top: 0.08, bottom: 0.06 },
        entireTextOnly: true,
      },
      timeScale: {
        borderColor: "#1b2028",
        timeVisible: isIntraday,
        secondsVisible: false,
        rightOffset: 4,
        barSpacing: 7,
        minBarSpacing: 2,
        tickMarkFormatter: (time: Time) => labelFor(time, isIntraday),
      },
      localization: {
        locale: "en-US",
        priceFormatter: (price: number) =>
          formatPrice(price, precision === 4 ? "exchange_rate" : undefined),
        timeFormatter: (time: Time) => labelFor(time, isIntraday),
      },
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: "#3fbf8f",
      downColor: "#e05a5f",
      wickUpColor: "#3fbf8f",
      wickDownColor: "#e05a5f",
      borderVisible: false,
      priceLineColor: "#c9a86a",
      priceLineWidth: 1,
      priceFormat: { type: "price", precision, minMove: 1 / 10 ** precision },
    });

    const volumeSeries = chart.addSeries(
      HistogramSeries,
      {
        priceFormat: { type: "volume" },
        priceLineVisible: false,
        lastValueVisible: false,
      },
      1,
    );
    chart.panes()[1]?.setHeight(76);

    const candleData: CandlestickData<Time>[] = bars.map((bar) => ({
      time: toTime(bar.time),
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
    }));
    const volumeData: HistogramData<Time>[] = bars.map((bar) => ({
      time: toTime(bar.time),
      value: bar.volume ?? 0,
      color: bar.close >= bar.open ? "rgba(63, 191, 143, 0.42)" : "rgba(224, 90, 95, 0.42)",
    }));

    candleSeries.setData(candleData);
    volumeSeries.setData(volumeData);
    chart.timeScale().fitContent();
    seriesRef.current = candleSeries;
    if (lastPriceRef.current != null) {
      priceLineRef.current = candleSeries.createPriceLine({
        price: lastPriceRef.current,
        color: lastPriceIsRealtimeRef.current ? "#3fbf8f" : "#72a7d8",
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: lastPriceIsRealtimeRef.current ? "WS" : "QT",
      });
    }

    const handleCrosshairMove = (param: MouseEventParams<Time>) => {
      if (!param.time) {
        setHovered(null);
        return;
      }
      const candle = param.seriesData.get(candleSeries) as CandlestickData<Time> | undefined;
      const volume = param.seriesData.get(volumeSeries) as HistogramData<Time> | undefined;
      if (!candle || !("open" in candle)) {
        setHovered(null);
        return;
      }
      const time = candle.time;
      setHovered({
        time: toBarTime(time),
        open: Number(candle.open),
        high: Number(candle.high),
        low: Number(candle.low),
        close: Number(candle.close),
        adj_close: null,
        volume: volume?.value ?? null,
      });
    };
    chart.subscribeCrosshairMove(handleCrosshairMove);

    return () => {
      chart.unsubscribeCrosshairMove(handleCrosshairMove);
      chart.remove();
      seriesRef.current = null;
      priceLineRef.current = null;
      setHovered(null);
    };
  }, [bars, isIntraday, precision, symbol]);

  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const color = lastPriceIsRealtime ? "#3fbf8f" : "#72a7d8";
    const title = lastPriceIsRealtime ? "WS" : "QT";
    if (lastPrice == null) {
      if (priceLineRef.current) {
        series.removePriceLine(priceLineRef.current);
        priceLineRef.current = null;
      }
      return;
    }
    if (priceLineRef.current) {
      priceLineRef.current.applyOptions({ price: lastPrice, color, title });
    } else {
      priceLineRef.current = series.createPriceLine({
        price: lastPrice,
        color,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title,
      });
    }
  }, [lastPrice, lastPriceIsRealtime]);

  const active = hovered ?? bars[bars.length - 1] ?? null;

  return (
    <div className="chart-canvas-wrap">
      <div ref={containerRef} className="chart-canvas" aria-label={`${symbol} candlestick chart`} />
      {active ? (
        <div className="chart-legend" aria-live="off">
          <span className="legend-symbol">{symbol}</span>
          <span className="legend-label">O</span>
          <span>{formatPrice(active.open, precision === 4 ? "exchange_rate" : undefined)}</span>
          <span className="legend-label">H</span>
          <span>{formatPrice(active.high, precision === 4 ? "exchange_rate" : undefined)}</span>
          <span className="legend-label">L</span>
          <span>{formatPrice(active.low, precision === 4 ? "exchange_rate" : undefined)}</span>
          <span className="legend-label">C</span>
          <span className={active.close >= active.open ? "value-up" : "value-down"}>
            {formatPrice(active.close, precision === 4 ? "exchange_rate" : undefined)}
          </span>
          <span className="legend-label">VOL</span>
          <span>{formatCompact(active.volume)}</span>
          <span className="legend-time">{labelFor(toTime(active.time), isIntraday)}</span>
        </div>
      ) : null}
    </div>
  );
}
