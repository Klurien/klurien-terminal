import { barEpoch } from "@/lib/chartConfig";
import type { Bar } from "@/lib/types";

import { alignedReturns, correlationMatrix } from "./stats";
import type { BookSnapshot, SeriesGroup, ThreeScene, VizDataset, VizDefinition } from "./types";

type Option = Record<string, unknown>;

const ACCENT = "#f2f2f2";
const UP = "#3fb968";
const DOWN = "#f0616d";
const WARN = "#d9a757";
const MUTED = "#949494";
const BORDER = "#333333";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const GRID = { left: 52, right: 14, top: 20, bottom: 28 };

function axisOption(xLabels: string[], series: Option[]): Option {
  return {
    animation: false,
    grid: GRID,
    tooltip: { trigger: "axis" },
    xAxis: {
      type: "category",
      data: xLabels,
      boundaryGap: true,
      axisLabel: { color: MUTED, fontSize: 9, hideOverlap: true },
      axisLine: { lineStyle: { color: BORDER } },
    },
    yAxis: {
      type: "value",
      scale: true,
      axisLabel: { color: MUTED, fontSize: 9 },
      splitLine: { lineStyle: { color: "rgba(51, 51, 51, 0.5)" } },
    },
    series,
  };
}

function valueOption(xLabel: string, yLabel: string, series: Option[]): Option {
  return {
    animation: false,
    grid: GRID,
    tooltip: { trigger: "item" },
    xAxis: {
      type: "value",
      name: xLabel,
      nameTextStyle: { color: MUTED, fontSize: 9 },
      axisLabel: { color: MUTED, fontSize: 9 },
      splitLine: { lineStyle: { color: "rgba(51, 51, 51, 0.5)" } },
    },
    yAxis: {
      type: "value",
      name: yLabel,
      nameTextStyle: { color: MUTED, fontSize: 9 },
      axisLabel: { color: MUTED, fontSize: 9 },
      splitLine: { lineStyle: { color: "rgba(51, 51, 51, 0.5)" } },
    },
    series,
  };
}

function barLabels(bars: Bar[]): string[] {
  const first = bars.length ? barEpoch(bars[0].time) : null;
  const last = bars.length ? barEpoch(bars[bars.length - 1].time) : null;
  const span = first != null && last != null ? last - first : 0;
  const daily = span > 2 * 86_400;
  return bars.map((bar, index) => {
    const epoch = barEpoch(bar.time);
    if (epoch == null) return String(bar.time ?? index);
    const iso = new Date(epoch * 1000).toISOString();
    return daily ? iso.slice(5, 10) : iso.slice(11, 16);
  });
}

/* --------------------------------------------------------------- indicators */

function sma(values: number[], window: number): Array<number | null> {
  return values.map((_, index) => {
    if (index < window - 1) return null;
    let sum = 0;
    for (let cursor = index - window + 1; cursor <= index; cursor += 1) sum += values[cursor];
    return sum / window;
  });
}

function ema(values: number[], period: number): Array<number | null> {
  const k = 2 / (period + 1);
  let previous: number | null = null;
  return values.map((value) => {
    previous = previous == null ? value : value * k + previous * (1 - k);
    return previous;
  });
}

function rollingStd(values: number[], window: number): Array<number | null> {
  return values.map((_, index) => {
    if (index < window - 1) return null;
    const slice = values.slice(index - window + 1, index + 1);
    const average = slice.reduce((sum, value) => sum + value, 0) / slice.length;
    const variance =
      slice.reduce((sum, value) => sum + (value - average) ** 2, 0) / Math.max(1, slice.length - 1);
    return Math.sqrt(variance);
  });
}

function zscore(values: number[], window: number): Array<number | null> {
  const average = sma(values, window);
  const deviation = rollingStd(values, window);
  return values.map((value, index) => {
    const mean = average[index];
    const sigma = deviation[index];
    if (mean == null || sigma == null || sigma === 0) return null;
    return (value - mean) / sigma;
  });
}

function rsi(values: number[], period = 14): Array<number | null> {
  const output: Array<number | null> = values.map(() => null);
  if (values.length <= period) return output;
  let gains = 0;
  let losses = 0;
  for (let index = 1; index <= period; index += 1) {
    const delta = values[index] - values[index - 1];
    if (delta >= 0) gains += delta;
    else losses -= delta;
  }
  let averageGain = gains / period;
  let averageLoss = losses / period;
  output[period] = averageLoss === 0 ? 100 : 100 - 100 / (1 + averageGain / averageLoss);
  for (let index = period + 1; index < values.length; index += 1) {
    const delta = values[index] - values[index - 1];
    averageGain = (averageGain * (period - 1) + Math.max(0, delta)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(0, -delta)) / period;
    output[index] =
      averageLoss === 0 ? 100 : 100 - 100 / (1 + averageGain / averageLoss);
  }
  return output;
}

function vwapOf(bars: Bar[]): Array<number | null> {
  let priceVolume = 0;
  let volume = 0;
  return bars.map((bar) => {
    const typical = (bar.high + bar.low + bar.close) / 3;
    const size = bar.volume ?? 0;
    priceVolume += typical * size;
    volume += size;
    return volume > 0 ? priceVolume / volume : null;
  });
}

function returnsPct(values: number[]): Array<number | null> {
  return values.map((value, index) => {
    if (index === 0 || values[index - 1] === 0) return null;
    return ((value - values[index - 1]) / values[index - 1]) * 100;
  });
}

function cumulativePct(values: number[]): number[] {
  const first = values.find((value) => value !== 0) ?? 1;
  return values.map((value) => (value / first - 1) * 100);
}

function drawdownPct(values: number[]): number[] {
  let peak = -Infinity;
  return values.map((value) => {
    peak = Math.max(peak, value);
    return peak > 0 ? (value / peak - 1) * 100 : 0;
  });
}

/* ------------------------------------------------------------------ metrics */

interface MetricSpec {
  key: string;
  label: string;
  hint: string;
  values: (bars: Bar[]) => Array<number | null>;
}

const METRICS: MetricSpec[] = [
  { key: "close", label: "Close", hint: "Provider close per bar.", values: (bars) => bars.map((bar) => bar.close) },
  { key: "open", label: "Open", hint: "Provider open per bar.", values: (bars) => bars.map((bar) => bar.open) },
  { key: "high", label: "High", hint: "Provider high per bar.", values: (bars) => bars.map((bar) => bar.high) },
  { key: "low", label: "Low", hint: "Provider low per bar.", values: (bars) => bars.map((bar) => bar.low) },
  { key: "volume", label: "Volume", hint: "Provider-reported bar volume.", values: (bars) => bars.map((bar) => bar.volume ?? null) },
  { key: "range", label: "High − low", hint: "Intrabar range, a realized-volatility proxy.", values: (bars) => bars.map((bar) => bar.high - bar.low) },
  { key: "typical", label: "Typical price", hint: "(High + low + close) / 3.", values: (bars) => bars.map((bar) => (bar.high + bar.low + bar.close) / 3) },
  { key: "median", label: "Median price", hint: "(High + low) / 2.", values: (bars) => bars.map((bar) => (bar.high + bar.low) / 2) },
  { key: "body", label: "Candle body", hint: "Close − open: signed intrabar move.", values: (bars) => bars.map((bar) => bar.close - bar.open) },
  { key: "returns", label: "Returns %", hint: "Simple close-to-close return, percent.", values: (bars) => returnsPct(bars.map((bar) => bar.close)) },
  { key: "cumulative", label: "Cumulative return %", hint: "Close rebased to the first bar, percent.", values: (bars) => cumulativePct(bars.map((bar) => bar.close)) },
  { key: "drawdown", label: "Drawdown %", hint: "Distance from the running peak close, percent.", values: (bars) => drawdownPct(bars.map((bar) => bar.close)) },
  { key: "sma20", label: "SMA 20", hint: "Simple moving average of close, 20 bars.", values: (bars) => sma(bars.map((bar) => bar.close), 20) },
  { key: "ema12", label: "EMA 12", hint: "Exponential moving average of close, 12 bars.", values: (bars) => ema(bars.map((bar) => bar.close), 12) },
  { key: "vwap", label: "VWAP", hint: "Cumulative typical-price × volume / volume.", values: (bars) => vwapOf(bars) },
  { key: "vol20", label: "Rolling σ 20", hint: "Sample standard deviation of the last 20 closes.", values: (bars) => rollingStd(bars.map((bar) => bar.close), 20) },
  { key: "zscore20", label: "Z-score 20", hint: "Close vs its 20-bar mean, in standard deviations.", values: (bars) => zscore(bars.map((bar) => bar.close), 20) },
  { key: "rsi14", label: "RSI 14", hint: "Wilder relative strength index on close, 14 bars.", values: (bars) => rsi(bars.map((bar) => bar.close)) },
];

/* -------------------------------------------------------------------- forms */

interface FormSpec {
  key: string;
  label: string;
  hint: string;
  apply: (name: string, xLabels: string[], values: Array<number | null>) => Option;
}

const FORMS: FormSpec[] = [
  {
    key: "line",
    label: "Line",
    hint: "Connected line; missing values stay gaps.",
    apply: (name, x, values) =>
      axisOption(x, [
        {
          name,
          type: "line",
          data: values,
          showSymbol: false,
          connectNulls: false,
          lineStyle: { width: 1.4, color: ACCENT },
          itemStyle: { color: ACCENT },
        },
      ]),
  },
  {
    key: "area",
    label: "Area",
    hint: "Line with a filled area under it.",
    apply: (name, x, values) =>
      axisOption(x, [
        {
          name,
          type: "line",
          data: values,
          showSymbol: false,
          connectNulls: false,
          lineStyle: { width: 1.4, color: ACCENT },
          itemStyle: { color: ACCENT },
          areaStyle: { color: "rgba(255, 255, 255, 0.087)" },
        },
      ]),
  },
  {
    key: "step",
    label: "Step",
    hint: "Step line: each value holds until the next observation.",
    apply: (name, x, values) =>
      axisOption(x, [
        {
          name,
          type: "line",
          data: values,
          step: "middle",
          showSymbol: false,
          connectNulls: false,
          lineStyle: { width: 1.4, color: ACCENT },
          itemStyle: { color: ACCENT },
        },
      ]),
  },
  {
    key: "bars",
    label: "Bars",
    hint: "One bar per observation.",
    apply: (name, x, values) =>
      axisOption(x, [
        { name, type: "bar", data: values, itemStyle: { color: ACCENT } },
      ]),
  },
  {
    key: "points",
    label: "Points",
    hint: "Unconnected points; no line implies continuity.",
    apply: (name, x, values) =>
      axisOption(x, [
        { name, type: "scatter", data: values, symbolSize: 4, itemStyle: { color: ACCENT } },
      ]),
  },
];

/* ------------------------------------------------------------- other models */

function tradeLabels(dataset: Extract<VizDataset, { kind: "trades" }>): string[] {
  return dataset.trades.map((trade) => new Date(trade.tradeAt).toISOString().slice(11, 19));
}

function extraDefinitions(): VizDefinition[] {
  const definitions: VizDefinition[] = [];

  definitions.push({
    id: "live-trade-prints",
    label: "Trade prints · points",
    family: "microstructure",
    description: "Every executed print as a point, sized by quantity and coloured by aggressor.",
    method:
      "X is exchange trade time, Y is trade price, dot size scales with reported quantity, colour is the venue-reported aggressor side. Unsided prints are grey.",
    methodVersion: "1",
    dataRequirements: ["Trade-level data"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "trades" && dataset.trades.length > 0
        ? { ok: true }
        : { ok: false, reason: "Needs at least one executed print from the live tape." },
    build: (dataset) => {
      if (dataset.kind !== "trades") throw new Error("trades required");
      const x = tradeLabels(dataset);
      const data = dataset.trades.map((trade, index) => ({
        value: [index, trade.price],
        symbolSize: Math.max(3, Math.min(18, Math.sqrt(Math.max(trade.qty, 0)) * 6)),
        itemStyle: {
          color:
            trade.side === "buy" ? UP : trade.side === "sell" ? DOWN : MUTED,
        },
      }));
      return {
        kind: "echarts",
        title: "Trade prints · points",
        note: `${dataset.trades.length} prints · size = quantity · colour = venue aggressor`,
        option: axisOption(x, [{ name: "print", type: "scatter", data }]),
      };
    },
  });

  definitions.push({
    id: "live-aggressor-volume",
    label: "Aggressor volume · bars",
    family: "microstructure",
    description: "Buy- and sell-aggressor volume over equal time buckets.",
    method:
      "Trades are bucketed by time; quantity is summed per venue-reported side. Unsided prints are excluded and noted.",
    methodVersion: "1",
    dataRequirements: ["Trade-level data with aggressor side"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "trades" && dataset.trades.some((trade) => trade.side != null)
        ? { ok: true }
        : { ok: false, reason: "Needs trades with a venue-reported aggressor side." },
    build: (dataset) => {
      if (dataset.kind !== "trades") throw new Error("trades required");
      const sided = dataset.trades.filter((trade) => trade.side != null);
      const buckets = Math.min(16, Math.max(4, Math.ceil(sided.length / 20)));
      const first = sided[0]?.tradeAt ?? 0;
      const last = sided[sided.length - 1]?.tradeAt ?? first;
      const width = Math.max(1, (last - first) / buckets);
      const labels: string[] = [];
      const buy: number[] = Array.from({ length: buckets }, () => 0);
      const sell: number[] = Array.from({ length: buckets }, () => 0);
      for (let index = 0; index < buckets; index += 1) {
        labels.push(new Date(first + width * (index + 0.5)).toISOString().slice(11, 19));
      }
      for (const trade of sided) {
        const bucket = Math.min(buckets - 1, Math.max(0, Math.floor((trade.tradeAt - first) / width)));
        if (trade.side === "buy") buy[bucket] += trade.qty;
        else sell[bucket] += trade.qty;
      }
      return {
        kind: "echarts",
        title: "Aggressor volume · bars",
        note: `${sided.length} sided prints · ${dataset.trades.length - sided.length} excluded without a side`,
        option: axisOption(labels, [
          { name: "buy", type: "bar", stack: "volume", data: buy, itemStyle: { color: UP } },
          { name: "sell", type: "bar", stack: "volume", data: sell, itemStyle: { color: DOWN } },
        ]),
      };
    },
  });

  definitions.push({
    id: "live-aggressor-share",
    label: "Aggressor share · pie",
    family: "microstructure",
    description: "Share of aggressor volume that was buying versus selling.",
    method:
      "Quantity summed by venue-reported aggressor side. This is flow, not open interest or positioning.",
    methodVersion: "1",
    dataRequirements: ["Trade-level data with aggressor side"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "trades" && dataset.trades.some((trade) => trade.side != null)
        ? { ok: true }
        : { ok: false, reason: "Needs trades with a venue-reported aggressor side." },
    build: (dataset) => {
      if (dataset.kind !== "trades") throw new Error("trades required");
      const buy = dataset.trades
        .filter((trade) => trade.side === "buy")
        .reduce((sum, trade) => sum + trade.qty, 0);
      const sell = dataset.trades
        .filter((trade) => trade.side === "sell")
        .reduce((sum, trade) => sum + trade.qty, 0);
      const unsided = dataset.trades.filter((trade) => trade.side == null).length;
      return {
        kind: "echarts",
        title: "Aggressor share · pie",
        note: `Buy ${buy.toFixed(4)} · sell ${sell.toFixed(4)} · ${unsided} unsided prints excluded`,
        option: {
          animation: false,
          tooltip: { trigger: "item" },
          legend: { bottom: 0, textStyle: { color: MUTED, fontSize: 9 } },
          series: [
            {
              type: "pie",
              radius: ["42%", "70%"],
              center: ["50%", "45%"],
              label: { color: MUTED, fontSize: 9 },
              data: [
                { name: "Buy aggressor", value: buy, itemStyle: { color: UP } },
                { name: "Sell aggressor", value: sell, itemStyle: { color: DOWN } },
              ],
            },
          ],
        },
      };
    },
  });

  definitions.push({
    id: "live-volume-by-minute",
    label: "Traded volume · time buckets",
    family: "microstructure",
    description: "Total traded quantity per minute.",
    method: "Quantity summed into one-minute buckets by exchange trade time. No side inference.",
    methodVersion: "1",
    dataRequirements: ["Trade-level data"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "trades" && dataset.trades.length > 1
        ? { ok: true }
        : { ok: false, reason: "Needs at least two executed prints." },
    build: (dataset) => {
      if (dataset.kind !== "trades") throw new Error("trades required");
      const buckets = new Map<string, number>();
      for (const trade of dataset.trades) {
        const key = new Date(trade.tradeAt).toISOString().slice(11, 16);
        buckets.set(key, (buckets.get(key) ?? 0) + trade.qty);
      }
      const labels = [...buckets.keys()].sort();
      return {
        kind: "echarts",
        title: "Traded volume · time buckets",
        note: `${dataset.trades.length} prints · one-minute buckets · exchange time`,
        option: axisOption(labels, [
          {
            name: "qty",
            type: "line",
            data: labels.map((label) => buckets.get(label) ?? 0),
            areaStyle: { color: "rgba(255, 255, 255, 0.099)" },
            lineStyle: { color: ACCENT },
            itemStyle: { color: ACCENT },
          },
        ]),
      };
    },
  });

  definitions.push({
    id: "live-book-ladder",
    label: "Book ladder · horizontal bars",
    family: "microstructure",
    description: "Resting size at each visible price level.",
    method:
      "Top levels of the live L2 snapshot; bid and ask size are drawn separately. Displayed liquidity is not executed volume.",
    methodVersion: "1",
    dataRequirements: ["Live order-book snapshot"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "depth" && dataset.bids.length + dataset.asks.length > 1
        ? { ok: true }
        : { ok: false, reason: "Needs a live order-book snapshot." },
    build: (dataset) => {
      if (dataset.kind !== "depth") throw new Error("depth required");
      const bids = dataset.bids.slice(0, 8);
      const asks = dataset.asks.slice(0, 8).reverse();
      const levels = [...asks, ...bids];
      return {
        kind: "echarts",
        title: "Book ladder · horizontal bars",
        note: `${bids.length} bid levels · ${asks.length} ask levels · displayed size`,
        option: {
          animation: false,
          grid: { left: 76, right: 16, top: 12, bottom: 24 },
          tooltip: { trigger: "axis" },
          xAxis: {
            type: "value",
            axisLabel: { color: MUTED, fontSize: 9 },
            splitLine: { lineStyle: { color: "rgba(51, 51, 51, 0.5)" } },
          },
          yAxis: {
            type: "category",
            data: levels.map((level) => level.price.toFixed(2)),
            axisLabel: { color: MUTED, fontSize: 8 },
            axisLine: { lineStyle: { color: BORDER } },
          },
          series: [
            {
              name: "size",
              type: "bar",
              data: levels.map((level) => ({
                value: level.size,
                itemStyle: {
                  color: levels.indexOf(level) < asks.length ? "rgba(240,97,109,0.65)" : "rgba(63,185,104,0.65)",
                },
              })),
            },
          ],
        },
      };
    },
  });

  definitions.push({
    id: "live-book-depth-curve",
    label: "Cumulative depth · curve",
    family: "microstructure",
    description: "Cumulative bid and ask liquidity against price.",
    method:
      "Levels are sorted from the touch outward and summed. Price is the level price, not a continuous surface.",
    methodVersion: "1",
    dataRequirements: ["Live order-book snapshot"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "depth" && dataset.bids.length + dataset.asks.length > 1
        ? { ok: true }
        : { ok: false, reason: "Needs a live order-book snapshot." },
    build: (dataset) => {
      if (dataset.kind !== "depth") throw new Error("depth required");
      let bidTotal = 0;
      const bids = [...dataset.bids]
        .sort((left, right) => right.price - left.price)
        .map((level) => {
          bidTotal += level.size;
          return [level.price, bidTotal];
        });
      let askTotal = 0;
      const asks = [...dataset.asks]
        .sort((left, right) => left.price - right.price)
        .map((level) => {
          askTotal += level.size;
          return [level.price, askTotal];
        });
      return {
        kind: "echarts",
        title: "Cumulative depth · curve",
        note: `${bids.length} bid levels · ${asks.length} ask levels · displayed liquidity`,
        option: valueOption("price", "cumulative size", [
          { name: "bids", type: "line", data: bids, color: UP, step: "end", showSymbol: false },
          { name: "asks", type: "line", data: asks, color: DOWN, step: "end", showSymbol: false },
        ]),
      };
    },
  });

  definitions.push({
    id: "live-book-totals",
    label: "Bid vs ask liquidity · bars",
    family: "microstructure",
    description: "Total displayed size on each side of the book.",
    method: "Sums the visible L2 levels per side. A snapshot, not a time series.",
    methodVersion: "1",
    dataRequirements: ["Live order-book snapshot"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "depth" && dataset.bids.length + dataset.asks.length > 1
        ? { ok: true }
        : { ok: false, reason: "Needs a live order-book snapshot." },
    build: (dataset) => {
      if (dataset.kind !== "depth") throw new Error("depth required");
      const bid = dataset.bids.reduce((sum, level) => sum + level.size, 0);
      const ask = dataset.asks.reduce((sum, level) => sum + level.size, 0);
      return {
        kind: "echarts",
        title: "Bid vs ask liquidity · bars",
        note: `${dataset.bids.length} bid levels · ${dataset.asks.length} ask levels · snapshot`,
        option: axisOption(["Bids", "Asks"], [
          {
            name: "size",
            type: "bar",
            data: [
              { value: bid, itemStyle: { color: UP } },
              { value: ask, itemStyle: { color: DOWN } },
            ],
          },
        ]),
      };
    },
  });

  definitions.push({
    id: "live-book-mid",
    label: "Mid price · session",
    family: "microstructure",
    description: "Midpoint of the best bid and ask across the recording.",
    method: "Mid = (best bid + best ask) / 2 per recorded snapshot. Forward-only.",
    methodVersion: "1",
    dataRequirements: ["Recorded live order-book snapshots"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "bookhistory" && dataset.snapshots.length >= 3
        ? { ok: true }
        : { ok: false, reason: "Recording the live book… a few snapshots are needed." },
    build: (dataset) => {
      if (dataset.kind !== "bookhistory") throw new Error("book history required");
      const points = dataset.snapshots
        .map((snapshot) => {
          const bid = snapshot.bids.length ? Math.max(...snapshot.bids.map((level) => level.price)) : null;
          const ask = snapshot.asks.length ? Math.min(...snapshot.asks.map((level) => level.price)) : null;
          return bid != null && ask != null ? { at: snapshot.at, value: (bid + ask) / 2 } : null;
        })
        .filter((point): point is { at: number; value: number } => point != null);
      if (points.length < 2) throw new Error("not enough mid points");
      return {
        kind: "echarts",
        title: "Mid price · session",
        note: `${points.length} samples · forward recording`,
        option: axisOption(
          points.map((point) => new Date(point.at).toISOString().slice(11, 19)),
          [
            {
              name: "mid",
              type: "line",
              data: points.map((point) => point.value),
              showSymbol: false,
              lineStyle: { color: ACCENT },
              itemStyle: { color: ACCENT },
            },
          ],
        ),
      };
    },
  });

  definitions.push({
    id: "live-book-imbalance",
    label: "Book imbalance · session",
    family: "microstructure",
    description: "Normalized bid-minus-ask displayed size over time.",
    method:
      "Imbalance = (bid size − ask size) / (bid size + ask size) × 100 per snapshot. Positive means more displayed bids.",
    methodVersion: "1",
    dataRequirements: ["Recorded live order-book snapshots"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "bookhistory" && dataset.snapshots.length >= 3
        ? { ok: true }
        : { ok: false, reason: "Recording the live book… a few snapshots are needed." },
    build: (dataset) => {
      if (dataset.kind !== "bookhistory") throw new Error("book history required");
      const points = dataset.snapshots.map((snapshot) => {
        const bid = snapshot.bids.reduce((sum, level) => sum + level.size, 0);
        const ask = snapshot.asks.reduce((sum, level) => sum + level.size, 0);
        const total = bid + ask;
        return { at: snapshot.at, value: total > 0 ? ((bid - ask) / total) * 100 : 0 };
      });
      return {
        kind: "echarts",
        title: "Book imbalance · session",
        note: `${points.length} samples · percent of displayed size · forward recording`,
        option: axisOption(
          points.map((point) => new Date(point.at).toISOString().slice(11, 19)),
          [
            {
              name: "imbalance %",
              type: "line",
              data: points.map((point) => point.value),
              showSymbol: false,
              lineStyle: { color: WARN },
              itemStyle: { color: WARN },
              areaStyle: { color: "rgba(217,167,87,0.12)" },
            },
          ],
        ),
      };
    },
  });

  definitions.push({
    id: "live-spread-distribution",
    label: "Spread distribution · bars",
    family: "microstructure",
    description: "How often each spread width occurred during the recording.",
    method:
      "Spread in basis points per snapshot, binned into equal-width buckets. Counts only; no smoothing.",
    methodVersion: "1",
    dataRequirements: ["Recorded live order-book snapshots"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "bookhistory" && dataset.snapshots.length >= 5
        ? { ok: true }
        : { ok: false, reason: "Recording the live book… a few snapshots are needed." },
    build: (dataset) => {
      if (dataset.kind !== "bookhistory") throw new Error("book history required");
      const values: number[] = [];
      for (const snapshot of dataset.snapshots) {
        if (!snapshot.bids.length || !snapshot.asks.length) continue;
        const bid = Math.max(...snapshot.bids.map((level) => level.price));
        const ask = Math.min(...snapshot.asks.map((level) => level.price));
        const mid = (bid + ask) / 2;
        if (ask > bid && mid > 0) values.push(((ask - bid) / mid) * 10_000);
      }
      if (values.length < 2) throw new Error("not enough spread samples");
      const min = Math.min(...values);
      const max = Math.max(...values);
      const bins = 10;
      const width = (max - min) / bins || 1;
      const counts = Array.from({ length: bins }, () => 0);
      for (const value of values) {
        counts[Math.min(bins - 1, Math.floor((value - min) / width))] += 1;
      }
      return {
        kind: "echarts",
        title: "Spread distribution · bars",
        note: `${values.length} samples · ${min.toFixed(2)}–${max.toFixed(2)} bps`,
        option: axisOption(
          counts.map((_, index) => `${(min + index * width).toFixed(1)}`),
          [{ name: "count", type: "bar", data: counts, itemStyle: { color: ACCENT } }],
        ),
      };
    },
  });

  const pairMetric = (
    id: string,
    label: string,
    description: string,
    method: string,
    compute: (group: SeriesGroup) => number | null,
  ): VizDefinition => ({
    id,
    label,
    family: "multivariate",
    description,
    method,
    methodVersion: "1",
    dataRequirements: ["Series with one or more groups"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "series" && dataset.groups.length > 0
        ? { ok: true }
        : { ok: false, reason: "Needs at least one aligned series group." },
    build: (dataset) => {
      if (dataset.kind !== "series") throw new Error("series required");
      const rows = dataset.groups.map((group) => ({
        label: group.label,
        value: compute(group),
      }));
      if (rows.every((row) => row.value == null)) throw new Error("no computable values");
      return {
        kind: "echarts",
        title: label,
        note: `${rows.length} series · computed from aligned closes`,
        option: axisOption(
          rows.map((row) => row.label),
          [
            {
              name: label,
              type: "bar",
              data: rows.map((row) => row.value),
              itemStyle: { color: ACCENT },
            },
          ],
        ),
      };
    },
  });

  definitions.push(
    pairMetric(
      "live-pair-return",      "Pair total return · bars",
      "Total close-to-close return per pair.",
      "Last close / first close − 1, percent. Alignment is the group's own points.",
      (group) => {
        if (group.points.length < 2) return null;
        const first = group.points[0].value;
        const last = group.points[group.points.length - 1].value;
        return first !== 0 ? ((last - first) / first) * 100 : null;
      },
    ),
    pairMetric(
      "live-pair-volatility",
      "Pair volatility · bars",
      "Standard deviation of returns per pair.",
      "Sample standard deviation (n−1) of simple returns, percent per observation.",
      (group) => {
        const values = group.points.map((point) => point.value);
        const returns = values
          .map((value, index) =>
            index === 0 || values[index - 1] === 0 ? null : (value / values[index - 1] - 1) * 100,
          )
          .filter((value): value is number => value != null);
        if (returns.length < 2) return null;
        const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
        const variance =
          returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1);
        return Math.sqrt(variance);
      },
    ),
    pairMetric(
      "live-pair-drawdown",
      "Pair max drawdown · bars",
      "Deepest peak-to-trough decline per pair.",
      "Running peak of closes; minimum drawdown percent. Never reset by a later peak.",
      (group) => {
        let peak = -Infinity;
        let worst = 0;
        for (const point of group.points) {
          peak = Math.max(peak, point.value);
          if (peak > 0) worst = Math.min(worst, (point.value / peak - 1) * 100);
        }
        return group.points.length > 1 ? worst : null;
      },
    ),
  );

  /* ------------------------------------------------------------------ 3D */
  const surface3d = (snapshots: BookSnapshot[]): ThreeScene | null => {
    if (snapshots.length < 5) return null;
    const step = Math.max(1, Math.ceil(snapshots.length / 40));
    const sampled = snapshots.filter(
      (_, index) => index % step === 0 || index === snapshots.length - 1,
    );
    let low = Infinity;
    let high = -Infinity;
    for (const snapshot of sampled) {
      for (const level of [...snapshot.bids, ...snapshot.asks]) {
        if (!Number.isFinite(level.price)) continue;
        low = Math.min(low, level.price);
        high = Math.max(high, level.price);
      }
    }
    if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) return null;
    const buckets = 24;
    const width = (high - low) / buckets;
    const values: number[][] = Array.from({ length: buckets }, () =>
      sampled.map(() => 0),
    );
    for (let column = 0; column < sampled.length; column += 1) {
      for (const level of [...sampled[column].bids, ...sampled[column].asks]) {
        if (!Number.isFinite(level.price) || !Number.isFinite(level.size)) continue;
        const bucket = Math.min(
          buckets - 1,
          Math.max(0, Math.floor((level.price - low) / width)),
        );
        values[buckets - 1 - bucket][column] += level.size;
      }
    }
    if (!values.some((row) => row.some((value) => value > 0))) return null;
    return {
      kind: "surface",
      xLabels: sampled.map((snapshot) => new Date(snapshot.at).toISOString().slice(11, 19)),
      yLabels: Array.from({ length: buckets }, (_, row) =>
        (low + (buckets - row - 0.5) * width).toFixed(2),
      ),
      values,
      xName: "time (UTC)",
      yName: "price",
      zName: "resting size",
    };
  };

  const tradePoints3d = (
    trades: Extract<VizDataset, { kind: "trades" }>["trades"],
  ): ThreeScene | null => {
    if (trades.length < 2) return null;
    const step = Math.max(1, Math.ceil(trades.length / 1200));
    const sampled = trades.filter((_, index) => index % step === 0);
    const first = sampled[0].tradeAt;
    return {
      kind: "points",
      points: sampled.map((trade) => ({
        x: trade.tradeAt - first,
        y: trade.price,
        z: Math.max(0, trade.qty),
        color: trade.side === "buy" ? UP : trade.side === "sell" ? DOWN : MUTED,
        label: `${new Date(trade.tradeAt).toISOString().slice(11, 19)} · ${trade.price} · ${trade.qty}`,
      })),
      xName: "time",
      yName: "price",
      zName: "quantity",
    };
  };

  const monthlyGrid = (bars: Bar[]) => {
    const monthLast = new Map<string, number>();
    for (const bar of bars) {
      const epoch = barEpoch(bar.time);
      if (epoch == null || !Number.isFinite(bar.close)) continue;
      const date = new Date(epoch * 1000);
      monthLast.set(
        `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`,
        bar.close,
      );
    }
    const keys = [...monthLast.keys()].sort();
    if (keys.length < 2) return null;
    const years = [...new Set(keys.map((key) => key.slice(0, 4)))].sort();
    const values = years.map((year) =>
      MONTHS.map((_, index) => {
        const key = `${year}-${String(index + 1).padStart(2, "0")}`;
        const position = keys.indexOf(key);
        if (position <= 0) return null;
        const previous = monthLast.get(keys[position - 1]);
        const current = monthLast.get(key);
        if (previous == null || current == null || previous === 0) return null;
        return ((current - previous) / previous) * 100;
      }),
    );
    if (!values.some((row) => row.some((value) => value != null))) return null;
    return { years, values };
  };

  definitions.push(
    {
      id: "live-3d-liquidity",
      label: "Liquidity surface · 3D",
      family: "microstructure",
      description: "Resting book liquidity as an orbitable price × time surface.",
      method:
        "One sample per second of the live L2 book; displayed size is summed into price buckets. Forward recording only, not traded volume.",
      methodVersion: "1",
      dataRequirements: ["Recorded live order-book snapshots"],
      params: [],
      supports: (dataset) =>
        dataset.kind === "bookhistory" && dataset.snapshots.length >= 5
          ? { ok: true }
          : {
              ok: false,
              reason:
                dataset.kind === "bookhistory"
                  ? "Recording the live book… a few seconds of snapshots are needed."
                  : "Needs a recorded order-book session.",
            },
      build: (dataset) => {
        if (dataset.kind !== "bookhistory") throw new Error("book history required");
        const scene = surface3d(dataset.snapshots);
        if (!scene) throw new Error("not enough book snapshots");
        return {
          kind: "three",
          title: "Liquidity surface · 3D",
          note: `${dataset.snapshots.length} recorded snapshots · forward-only · displayed resting size`,
          scene,
        };
      },
    },
    {
      id: "live-3d-trade-flow",
      label: "Trade flow · 3D",
      family: "microstructure",
      description: "Executed prints in time × price × quantity space.",
      method:
        "Each print is a point: time on X, price on Y, quantity on Z; colour is the venue-reported aggressor side. No side is inferred.",
      methodVersion: "1",
      dataRequirements: ["Trade-level data"],
      params: [],
      supports: (dataset) =>
        dataset.kind === "trades" && dataset.trades.length > 1
          ? { ok: true }
          : { ok: false, reason: "Needs at least two executed prints." },
      build: (dataset) => {
        if (dataset.kind !== "trades") throw new Error("trades required");
        const scene = tradePoints3d(dataset.trades);
        if (!scene) throw new Error("not enough trades");
        return {
          kind: "three",
          title: "Trade flow · 3D",
          note: `${dataset.trades.length} prints · colour = venue aggressor · orbitable`,
          scene,
        };
      },
    },
    {
      id: "live-3d-price-volume",
      label: "Price · volume · 3D",
      family: "price",
      description: "Close price and bar volume as a 3D path.",
      method:
        "X is bar order, Y is close, Z is provider volume. Points only; nothing is interpolated between bars.",
      methodVersion: "1",
      dataRequirements: ["OHLC bars with volume"],
      params: [],
      supports: (dataset) =>
        dataset.kind === "bars" && dataset.bars.length >= 3
          ? { ok: true }
          : { ok: false, reason: "Needs at least three OHLC bars." },
      build: (dataset) => {
        if (dataset.kind !== "bars") throw new Error("bars required");
        return {
          kind: "three",
          title: "Price · volume · 3D",
          note: `${dataset.bars.length} bars · X order · Y close · Z volume`,
          scene: {
            kind: "points",
            points: dataset.bars.map((bar, index) => ({
              x: index,
              y: bar.close,
              z: bar.volume ?? 0,
              color: bar.close >= bar.open ? UP : DOWN,
            })),
            xName: "bar order",
            yName: "close",
            zName: "volume",
          },
        };
      },
    },
    {
      id: "live-3d-correlation",
      label: "Correlation surface · 3D",
      family: "multivariate",
      description: "Pairwise return correlations as an orbitable 3D bar field.",
      method:
        "Common-date alignment, simple returns, Pearson correlation. Height is |r|; colour is signed r (red negative, white positive).",
      methodVersion: "1",
      dataRequirements: ["Series with ≥2 groups"],
      params: [],
      supports: (dataset) =>
        dataset.kind === "series" && dataset.groups.length >= 2
          ? { ok: true }
          : { ok: false, reason: "Needs at least two aligned pair series." },
      build: (dataset) => {
        if (dataset.kind !== "series") throw new Error("series required");
        const aligned = alignedReturns(dataset.groups);
        if (aligned.matrix.length < 3) throw new Error("not enough aligned observations");
        const matrix = correlationMatrix(aligned.matrix);
        return {
          kind: "three",
          title: "Correlation surface · 3D",
          note: `${aligned.assets.length} assets · ${aligned.matrix.length} aligned returns · height |r|, colour signed r`,
          scene: {
            kind: "bars3d",
            xLabels: aligned.assets,
            yLabels: aligned.assets,
            values: matrix,
            xName: "asset",
            yName: "asset",
            zName: "Pearson r",
            diverging: true,
          },
        };
      },
    },
    {
      id: "live-3d-monthly",
      label: "Monthly returns · 3D",
      family: "price",
      description: "Calendar-month returns as a 3D bar field.",
      method:
        "Month-end close versus the previous month-end close, in percent. Missing months stay empty rather than being interpolated.",
      methodVersion: "1",
      dataRequirements: ["OHLC bars spanning ≥2 months"],
      params: [],
      supports: (dataset) =>
        dataset.kind === "bars" && monthlyGrid(dataset.bars)
          ? { ok: true }
          : { ok: false, reason: "Needs bars spanning at least two calendar months." },
      build: (dataset) => {
        if (dataset.kind !== "bars") throw new Error("bars required");
        const grid = monthlyGrid(dataset.bars);
        if (!grid) throw new Error("not enough monthly history");
        return {
          kind: "three",
          title: "Monthly returns · 3D",
          note: `${grid.years.length} years · month-end close-to-close · percent`,
          scene: {
            kind: "bars3d",
            xLabels: MONTHS,
            yLabels: grid.years,
            values: grid.values,
            xName: "month",
            yName: "year",
            zName: "return %",
            diverging: true,
          },
        };
      },
    },
  );

  return definitions;
}

/**
 * Large catalog of live representations generated from the audited registry's
 * building blocks. Every entry states the metric, the form and the method; no
 * entry invents data.
 */
export const LIVE_VIZ_DEFINITIONS: VizDefinition[] = [
  ...METRICS.flatMap((metric) =>
    FORMS.map<VizDefinition>((form) => ({
      id: `live-${metric.key}-${form.key}`,
      label: `${metric.label} · ${form.label}`,
      family: "price",
      description: `${metric.label} represented as ${form.label.toLowerCase()}.`,
      method: `${metric.hint} ${form.hint}`,
      methodVersion: "1",
      dataRequirements: ["OHLC bars"],
      params: [],
      supports: (dataset) =>
        dataset.kind === "bars" && dataset.bars.length >= 3
          ? { ok: true }
          : { ok: false, reason: "Needs at least three OHLC bars." },
      build: (dataset) => {
        if (dataset.kind !== "bars") throw new Error("bars required");
        return {
          kind: "echarts",
          title: `${metric.label} · ${form.label}`,
          note: `${dataset.provenance.source} · ${dataset.bars.length} bars`,
          option: form.apply(metric.label, barLabels(dataset.bars), metric.values(dataset.bars)),
        };
      },
    })),
  ),
  ...extraDefinitions(),
];
