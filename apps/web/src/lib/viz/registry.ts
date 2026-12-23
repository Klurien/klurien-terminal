import { barEpoch, heikinAshi } from "@/lib/chartConfig";
import type { Bar } from "@/lib/types";

import { tableMatrix } from "./datasets";
import { LIVE_VIZ_DEFINITIONS } from "./live";
import {
  alignedReturns,
  autocorrelation,
  correlationMatrix,
  drawdownSeries,
  efficientFrontier,
  factorExposure,
  gaussianDensity,
  histogram,
  mean,
  monteCarloFan,
  ols,
  pca2,
  qqNormal,
  riskContribution,
  rollingCorrelation,
  rollingVolatility,
  simpleReturns,
  varEs,
  type PortfolioPoint,
} from "./stats";
import {
  BOOK_BUCKETS as BOOKMAP_BUCKETS,
  BOOK_BUCKET_PCT as BOOKMAP_BUCKET_PCT,
  paramBool,
  paramNumber,
  paramString,
  type BookSnapshot,
  type SeriesGroup,
  type VizDataset,
  type VizDefinition,
  type VizParam,
  type VizPayload,
  type VizSupport,
} from "./types";

const COLORS = ["#4ade9a", "#72a7d8", "#d7a45a", "#e05a5f", "#a78bfa", "#5cc8c2"];

const INPUT_PARAM: VizParam = {
  key: "input",
  label: "Input",
  type: "select",
  default: "returns",
  options: [
    { value: "returns", label: "Simple returns" },
    { value: "values", label: "Raw values" },
  ],
};

const GROUP_PARAM: VizParam = {
  key: "group",
  label: "Series",
  type: "select",
  default: "",
  options: [],
  help: "Which group of the dataset to analyse. Populated from the dataset.",
};

const BINS_PARAM: VizParam = {
  key: "bins",
  label: "Bins",
  type: "number",
  default: 24,
  min: 6,
  max: 60,
  step: 1,
};

function groupsOf(dataset: VizDataset): SeriesGroup[] {
  return dataset.kind === "series" ? dataset.groups : [];
}

function chosenGroup(
  dataset: VizDataset,
  params: Record<string, string | number | boolean>,
  key = "group",
  fallbackIndex = 0,
): SeriesGroup | null {
  const groups = groupsOf(dataset);
  if (groups.length === 0) return null;
  const requested = paramString(params, key, "");
  return (
    groups.find((group) => group.label === requested) ??
    groups[Math.min(fallbackIndex, groups.length - 1)]
  );
}

function analysedValues(
  group: SeriesGroup,
  params: Record<string, string | number | boolean>,
): number[] {
  const raw = group.points.map((point) => point.value);
  return paramString(params, "input", "returns") === "returns" ? simpleReturns(raw) : raw;
}

function seriesSupport(minGroups = 1) {
  return (dataset: VizDataset): VizSupport => {
    if (dataset.kind !== "series") {
      return { ok: false, reason: "Needs a numeric series dataset. Choose a close series or run a Quant Lab analysis." };
    }
    if (dataset.groups.length < minGroups) {
      return {
        ok: false,
        reason: `Needs at least ${minGroups} series groups; this dataset has ${dataset.groups.length}.`,
      };
    }
    return { ok: true };
  };
}

function barsSupport(dataset: VizDataset): VizSupport {
  if (dataset.kind !== "bars") {
    return { ok: false, reason: "Needs an OHLC bar snapshot." };
  }
  return dataset.bars.length >= 2 ? { ok: true } : { ok: false, reason: "The bar snapshot is empty." };
}

function depthSupport(dataset: VizDataset): VizSupport {
  if (dataset.kind !== "depth") {
    return { ok: false, reason: "Needs a stored order-book snapshot. The live book is in the Trade workspace." };
  }
  return dataset.bids.length + dataset.asks.length > 1
    ? { ok: true }
    : { ok: false, reason: "The order-book snapshot has no levels." };
}

function tradesSupport(dataset: VizDataset): VizSupport {
  if (dataset.kind !== "trades") {
    return { ok: false, reason: "Needs trade-level data with a venue-provided aggressor side. The live tape is in the Trade workspace." };
  }
  return dataset.trades.length > 0 ? { ok: true } : { ok: false, reason: "The trade buffer is empty." };
}

function unavailable(reason: string): VizSupport {
  return { ok: false, reason };
}

const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/**
 * Calendar-month returns as a year × month matrix. The last close of each UTC
 * month is compared with the last close of the previous month; a month with
 * no observation stays null instead of being interpolated.
 */
function monthlyReturnMatrix(
  bars: Bar[],
): { labels: string[]; values: Array<Array<number | null>>; min: number; max: number } | null {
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
  let min = Infinity;
  let max = -Infinity;
  const values = years.map((year) =>
    MONTH_LABELS.map((_, index) => {
      const key = `${year}-${String(index + 1).padStart(2, "0")}`;
      const position = keys.indexOf(key);
      if (position <= 0) return null;
      const previous = monthLast.get(keys[position - 1]);
      const current = monthLast.get(key);
      if (previous == null || current == null || previous === 0) return null;
      const pct = ((current - previous) / previous) * 100;
      min = Math.min(min, pct);
      max = Math.max(max, pct);
      return Number(pct.toFixed(4));
    }),
  );
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  return { labels: years, values, min, max };
}

const BOOK_BUCKETS = 28;
const BOOK_MAX_COLUMNS = 160;

/**
 * Bookmap-style liquidity heatmap from a forward-recorded session: price
 * buckets on the vertical axis, sampled time on the horizontal axis, colour =
 * displayed resting size. No historical depth is reconstructed.
 */
function bookHeatmapPayload(snapshots: BookSnapshot[]): VizPayload | null {
  if (snapshots.length < 5) return null;
  let low = Infinity;
  let high = -Infinity;
  for (const snapshot of snapshots) {
    for (const level of [...snapshot.bids, ...snapshot.asks]) {
      if (!Number.isFinite(level.price)) continue;
      low = Math.min(low, level.price);
      high = Math.max(high, level.price);
    }
  }
  if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) return null;
  const bucketWidth = (high - low) / BOOK_BUCKETS;
  if (!Number.isFinite(bucketWidth) || bucketWidth <= 0) return null;
  const step = Math.max(1, Math.ceil(snapshots.length / BOOK_MAX_COLUMNS));
  const sampled = snapshots.filter(
    (_, index) => index % step === 0 || index === snapshots.length - 1,
  );
  // Row 0 is the highest price bucket so the rendered heatmap reads like a book.
  const values: number[][] = Array.from({ length: BOOK_BUCKETS }, () =>
    sampled.map(() => 0),
  );
  for (let column = 0; column < sampled.length; column += 1) {
    for (const level of [...sampled[column].bids, ...sampled[column].asks]) {
      if (!Number.isFinite(level.price) || !Number.isFinite(level.size)) continue;
      const bucket = Math.min(
        BOOK_BUCKETS - 1,
        Math.max(0, Math.floor((level.price - low) / bucketWidth)),
      );
      values[BOOK_BUCKETS - 1 - bucket][column] += level.size;
    }
  }
  const max = Math.max(0, ...values.flat());
  if (max <= 0) return null;
  return {
    kind: "heatmap",
    title: "Liquidity heatmap · session recording",
    note: `Forward-recorded from the live book · ${sampled.length} snapshots · ${BOOK_BUCKETS} price buckets · displayed resting size, not traded volume`,
    xLabels: sampled.map((snapshot) => new Date(snapshot.at).toISOString().slice(11, 19)),
    yLabels: Array.from({ length: BOOK_BUCKETS }, (_, row) =>
      (low + (BOOK_BUCKETS - row - 0.5) * bucketWidth).toFixed(2),
    ),
    values,
    min: 0,
    max,
    xLabel: "time (UTC)",
    yLabel: "price",
    format: "number",
  };
}

function bookSpreadPayload(snapshots: BookSnapshot[]): VizPayload | null {
  const points: Array<{ at: number; bps: number }> = [];
  for (const snapshot of snapshots) {
    if (snapshot.bids.length === 0 || snapshot.asks.length === 0) continue;
    const bid = Math.max(...snapshot.bids.map((level) => level.price));
    const ask = Math.min(...snapshot.asks.map((level) => level.price));
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || ask <= bid) continue;
    const mid = (bid + ask) / 2;
    if (mid <= 0) continue;
    points.push({ at: snapshot.at, bps: ((ask - bid) / mid) * 10_000 });
  }
  if (points.length < 2) return null;
  return {
    kind: "line",
    title: "Spread · session recording",
    note: `Best bid/ask from the live book · ${points.length} samples · basis points · forward-only`,
    xLabels: points.map((point) => new Date(point.at).toISOString().slice(11, 19)),
    series: [{ label: "spread (bps)", color: "#5cc8c2", values: points.map((point) => point.bps) }],
    format: "number",
    zeroLine: true,
    area: true,
  };
}

function bookHistorySupport(dataset: VizDataset): VizSupport {
  if (dataset.kind !== "bookhistory") {
    return {
      ok: false,
      reason:
        "Needs a recorded order-book session. Open Visuals on the chart to start recording the live book.",
    };
  }
  return dataset.snapshots.length >= 5
    ? { ok: true }
    : {
        ok: false,
        reason: `Recording the live book… ${dataset.snapshots.length}/5 snapshots. The heatmap fills in within a few seconds.`,
      };
}

function quantile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(fraction * sorted.length) - 1),
  );
  return sorted[index];
}

const BOOKMAP_DEPTH_OPTIONS = [
  { value: "0.1", label: "±0.10%" },
  { value: "0.25", label: "±0.25%" },
  { value: "0.5", label: "±0.50%" },
  { value: "1", label: "±1.00% (full grid)" },
];

const BOOKMAP_WINDOW_OPTIONS = [
  { value: "60000", label: "1 minute" },
  { value: "180000", label: "3 minutes" },
  { value: "600000", label: "10 minutes" },
  { value: "0", label: "Full session" },
];

function bookmapSupport(dataset: VizDataset): VizSupport {
  if (dataset.kind !== "bookframes") {
    return {
      ok: false,
      reason:
        "Needs the forward-recorded full-depth order book, which starts automatically with the active pair.",
    };
  }
  if (dataset.frames.length < 2) {
    if (dataset.status === "unavailable") {
      return {
        ok: false,
        reason: dataset.detail ?? `Full-depth book unavailable for ${dataset.symbol}.`,
      };
    }
    return {
      ok: false,
      reason: dataset.detail
        ? `${dataset.detail} (${dataset.frames.length}/2 frames sampled)`
        : `Recording the live full-depth book… ${dataset.frames.length}/2 frames sampled.`,
    };
  }
  return { ok: true };
}

/**
 * Bookmap-style payload: full-depth resting liquidity on a percent grid around
 * each frame's mid, executed prints as volume bubbles, and a traded-volume
 * profile. Everything comes from the forward session recording only.
 */
function bookmapPayload(
  dataset: Extract<VizDataset, { kind: "bookframes" }>,
  params: Record<string, string | number | boolean>,
): VizPayload {
  const frames = dataset.frames;
  if (frames.length < 2) throw new Error("not enough recorded book frames");
  const requestedDepth = Number(paramString(params, "depth", "0.5"));
  const depthBuckets = Math.min(
    BOOKMAP_BUCKETS,
    Math.max(1, Math.round((Number.isFinite(requestedDepth) ? requestedDepth : 0.5) / BOOKMAP_BUCKET_PCT)),
  );
  const depthPct = Number((depthBuckets * BOOKMAP_BUCKET_PCT).toFixed(4));
  const requestedWindow = Number(paramString(params, "window", "180000"));
  const windowMs =
    Number.isFinite(requestedWindow) && requestedWindow >= 0 ? requestedWindow : 180000;
  const bubblesEnabled = paramBool(params, "bubbles", true);
  const profileEnabled = paramBool(params, "profile", true);

  const sizes: number[] = [];
  for (const frame of frames) {
    for (let index = 0; index < depthBuckets; index += 1) {
      const bid = frame.bid[index];
      const ask = frame.ask[index];
      if (Number.isFinite(bid) && bid > 0) sizes.push(bid);
      if (Number.isFinite(ask) && ask > 0) sizes.push(ask);
    }
  }
  const colorCap = quantile(sizes, 0.95) || 1;

  const hasFeedBubbles = frames.some((frame) => frame.bubbles.length > 0);
  const bubblesFromTape = !hasFeedBubbles && dataset.trades.length > 0;
  const qtyValues: number[] = [];
  if (hasFeedBubbles) {
    for (const frame of frames) {
      for (const bubble of frame.bubbles) {
        if (!Number.isFinite(bubble.price) || !Number.isFinite(bubble.qty) || bubble.qty <= 0) {
          continue;
        }
        const offsetPct = ((bubble.price - frame.mid) / frame.mid) * 100;
        if (Math.abs(offsetPct) <= depthPct) qtyValues.push(bubble.qty);
      }
    }
  }
  let tape: Array<{
    at: number;
    price: number;
    qty: number;
    side: "buy" | "sell" | null;
  }> = [];
  if (bubblesFromTape) {
    const firstAt = frames[0].at;
    const lastAt = frames[frames.length - 1].at;
    const inRange = dataset.trades
      .map((trade) => ({
        at: Number.isFinite(trade.tradeAt) ? trade.tradeAt : trade.at,
        price: trade.price,
        qty: trade.qty,
        side: trade.side,
      }))
      .filter(
        (trade) =>
          Number.isFinite(trade.at) &&
          Number.isFinite(trade.price) &&
          Number.isFinite(trade.qty) &&
          trade.qty > 0 &&
          trade.at >= firstAt - 1500 &&
          trade.at <= lastAt + 1500,
      );
    tape = inRange.slice(-4000);
    for (const trade of tape) qtyValues.push(trade.qty);
  }
  const qtyCap = quantile(qtyValues, 0.95) || 1;
  const unit = dataset.symbol.split("-")[0] || dataset.symbol;
  const venue = dataset.venue || "Unknown venue";
  const feed = dataset.transport || "live feed";

  return {
    kind: "bookmap",
    title: `${dataset.symbol} · Bookmap liquidity heatmap`,
    note: `${venue} · ${feed} · ${frames.length} frames · resting colour = displayed liquidity · bubbles = executed volume (shape + colour = aggressor) · forward recording, no history backfill`,
    symbol: dataset.symbol,
    unit,
    venue,
    status: dataset.status,
    detail: dataset.detail,
    bucketPct: BOOKMAP_BUCKET_PCT,
    depthPct,
    windowMs,
    frames,
    bubblesEnabled,
    profileEnabled,
    colorCap,
    qtyCap,
    bubblesFromTape,
    tape,
  };
}

function lineFromGroups(groups: SeriesGroup[], area = false): VizPayload {
  const dates = [...new Set(groups.flatMap((group) => group.points.map((point) => point.date)))].sort();
  return {
    kind: "line",
    title: groups.map((group) => group.label).join(" · "),
    xLabels: dates,
    area,
    series: groups.map((group, index) => {
      const byDate = new Map(group.points.map((point) => [point.date, point.value]));
      return {
        label: group.label,
        color: COLORS[index % COLORS.length],
        values: dates.map((date) => byDate.get(date) ?? null),
      };
    }),
    format: "number",
  };
}

function matrixFromGroups(groups: SeriesGroup[]) {
  const aligned = alignedReturns(groups);
  if (aligned.matrix.length < 3) return null;
  return {
    labels: aligned.assets,
    values: correlationMatrix(aligned.matrix),
    matrix: aligned.matrix,
  };
}

function tableMatrixPayload(dataset: VizDataset): VizPayload | null {
  const parsed = tableMatrix(dataset);
  if (!parsed) return null;
  const numeric = parsed.values.flat().filter((value): value is number => value != null);
  if (numeric.length === 0) return null;
  const minimum = Math.min(...numeric);
  const maximum = Math.max(...numeric);
  return {
    kind: "matrix",
    title: dataset.label,
    note: `${parsed.labels.length} rows × ${parsed.columns.length} numeric columns · ${dataset.provenance.source}`,
    labels: parsed.labels,
    values: parsed.values,
    columnLabels: parsed.columns,
    min: minimum,
    max: maximum,
    format: minimum >= -1 && maximum <= 1 ? "corr" : "number",
  };
}

function scatterFromTwoGroups(
  groups: SeriesGroup[],
  mode: "scatter" | "regression" | "residual",
): VizPayload | null {
  if (groups.length < 2) return null;
  const left = new Map(groups[0].points.map((point) => [point.date, point.value]));
  const right = new Map(groups[1].points.map((point) => [point.date, point.value]));
  const dates = [...left.keys()].filter((date) => right.has(date)).sort();
  if (dates.length < 3) return null;
  const xs = dates.map((date) => left.get(date) as number);
  const ys = dates.map((date) => right.get(date) as number);
  const fit = ols(xs, ys);
  if (!fit) return null;
  if (mode === "residual") {
    return {
      kind: "scatter",
      title: `Residuals · ${groups[0].label} vs ${groups[1].label}`,
      note: `OLS residuals against fitted values · n=${fit.n} · R²=${fit.r2.toFixed(3)}`,
      points: fit.fitted.map((fitted, index) => ({
        x: fitted,
        y: fit.residuals[index],
        label: dates[index],
      })),
      xLabel: "Fitted",
      yLabel: "Residual",
      format: "number",
    };
  }
  const payload: VizPayload = {
    kind: "scatter",
    title:
      mode === "regression"
        ? `Regression · ${groups[1].label} on ${groups[0].label}`
        : `Scatter · ${groups[0].label} vs ${groups[1].label}`,
    note: `OLS y = ${fit.intercept.toFixed(4)} + ${fit.slope.toFixed(4)}x · R²=${fit.r2.toFixed(3)} · n=${fit.n}`,
    points: xs.map((x, index) => ({ x, y: ys[index], label: dates[index] })),
    fit: { slope: fit.slope, intercept: fit.intercept },
    xLabel: groups[0].label,
    yLabel: groups[1].label,
    format: "number",
  };
  return payload;
}

function portfolioScatter(points: PortfolioPoint[], assumptionNote: string): VizPayload {
  return {
    kind: "scatter",
    title: "Efficient frontier · long-only portfolios",
    note: assumptionNote,
    points: points.map((point) => ({
      x: point.volatility,
      y: point.expectedReturn,
      label: `${(point.volatility * 100).toFixed(3)}% vol · ${(point.expectedReturn * 100).toFixed(3)}% return`,
    })),
    xLabel: "Volatility per observation",
    yLabel: "Expected return per observation",
    format: "percent",
  };
}

export const VIZ_DEFINITIONS: VizDefinition[] = [
  /* ------------------------------------------------------------------- price */
  {
    id: "price-candles",
    label: "Candlestick",
    family: "price",
    description: "Open-high-low-close candles from a bar snapshot.",
    method: "Raw OHLC per bar; no smoothing or imputation.",
    methodVersion: "1",
    dataRequirements: ["OHLC bars"],
    params: [],
    supports: barsSupport,
    build: (dataset) => {
      if (dataset.kind !== "bars") throw new Error("bars required");
      return {
        kind: "candles",
        title: "OHLC candles",
        note: `${dataset.bars.length} bars · ${dataset.provenance.source}`,
        bars: dataset.bars,
      };
    },
  },
  {
    id: "price-line",
    label: "Line",
    family: "price",
    description: "Close-price line across one or more series.",
    method: "Connects observed values in date order; gaps stay gaps.",
    methodVersion: "1",
    dataRequirements: ["Numeric series"],
    params: [],
    supports: seriesSupport(1),
    build: (dataset) => lineFromGroups(groupsOf(dataset), false),
  },
  {
    id: "price-area",
    label: "Area",
    family: "price",
    description: "Close-price area across one or more series.",
    method: "Same values as the line chart with a filled area.",
    methodVersion: "1",
    dataRequirements: ["Numeric series"],
    params: [],
    supports: seriesSupport(1),
    build: (dataset) => lineFromGroups(groupsOf(dataset), true),
  },
  {
    id: "price-heikin",
    label: "Heikin-Ashi",
    family: "price",
    description: "Smoothed HA candles derived from raw OHLC.",
    method:
      "HA close = (O+H+L+C)/4; HA open = mean of previous HA open/close; HA high/low include both. A transform, not raw prices.",
    methodVersion: "1",
    dataRequirements: ["OHLC bars"],
    params: [],
    supports: barsSupport,
    build: (dataset) => {
      if (dataset.kind !== "bars") throw new Error("bars required");
      return {
        kind: "candles",
        title: "Heikin-Ashi candles",
        note: "Smoothed transform of raw OHLC; not executable prices.",
        bars: heikinAshi(dataset.bars),
        variant: "heikin",
      };
    },
  },
  {
    id: "price-volume-profile",
    label: "Volume profile",
    family: "price",
    description: "Traded volume distributed across price buckets.",
    method:
      "Each bar's volume is assigned to the bucket containing its typical price (H+L+C)/3. This is a bar-level approximation, not tick-level distribution.",
    methodVersion: "1",
    dataRequirements: ["OHLC bars with volume"],
    params: [
      { key: "buckets", label: "Price buckets", type: "number", default: 18, min: 6, max: 48, step: 1 },
    ],
    supports: (dataset) =>
      dataset.kind === "bars" && dataset.bars.some((bar) => bar.volume != null)
        ? { ok: true }
        : { ok: false, reason: "Needs OHLC bars that include volume." },
    build: (dataset, params) => {
      if (dataset.kind !== "bars") throw new Error("bars required");
      const bucketCount = paramNumber(params, "buckets", 18);
      const withVolume = dataset.bars.filter((bar) => bar.volume != null);
      const lows = Math.min(...withVolume.map((bar) => bar.low));
      const highs = Math.max(...withVolume.map((bar) => bar.high));
      const width = (highs - lows) / bucketCount || 1;
      const buckets = Array.from({ length: bucketCount }, (_, index) => ({
        price: lows + (index + 0.5) * width,
        volume: 0,
      }));
      for (const bar of withVolume) {
        const typical = (bar.high + bar.low + bar.close) / 3;
        const index = Math.min(bucketCount - 1, Math.max(0, Math.floor((typical - lows) / width)));
        buckets[index].volume += bar.volume ?? 0;
      }
      const total = buckets.reduce((sum, bucket) => sum + bucket.volume, 0);
      return {
        kind: "bars",
        title: "Volume profile · bar approximation",
        note: `Typical price per bar · ${withVolume.length} bars · total ${total.toFixed(2)}`,
        horizontal: true,
        items: buckets.map((bucket) => ({
          label: bucket.price.toFixed(2),
          value: bucket.volume,
          tone: "accent",
        })),
        format: "number",
      };
    },
  },
  {
    id: "price-market-profile",
    label: "Market profile (TPO)",
    family: "price",
    description: "Time-at-price approximation from bar ranges.",
    method:
      "Each OHLC bar contributes one TPO to every price bucket its high-low range crosses. True TPO needs intrabar prints, so this is explicitly an approximation.",
    methodVersion: "1",
    dataRequirements: ["OHLC bars"],
    params: [
      { key: "buckets", label: "Price buckets", type: "number", default: 16, min: 6, max: 40, step: 1 },
    ],
    supports: barsSupport,
    build: (dataset, params) => {
      if (dataset.kind !== "bars") throw new Error("bars required");
      const bucketCount = paramNumber(params, "buckets", 16);
      const lows = Math.min(...dataset.bars.map((bar) => bar.low));
      const highs = Math.max(...dataset.bars.map((bar) => bar.high));
      const width = (highs - lows) / bucketCount || 1;
      const counts = Array.from({ length: bucketCount }, (_, index) => ({
        price: lows + (index + 0.5) * width,
        count: 0,
      }));
      for (const bar of dataset.bars) {
        const from = Math.max(0, Math.floor((bar.low - lows) / width));
        const to = Math.min(bucketCount - 1, Math.floor((bar.high - lows) / width));
        for (let index = from; index <= to; index += 1) counts[index].count += 1;
      }
      return {
        kind: "bars",
        title: "Market profile · TPO approximation",
        note: "One TPO per bar per crossed bucket; intrabar distribution unavailable.",
        horizontal: true,
        items: counts.map((entry) => ({
          label: entry.price.toFixed(2),
          value: entry.count,
          tone: "muted",
        })),
        format: "number",
      };
    },
  },

  {
    id: "price-monthly-heatmap",
    label: "Monthly returns heatmap",
    family: "price",
    description: "Calendar-month returns by year as a heatmap.",
    method:
      "Last close of each UTC month compared with the previous month's last close. Blank cells had no observation. Values are percent, not annualised.",
    methodVersion: "1",
    dataRequirements: ["OHLC bars spanning ≥2 calendar months"],
    params: [],
    supports: (dataset) => {
      if (dataset.kind !== "bars") return { ok: false, reason: "Needs OHLC bars." };
      return monthlyReturnMatrix(dataset.bars)
        ? { ok: true }
        : {
            ok: false,
            reason:
              "Needs bars spanning at least two calendar months. Try the 1D interval with a 30D or longer range.",
          };
    },
    build: (dataset) => {
      if (dataset.kind !== "bars") throw new Error("bars required");
      const matrix = monthlyReturnMatrix(dataset.bars);
      if (!matrix) throw new Error("not enough monthly history");
      return {
        kind: "matrix",
        title: "Monthly returns heatmap",
        note: "Close-to-close · percent · blank = no observation",
        labels: matrix.labels,
        columnLabels: MONTH_LABELS,
        values: matrix.values,
        min: matrix.min,
        max: matrix.max,
        format: "number",
      };
    },
  },

  /* -------------------------------------------------------------- statistics */
  {
    id: "stat-histogram",
    label: "Histogram",
    family: "statistics",
    description: "Frequency distribution with mean and median markers.",
    method: "Equal-width bins over finite observations; markers are arithmetic mean and median.",
    methodVersion: "1",
    dataRequirements: ["Numeric series"],
    params: [GROUP_PARAM, INPUT_PARAM, BINS_PARAM],
    supports: seriesSupport(1),
    build: (dataset, params) => {
      const group = chosenGroup(dataset, params);
      if (!group) throw new Error("group required");
      const values = analysedValues(group, params);
      const bins = histogram(values, paramNumber(params, "bins", 24));
      const average = mean(values);
      const sorted = [...values].sort((left, right) => left - right);
      const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
      return {
        kind: "histogram",
        title: `Distribution · ${group.label}`,
        note: `${values.length} observations · ${paramString(params, "input", "returns")}`,
        bins,
        markers: [
          ...(average != null ? [{ value: average, label: "Mean", tone: "up" as const }] : []),
          ...(median != null ? [{ value: median, label: "Median", tone: "warn" as const }] : []),
        ],
        format: "number",
      };
    },
  },
  {
    id: "stat-density",
    label: "Density",
    family: "statistics",
    description: "Gaussian kernel density estimate.",
    method: "Gaussian KDE, Silverman bandwidth h = 0.9·min(σ, IQR/1.34)·n^(−1/5).",
    methodVersion: "1",
    dataRequirements: ["Numeric series, ≥3 observations"],
    params: [GROUP_PARAM, INPUT_PARAM],
    supports: seriesSupport(1),
    build: (dataset, params) => {
      const group = chosenGroup(dataset, params);
      if (!group) throw new Error("group required");
      const values = analysedValues(group, params);
      const density = gaussianDensity(values);
      return {
        kind: "histogram",
        title: `Density · ${group.label}`,
        note: `${values.length} observations · Gaussian KDE`,
        bins: histogram(values, 24),
        density,
        format: "number",
      };
    },
  },
  {
    id: "stat-qq",
    label: "Q-Q plot",
    family: "statistics",
    description: "Sample quantiles against a normal distribution.",
    method: "Standardised sample vs theoretical normal quantiles at (i−0.5)/n.",
    methodVersion: "1",
    dataRequirements: ["Numeric series, ≥3 observations"],
    params: [GROUP_PARAM, INPUT_PARAM],
    supports: seriesSupport(1),
    build: (dataset, params) => {
      const group = chosenGroup(dataset, params);
      if (!group) throw new Error("group required");
      const points = qqNormal(analysedValues(group, params));
      return {
        kind: "scatter",
        title: `Normal Q-Q · ${group.label}`,
        note: "Sample standardised with its own mean and sample standard deviation.",
        points: points.map((point, index) => ({
          x: point.theoretical,
          y: point.sample,
          label: `Order ${index + 1}`,
        })),
        fit: { slope: 1, intercept: 0 },
        xLabel: "Theoretical normal quantile",
        yLabel: "Standardised sample quantile",
        format: "number",
      };
    },
  },
  {
    id: "stat-scatter",
    label: "Scatter plot",
    family: "statistics",
    description: "Two aligned series with an OLS fit.",
    method: "Common-date alignment, then OLS y = a + b·x on the paired observations.",
    methodVersion: "1",
    dataRequirements: ["Series with ≥2 groups"],
    params: [],
    supports: seriesSupport(2),
    build: (dataset) => {
      const payload = scatterFromTwoGroups(groupsOf(dataset), "scatter");
      if (!payload) throw new Error("not enough aligned observations");
      return payload;
    },
  },
  {
    id: "stat-regression",
    label: "Regression",
    family: "statistics",
    description: "OLS fit with slope, intercept and R².",
    method: "OLS on aligned observations. The first group is the regressor, the second the dependent variable.",
    methodVersion: "1",
    dataRequirements: ["Series with ≥2 groups"],
    params: [],
    supports: seriesSupport(2),
    build: (dataset) => {
      const payload = scatterFromTwoGroups(groupsOf(dataset), "regression");
      if (!payload) throw new Error("not enough aligned observations");
      return payload;
    },
  },
  {
    id: "stat-residuals",
    label: "Residual plot",
    family: "statistics",
    description: "OLS residuals against fitted values.",
    method: "Residual = observed − fitted from the same OLS as the regression view.",
    methodVersion: "1",
    dataRequirements: ["Series with ≥2 groups"],
    params: [],
    supports: seriesSupport(2),
    build: (dataset) => {
      const payload = scatterFromTwoGroups(groupsOf(dataset), "residual");
      if (!payload) throw new Error("not enough aligned observations");
      return payload;
    },
  },
  {
    id: "stat-rolling-vol",
    label: "Rolling volatility",
    family: "statistics",
    description: "Rolling standard deviation of returns.",
    method:
      "Sample standard deviation (n−1) of simple returns in a trailing window, optionally annualised by √periodsPerYear.",
    methodVersion: "1",
    dataRequirements: ["Numeric series"],
    params: [
      GROUP_PARAM,
      {
        key: "window",
        label: "Window",
        type: "number",
        default: 20,
        min: 5,
        max: 120,
        step: 1,
      },
      {
        key: "annualize",
        label: "Annualise",
        type: "toggle",
        default: true,
      },
      {
        key: "periods",
        label: "Periods / year",
        type: "select",
        default: "365",
        options: [
          { value: "365", label: "365 · calendar days (crypto)" },
          { value: "252", label: "252 · trading days" },
        ],
      },
    ],
    supports: seriesSupport(1),
    build: (dataset, params) => {
      const group = chosenGroup(dataset, params);
      if (!group) throw new Error("group required");
      const values = group.points.map((point) => point.value);
      const window = paramNumber(params, "window", 20);
      const annualize = paramBool(params, "annualize", true);
      const periods = Number(paramString(params, "periods", "365")) || 365;
      const rolling = rollingVolatility(values, window, periods, annualize);
      const dates = group.points.map((point) => point.date);
      return {
        kind: "line",
        title: `Rolling volatility · ${group.label}`,
        note: `Window ${window} · ${annualize ? `annualised by √${periods}` : "per-observation"} · ${dates.length} source points`,
        xLabels: dates.slice(1),
        series: [
          {
            label: annualize ? "Annualised σ" : "σ",
            color: COLORS[0],
            values: rolling,
          },
        ],
        format: "percent",
        zeroLine: true,
      };
    },
  },

  {
    id: "stat-autocorrelation",
    label: "Autocorrelation (ACF)",
    family: "statistics",
    description: "Lag-by-lag correlation of a series with its own past.",
    method:
      "Biased sample autocorrelation ρ_k = Σ(x_t − x̄)(x_{t−k} − x̄) / Σ(x_t − x̄)² on the selected input. At typical sample sizes, small bars are indistinguishable from noise.",
    methodVersion: "1",
    dataRequirements: ["Numeric series, ≥12 observations"],
    params: [
      GROUP_PARAM,
      INPUT_PARAM,
      { key: "lags", label: "Max lag", type: "number", default: 20, min: 5, max: 60, step: 1 },
    ],
    supports: seriesSupport(1),
    build: (dataset, params) => {
      const group = chosenGroup(dataset, params);
      if (!group) throw new Error("group required");
      const values = analysedValues(group, params);
      const lags = autocorrelation(values, paramNumber(params, "lags", 20));
      return {
        kind: "bars",
        title: `Autocorrelation · ${group.label}`,
        note: `${values.length} observations · biased estimator · ${lags.length} lags`,
        items: lags.map((value, index) => ({
          label: `${index + 1}`,
          value: value ?? 0,
          tone: (value ?? 0) >= 0 ? "accent" : "down",
        })),
        format: "number",
      };
    },
  },

  /* -------------------------------------------------------------------- risk */
  {
    id: "risk-drawdown",
    label: "Drawdown",
    family: "risk",
    description: "Peak-to-trough decline over time.",
    method: "Drawdown_t = value_t / running peak − 1. The running peak is never reset by a later drawdown.",
    methodVersion: "1",
    dataRequirements: ["Numeric series"],
    params: [GROUP_PARAM],
    supports: seriesSupport(1),
    build: (dataset, params) => {
      const group = chosenGroup(dataset, params);
      if (!group) throw new Error("group required");
      const drawdown = drawdownSeries(group.points);
      return {
        kind: "line",
        title: `Drawdown · ${group.label}`,
        note: `Worst ${(Math.min(...drawdown.map((point) => point.drawdown)) * 100).toFixed(2)}% · ${drawdown.length} points`,
        xLabels: drawdown.map((point) => point.date),
        series: [
          {
            label: "Drawdown",
            color: COLORS[3],
            values: drawdown.map((point) => point.drawdown),
          },
        ],
        format: "percent",
        zeroLine: true,
        area: true,
      };
    },
  },
  {
    id: "risk-var-es",
    label: "VaR & expected shortfall",
    family: "risk",
    description: "Historical loss distribution with tail markers.",
    method:
      "Historical simulation on simple returns. VaR = −quantile(return, 1−confidence); ES = mean loss beyond VaR. No distributional assumption.",
    methodVersion: "1",
    dataRequirements: ["Numeric series, ≥10 returns"],
    params: [
      GROUP_PARAM,
      {
        key: "confidence",
        label: "Confidence",
        type: "select",
        default: "0.95",
        options: [
          { value: "0.9", label: "90%" },
          { value: "0.95", label: "95%" },
          { value: "0.99", label: "99%" },
        ],
      },
      BINS_PARAM,
    ],
    supports: seriesSupport(1),
    build: (dataset, params) => {
      const group = chosenGroup(dataset, params);
      if (!group) throw new Error("group required");
      const returns = simpleReturns(group.points.map((point) => point.value));
      const confidence = Number(paramString(params, "confidence", "0.95")) || 0.95;
      const risk = varEs(returns, confidence);
      return {
        kind: "histogram",
        title: `Loss distribution · ${group.label}`,
        note: `${risk.observations} returns · historical simulation · VaR ${risk.var != null ? `${(risk.var * 100).toFixed(2)}%` : "n/a"} · ES ${risk.es != null ? `${(risk.es * 100).toFixed(2)}%` : "n/a"}`,
        bins: histogram(returns, paramNumber(params, "bins", 24)),
        markers: [
          ...(risk.var != null
            ? [{ value: -risk.var, label: "VaR", tone: "warn" as const }]
            : []),
          ...(risk.es != null ? [{ value: -risk.es, label: "ES", tone: "down" as const }] : []),
        ],
        format: "percent",
      };
    },
  },
  {
    id: "risk-contribution",
    label: "Risk contribution",
    family: "risk",
    description: "Equal-weight volatility decomposition.",
    method:
      "Euler decomposition: contribution_i = w_i·(Σw)_i / σ_p with equal weights. Shares sum to 100% of portfolio volatility.",
    methodVersion: "1",
    dataRequirements: ["Series with ≥2 groups"],
    params: [],
    supports: seriesSupport(2),
    build: (dataset) => {
      const groups = groupsOf(dataset);
      const aligned = alignedReturns(groups);
      const rows = riskContribution(aligned.matrix, aligned.assets);
      return {
        kind: "bars",
        title: "Risk contribution · equal weight",
        note: `${aligned.matrix.length} aligned observations · Σ shares = 100%`,
        items: rows.map((row) => ({
          label: row.asset,
          value: row.share * 100,
          tone: row.share >= 0 ? "accent" : "down",
        })),
        format: "percent",
        horizontal: true,
      };
    },
  },
  {
    id: "risk-frontier",
    label: "Efficient frontier",
    family: "risk",
    description: "Long-only risk/return map with max-Sharpe and min-variance points.",
    method:
      "Deterministic long-only weight grid; sample covariance; no risk-free rate. Points are per-observation, not forecasts.",
    methodVersion: "1",
    dataRequirements: ["Series with ≥2 groups"],
    params: [],
    supports: seriesSupport(2),
    build: (dataset) => {
      const groups = groupsOf(dataset);
      const aligned = alignedReturns(groups);
      const frontier = efficientFrontier(aligned.matrix, aligned.assets);
      if (!frontier) throw new Error("not enough aligned observations");
      const payload = portfolioScatter(
        frontier.points,
        `${aligned.matrix.length} observations · ${frontier.assumptions.join(" · ")}`,
      );
      if (payload.kind !== "scatter") return payload;
      payload.highlights = [
        ...(frontier.maxSharpe
          ? [
              {
                x: frontier.maxSharpe.volatility,
                y: frontier.maxSharpe.expectedReturn,
                label: "Max Sharpe",
                tone: "up" as const,
              },
            ]
          : []),
        ...(frontier.minVariance
          ? [
              {
                x: frontier.minVariance.volatility,
                y: frontier.minVariance.expectedReturn,
                label: "Min variance",
                tone: "warn" as const,
              },
            ]
          : []),
      ];
      return payload;
    },
  },
  {
    id: "risk-factor-exposure",
    label: "Factor exposure",
    family: "risk",
    description: "Market-model betas against an equal-weight proxy.",
    method:
      "Each asset's returns regressed on the equal-weight portfolio of the aligned set (single factor). Beta is sensitivity, not causation.",
    methodVersion: "1",
    dataRequirements: ["Series with ≥2 groups"],
    params: [],
    supports: seriesSupport(2),
    build: (dataset) => {
      const groups = groupsOf(dataset);
      const aligned = alignedReturns(groups);
      const rows = factorExposure(aligned.matrix, aligned.assets);
      return {
        kind: "bars",
        title: "Factor exposure · beta to equal-weight market",
        note: `${aligned.matrix.length} aligned observations · single-factor market model`,
        items: rows.map((row) => ({
          label: row.asset,
          value: row.beta,
          tone: row.beta >= 0 ? "accent" : "down",
        })),
        format: "number",
        horizontal: true,
      };
    },
  },

  {
    id: "risk-monte-carlo",
    label: "Monte Carlo fan",
    family: "risk",
    description: "Simulated cumulative-return bands from the observed return distribution.",
    method:
      "Simple returns fitted to an iid normal (mean, sample σ); paths simulated with a seeded PRNG. Bands are p10/p25/p50/p75/p90 cumulative returns. This is a simulation of that assumption, not a forecast or a guarantee.",
    methodVersion: "1",
    dataRequirements: ["Numeric series, ≥10 returns"],
    params: [
      GROUP_PARAM,
      { key: "horizon", label: "Horizon", type: "number", default: 30, min: 5, max: 250, step: 1 },
      { key: "paths", label: "Paths", type: "number", default: 200, min: 50, max: 1000, step: 50 },
    ],
    supports: seriesSupport(1),
    build: (dataset, params) => {
      const group = chosenGroup(dataset, params);
      if (!group) throw new Error("group required");
      const returns = simpleReturns(group.points.map((point) => point.value));
      const fan = monteCarloFan(
        returns,
        paramNumber(params, "horizon", 30),
        paramNumber(params, "paths", 200),
      );
      if (!fan) throw new Error("not enough returns");
      const colors = ["#e05a5f", "#d7a45a", "#4ade9a", "#72a7d8", "#a78bfa"];
      return {
        kind: "line",
        title: `Monte Carlo fan · ${group.label}`,
        note: `iid normal · ${returns.length} returns · ${fan.paths} paths · ${fan.horizon} steps · seed ${fan.seed} · simulation, not a forecast`,
        xLabels: Array.from({ length: fan.horizon + 1 }, (_, index) => `+${index}`),
        series: fan.bands.map((band, index) => ({
          label: band.label,
          color: colors[index % colors.length],
          values: band.values,
        })),
        fillBetween: [
          [0, 4],
          [1, 3],
        ],
        format: "percent",
        zeroLine: true,
      };
    },
  },

  /* --------------------------------------------------------------- multivariate */
  {
    id: "multi-correlation",
    label: "Correlation matrix",
    family: "multivariate",
    description: "Pearson correlations of aligned returns.",
    method:
      "Common-date alignment, simple returns, Pearson correlation computed pairwise on complete observations.",
    methodVersion: "1",
    dataRequirements: ["Series with ≥2 groups, or a numeric table"],
    params: [],
    supports: (dataset) => {
      if (dataset.kind === "table") {
        const parsed = tableMatrix(dataset);
        if (!parsed) {
          return { ok: false, reason: "The table has no numeric columns to correlate." };
        }
        const square = parsed.values.length === parsed.columns.length;
        const bounded = parsed.values
          .flat()
          .every((value) => value == null || (value >= -1 && value <= 1));
        return square && bounded
          ? { ok: true }
          : {
              ok: false,
              reason:
                "This table is not a square correlation matrix. Use Numeric matrix to view it as a heatmap.",
            };
      }
      return seriesSupport(2)(dataset);
    },
    build: (dataset) => {
      if (dataset.kind === "table") {
        const payload = tableMatrixPayload(dataset);
        if (!payload) throw new Error("no numeric matrix");
        return payload;
      }
      const groups = groupsOf(dataset);
      const matrix = matrixFromGroups(groups);
      if (!matrix) throw new Error("not enough aligned observations");
      return {
        kind: "matrix",
        title: "Correlation matrix",
        note: "Pearson · aligned simple returns · pairwise complete observations",
        labels: matrix.labels,
        values: matrix.values,
        columnLabels: matrix.labels,
        min: -1,
        max: 1,
        format: "corr",
      };
    },
  },
  {
    id: "multi-matrix",
    label: "Numeric matrix",
    family: "multivariate",
    description: "Heatmap of any numeric table from a run.",
    method: "Values are rendered exactly as stored in the result table; the colour scale is linear between observed min and max.",
    methodVersion: "1",
    dataRequirements: ["Numeric table"],
    params: [],
    supports: (dataset) =>
      dataset.kind === "table" && tableMatrix(dataset)
        ? { ok: true }
        : { ok: false, reason: "Needs a table with numeric columns." },
    build: (dataset) => {
      const payload = tableMatrixPayload(dataset);
      if (!payload) throw new Error("no numeric matrix");
      return payload;
    },
  },
  {
    id: "multi-pca",
    label: "PCA projection",
    family: "multivariate",
    description: "First two principal components of standardised returns.",
    method:
      "Standardised returns (sample mean/σ), covariance, power iteration with deflation. Explained variance is λ_i / Σλ.",
    methodVersion: "1",
    dataRequirements: ["Series with ≥2 groups, ≥5 observations"],
    params: [],
    supports: seriesSupport(2),
    build: (dataset) => {
      const groups = groupsOf(dataset);
      const aligned = alignedReturns(groups);
      const projection = pca2(aligned.matrix, aligned.assets);
      if (!projection) throw new Error("not enough aligned observations");
      return {
        kind: "scatter",
        title: "PCA projection · standardised returns",
        note: `PC1 ${(projection.explained[0] * 100).toFixed(1)}% · PC2 ${(projection.explained[1] * 100).toFixed(1)}% of variance · ${aligned.matrix.length} observations`,
        points: projection.points,
        xLabel: "PC1",
        yLabel: "PC2",
        format: "number",
      };
    },
  },
  {
    id: "multi-comparison",
    label: "Cross-asset comparison",
    family: "multivariate",
    description: "All groups rebased to 100 for shape comparison.",
    method: "Each series divided by its first finite value and multiplied by 100. Units are index points, not prices.",
    methodVersion: "1",
    dataRequirements: ["Series with ≥1 group"],
    params: [],
    supports: seriesSupport(1),
    build: (dataset) => {
      const groups = groupsOf(dataset).map((group) => {
        const base = group.points.find((point) => Number.isFinite(point.value) && point.value !== 0)?.value;
        return {
          label: `${group.label} · rebased`,
          points: group.points.map((point) => ({
            date: point.date,
            value: base ? (point.value / base) * 100 : Number.NaN,
          })),
        };
      });
      const payload = lineFromGroups(groups);
      return { ...payload, note: "Each series rebased to 100 at its first non-zero value." };
    },
  },

  {
    id: "multi-rolling-correlation",
    label: "Rolling correlation",
    family: "multivariate",
    description: "How the relationship between two series changes over time.",
    method:
      "Common-date alignment, simple returns, Pearson r in a trailing window. Positions before the first full window are gaps, never zero. Correlation is not causation.",
    methodVersion: "1",
    dataRequirements: ["Series with ≥2 groups"],
    params: [
      GROUP_PARAM,
      { ...GROUP_PARAM, key: "group2", label: "Second series" },
      { key: "window", label: "Window", type: "number", default: 20, min: 5, max: 120, step: 1 },
    ],
    supports: seriesSupport(2),
    build: (dataset, params) => {
      const first = chosenGroup(dataset, params, "group", 0);
      const second = chosenGroup(dataset, params, "group2", 1);
      if (!first || !second || first.label === second.label) {
        throw new Error("choose two different series");
      }
      const aligned = alignedReturns([first, second]);
      if (aligned.matrix.length < 5) throw new Error("not enough aligned observations");
      const window = paramNumber(params, "window", 20);
      const values = rollingCorrelation(
        aligned.matrix.map((row) => row[0]),
        aligned.matrix.map((row) => row[1]),
        window,
      );
      return {
        kind: "line",
        title: `Rolling correlation · ${first.label} vs ${second.label}`,
        note: `Pearson r · ${window}-observation window · ${aligned.matrix.length} aligned returns`,
        xLabels: aligned.dates,
        series: [{ label: "r", color: COLORS[5], values }],
        format: "number",
        zeroLine: true,
      };
    },
  },

  /* ------------------------------------------------------------ microstructure */
  {
    id: "micro-depth",
    label: "Order-book depth",
    family: "microstructure",
    description: "Cumulative bid and ask liquidity against price.",
    method: "Cumulative size from the snapshot's levels; displayed liquidity only, not executed volume.",
    methodVersion: "1",
    dataRequirements: ["Order-book snapshot"],
    params: [],
    supports: depthSupport,
    build: (dataset) => {
      if (dataset.kind !== "depth") throw new Error("depth required");
      let bidTotal = 0;
      const bids: Array<[number, number]> = [...dataset.bids]
        .sort((left, right) => right.price - left.price)
        .map((level) => {
          bidTotal += level.size;
          return [level.price, bidTotal];
        });
      let askTotal = 0;
      const asks: Array<[number, number]> = [...dataset.asks]
        .sort((left, right) => left.price - right.price)
        .map((level) => {
          askTotal += level.size;
          return [level.price, askTotal];
        });
      return {
        kind: "depth",
        title: "Cumulative order-book depth",
        note: `${bids.length} bid levels · ${asks.length} ask levels · displayed liquidity`,
        bids,
        asks,
      };
    },
  },
  {
    id: "micro-footprint",
    label: "Footprint",
    family: "microstructure",
    description: "Aggressor buy and sell volume per price level.",
    method:
      "Trades grouped by price; buy/sell volume uses the venue aggressor flag only. Trades without a side are excluded and counted.",
    methodVersion: "1",
    dataRequirements: ["Trade-level data with aggressor side"],
    params: [
      { key: "levels", label: "Price levels", type: "number", default: 14, min: 5, max: 30, step: 1 },
    ],
    supports: tradesSupport,
    build: (dataset, params) => {
      if (dataset.kind !== "trades") throw new Error("trades required");
      const sided = dataset.trades.filter((trade) => trade.side != null);
      if (sided.length === 0) throw new Error("no sided trades");
      const min = Math.min(...sided.map((trade) => trade.price));
      const max = Math.max(...sided.map((trade) => trade.price));
      const levelCount = paramNumber(params, "levels", 14);
      const width = (max - min) / levelCount || max / levelCount || 1;
      const rows = Array.from({ length: levelCount }, (_, index) => ({
        price: min + (index + 0.5) * width,
        buy: 0,
        sell: 0,
      }));
      for (const trade of sided) {
        const index = Math.min(
          levelCount - 1,
          Math.max(0, Math.floor((trade.price - min) / width)),
        );
        if (trade.side === "buy") rows[index].buy += trade.qty;
        else rows[index].sell += trade.qty;
      }
      const maxTotal = Math.max(1, ...rows.map((row) => row.buy + row.sell));
      return {
        kind: "footprint",
        title: "Footprint · volume at price",
        note: `${sided.length} sided trades · ${dataset.trades.length - sided.length} without a side excluded`,
        rows,
        maxTotal,
      };
    },
  },
  {
    id: "micro-cvd",
    label: "Cumulative volume delta",
    family: "microstructure",
    description: "Running signed volume from the aggressor tape.",
    method:
      "Delta = +qty for buy-aggressor trades, −qty for sell-aggressor trades, cumulated in trade-time order. Unsided trades are excluded.",
    methodVersion: "1",
    dataRequirements: ["Trade-level data with aggressor side"],
    params: [],
    supports: tradesSupport,
    build: (dataset) => {
      if (dataset.kind !== "trades") throw new Error("trades required");
      const ordered = [...dataset.trades].sort((left, right) => left.tradeAt - right.tradeAt);
      let running = 0;
      const points = ordered
        .filter((trade) => trade.side != null)
        .map((trade) => {
          running += trade.side === "buy" ? trade.qty : -trade.qty;
          return { at: trade.tradeAt, value: running };
        });
      if (points.length === 0) throw new Error("no sided trades");
      return {
        kind: "line",
        title: "Cumulative volume delta",
        note: `${points.length} sided trades · ${ordered.length - points.length} excluded without a side`,
        xLabels: points.map((point) => new Date(point.at).toISOString().slice(11, 23)),
        series: [{ label: "CVD", color: COLORS[0], values: points.map((point) => point.value) }],
        format: "number",
        zeroLine: true,
        area: true,
      };
    },
  },
  {
    id: "micro-spread",
    label: "Spread analysis",
    family: "microstructure",
    description: "Best bid/ask spread across the recorded session, in basis points.",
    method:
      "Spread = (best ask − best bid) / mid × 10,000 at each recorded snapshot. The session is recorded forward from the live book; no historical spread is reconstructed.",
    methodVersion: "2",
    dataRequirements: ["Recorded live order-book snapshots"],
    params: [],
    supports: bookHistorySupport,
    build: (dataset) => {
      if (dataset.kind !== "bookhistory") throw new Error("book history required");
      const payload = bookSpreadPayload(dataset.snapshots);
      if (!payload) throw new Error("not enough valid book snapshots");
      return payload;
    },
  },
  {
    id: "bookmap-heatmap",
    label: "Bookmap liquidity heatmap",
    family: "microstructure",
    description:
      "Full-depth Bookmap-style liquidity heatmap: resting size by price over time, executed-volume bubbles and a traded-volume profile.",
    method:
      "A full-depth public L2 book is maintained from the venue feed (Coinbase Exchange WebSocket, fallback Kraken WebSocket v2 or REST depth) and sampled once per second into 0.01%-of-mid buckets over ±1%. Colour shows displayed resting size; bubbles show executed volume aggregated per bucket at trade price, with shape and colour encoding the venue-reported aggressor side; the right strip sums executed volume by price. Mid is drawn as a line. Replay walks the frames recorded in this browser session; nothing is backfilled or reconstructed.",
    methodVersion: "1",
    dataRequirements: ["Forward-recorded full-depth L2 book + executed prints"],
    params: [
      {
        key: "depth",
        label: "Depth each side",
        type: "select",
        default: "0.5",
        options: BOOKMAP_DEPTH_OPTIONS,
        help: "Visible price range around each frame's mid. The recorder keeps ±1% in 0.01% buckets.",
      },
      {
        key: "window",
        label: "Time window",
        type: "select",
        default: "180000",
        options: BOOKMAP_WINDOW_OPTIONS,
        help: "Rolling window shown live. Replay and controls inside the chart can change it too.",
      },
      {
        key: "bubbles",
        label: "Executed-volume bubbles",
        type: "toggle",
        default: true,
      },
      {
        key: "profile",
        label: "Traded-volume profile",
        type: "toggle",
        default: true,
      },
    ],
    supports: bookmapSupport,
    build: (dataset, params) => {
      if (dataset.kind !== "bookframes") throw new Error("full-depth book recording required");
      return bookmapPayload(dataset, params);
    },
  },
  {
    id: "micro-liquidity",
    label: "Liquidity heatmap",
    family: "microstructure",
    description:
      "Compact resting liquidity across price and time from top-25 book snapshots (use Bookmap liquidity heatmap for full depth, bubbles and replay).",
    method:
      "Every second the live top-25 L2 snapshot is sampled; displayed size is summed into fixed price buckets. This is a forward recording of this session, not reconstructed history.",
    methodVersion: "2",
    dataRequirements: ["Recorded live order-book snapshots"],
    params: [],
    supports: bookHistorySupport,
    build: (dataset) => {
      if (dataset.kind !== "bookhistory") throw new Error("book history required");
      const payload = bookHeatmapPayload(dataset.snapshots);
      if (!payload) throw new Error("not enough book snapshots");
      return payload;
    },
  },
  {
    id: "micro-execution",
    label: "Execution quality",
    family: "microstructure",
    description: "Slippage, shortfall and latency.",
    method: "Needs recorded order intents with benchmark prices and fills.",
    methodVersion: "1",
    dataRequirements: ["Execution records"],
    params: [],
    supports: () =>
      unavailable(
        "Needs execution records (intent benchmark, reported fill, timestamps). None is attached to this research dataset.",
      ),
    build: () => {
      throw new Error("unsupported");
    },
  },
  ...LIVE_VIZ_DEFINITIONS,
];

export function vizById(id: string): VizDefinition | undefined {
  return VIZ_DEFINITIONS.find((definition) => definition.id === id);
}

export function supportedDefinitions(dataset: VizDataset | null): Array<{
  definition: VizDefinition;
  support: VizSupport;
}> {
  return VIZ_DEFINITIONS.map((definition) => ({
    definition,
    support: dataset
      ? definition.supports(dataset)
      : { ok: false, reason: "Select a dataset first." },
  }));
}
