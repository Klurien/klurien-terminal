import type { OrderBookLevel } from "@/lib/hooks";
import type { VenueTrade } from "@/lib/liveCandles";
import type { Bar, QuantLabTable } from "@/lib/types";

export type VizFamily = "price" | "statistics" | "risk" | "microstructure" | "multivariate";

export const VIZ_FAMILIES: Array<{ id: VizFamily; label: string; note: string }> = [
  { id: "price", label: "Price", note: "candles · lines · profiles" },
  { id: "statistics", label: "Statistics", note: "distributions · regression · volatility" },
  { id: "risk", label: "Risk", note: "drawdown · VaR · frontier · factors" },
  { id: "microstructure", label: "Microstructure", note: "depth · flow · spread · execution" },
  { id: "multivariate", label: "Multivariate", note: "correlation · PCA · comparison" },
];

export interface VizProvenance {
  source: string;
  runId?: string;
  resultHash?: string;
  snapshotIds?: number[];
  symbols: string[];
  interval?: string;
  range?: string;
  retrievedAt?: string;
  timezone: string;
}

export interface SeriesGroup {
  label: string;
  points: Array<{ date: string; value: number }>;
}

/** One sampled order-book snapshot from a live session. */
export interface BookSnapshot {
  at: number;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
}

/**
 * Bookmap-style full-depth book recording grid. Resting size is summed into
 * percent-of-mid buckets: index 0 is nearest the mid and each step is
 * BOOK_BUCKET_PCT percent of the frame mid. 1bp × 100 buckets covers ±1%.
 */
export const BOOK_BUCKET_PCT = 0.01;
export const BOOK_BUCKETS = 100;

/** One aggregated executed print inside a recorded book frame. */
export interface BookBubble {
  price: number;
  qty: number;
  side: "buy" | "sell" | null;
}

/** One forward-recorded frame of the live full-depth order book. */
export interface BookFrame {
  at: number;
  mid: number;
  bestBid: number;
  bestAsk: number;
  /** Displayed resting size per bucket, index 0 closest to mid. */
  bid: number[];
  ask: number[];
  /** Levels that fell inside the ±1% window at sample time. */
  bidLevels: number;
  askLevels: number;
  /** Executed prints aggregated per price bucket and aggressor side. */
  bubbles: BookBubble[];
}

/** A declarative 3D scene rendered by the lazy three.js adapter. */
export type ThreeScene =
  | {
      kind: "surface";
      xLabels: string[];
      yLabels: string[];
      /** Row-major: rows are y, columns are x. */
      values: Array<Array<number | null>>;
      xName: string;
      yName: string;
      zName: string;
      diverging?: boolean;
    }
  | {
      kind: "points";
      points: Array<{ x: number; y: number; z: number; color?: string; label?: string }>;
      xName: string;
      yName: string;
      zName: string;
    }
  | {
      kind: "bars3d";
      xLabels: string[];
      yLabels: string[];
      values: Array<Array<number | null>>;
      xName: string;
      yName: string;
      zName: string;
      diverging?: boolean;
    };

export type VizDataset =
  | {
      id: string;
      label: string;
      kind: "series";
      provenance: VizProvenance;
      title: string;
      groups: SeriesGroup[];
    }
  | {
      id: string;
      label: string;
      kind: "table";
      provenance: VizProvenance;
      table: QuantLabTable;
    }
  | {
      id: string;
      label: string;
      kind: "trades";
      provenance: VizProvenance;
      trades: VenueTrade[];
    }
  | {
      id: string;
      label: string;
      kind: "depth";
      provenance: VizProvenance;
      bids: OrderBookLevel[];
      asks: OrderBookLevel[];
    }
  | {
      id: string;
      label: string;
      kind: "bookhistory";
      provenance: VizProvenance;
      snapshots: BookSnapshot[];
    }
  | {
      id: string;
      label: string;
      kind: "bookframes";
      provenance: VizProvenance;
      symbol: string;
      venue: string;
      transport: string;
      status?: string;
      detail?: string | null;
      frames: BookFrame[];
      /** Live tape used as bubble fallback when the book transport has no trades. */
      trades: VenueTrade[];
    }
  | {
      id: string;
      label: string;
      kind: "bars";
      provenance: VizProvenance;
      bars: Bar[];
    };

export type VizParamType = "number" | "select" | "toggle";

export interface VizParam {
  key: string;
  label: string;
  type: VizParamType;
  default: string | number | boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: Array<{ value: string; label: string }>;
  help?: string;
}

export type VizPayload =
  | {
      kind: "line";
      title: string;
      note?: string;
      xLabels: string[];
      series: Array<{ label: string; color?: string; values: Array<number | null> }>;
      /** Index pairs (lower, upper) to shade between, drawn under the lines. */
      fillBetween?: Array<[number, number]>;
      format?: "number" | "percent" | "price";
      zeroLine?: boolean;
      area?: boolean;
    }
  | {
      kind: "histogram";
      title: string;
      note?: string;
      bins: Array<{ x0: number; x1: number; count: number }>;
      density?: Array<{ x: number; y: number }>;
      markers?: Array<{ value: number; label: string; tone: "up" | "down" | "warn" }>;
      format?: "number" | "percent";
    }
  | {
      kind: "scatter";
      title: string;
      note?: string;
      points: Array<{ x: number; y: number; label?: string }>;
      fit?: { slope: number; intercept: number };
      highlights?: Array<{ x: number; y: number; label: string; tone: "up" | "down" | "warn" }>;
      xLabel: string;
      yLabel: string;
      format?: "number" | "percent";
    }
  | {
      kind: "matrix";
      title: string;
      note?: string;
      labels: string[];
      values: Array<Array<number | null>>;
      columnLabels?: string[];
      min: number;
      max: number;
      format: "corr" | "number";
    }
  | {
      kind: "bars";
      title: string;
      note?: string;
      items: Array<{ label: string; value: number; tone?: string }>;
      format?: "number" | "percent";
      horizontal?: boolean;
    }
  | {
      kind: "depth";
      title: string;
      note?: string;
      bids: Array<[number, number]>;
      asks: Array<[number, number]>;
    }
  | {
      kind: "candles";
      title: string;
      note?: string;
      bars: Bar[];
      variant?: "ohlc" | "heikin";
    }
  | {
      kind: "footprint";
      title: string;
      note?: string;
      rows: Array<{ price: number; buy: number; sell: number }>;
      maxTotal: number;
    }
  | {
      kind: "heatmap";
      title: string;
      note?: string;
      xLabels: string[];
      yLabels: string[];
      /** Row-major values, row 0 rendered at the top. */
      values: Array<Array<number | null>>;
      min: number;
      max: number;
      xLabel?: string;
      yLabel?: string;
      format?: "number" | "percent";
    }
  | {
      kind: "bookmap";
      title: string;
      note?: string;
      symbol: string;
      /** Base asset used for size labels. */
      unit: string;
      venue: string;
      /** Recorder status and detail for the session badge. */
      status?: string;
      detail?: string | null;
      /** Recorded bucket width as percent of frame mid. */
      bucketPct: number;
      /** Visible depth each side of mid, percent. */
      depthPct: number;
      /** Forward-recorded frames, oldest first. The renderer applies the window. */
      frames: BookFrame[];
      /** Rolling window in milliseconds; 0 shows the whole session. */
      windowMs: number;
      bubblesEnabled: boolean;
      profileEnabled: boolean;
      /** Colour scale cap: high quantile of displayed resting bucket size. */
      colorCap: number;
      /** Bubble size reference: high quantile of executed quantities. */
      qtyCap: number;
      /** True when bubbles come from the separate live tape, not the book feed. */
      bubblesFromTape: boolean;
      /** Tape prints in the recorded range, only populated for the fallback. */
      tape: Array<{
        at: number;
        price: number;
        qty: number;
        side: "buy" | "sell" | null;
      }>;
    }
  | {
      kind: "echarts";
      title: string;
      note?: string;
      /** A prepared Apache ECharts option; engines are lazy-loaded. */
      option: Record<string, unknown>;
    }
  | {
      kind: "three";
      title: string;
      note?: string;
      /** Declarative scene; the three.js adapter is lazy-loaded. */
      scene: ThreeScene;
    };

export interface VizSupport {
  ok: boolean;
  reason?: string;
}

export interface VizDefinition {
  id: string;
  label: string;
  family: VizFamily;
  description: string;
  /** Human-readable analytical method and convention. */
  method: string;
  methodVersion: string;
  /** What data the method actually needs. */
  dataRequirements: string[];
  params: VizParam[];
  supports: (dataset: VizDataset) => VizSupport;
  build: (dataset: VizDataset, params: Record<string, string | number | boolean>) => VizPayload;
}

export function paramNumber(
  params: Record<string, string | number | boolean>,
  key: string,
  fallback: number,
): number {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function paramString(
  params: Record<string, string | number | boolean>,
  key: string,
  fallback: string,
): string {
  const value = params[key];
  return typeof value === "string" ? value : fallback;
}

export function paramBool(
  params: Record<string, string | number | boolean>,
  key: string,
  fallback: boolean,
): boolean {
  const value = params[key];
  return typeof value === "boolean" ? value : fallback;
}

export function defaultParams(definition: VizDefinition): Record<string, string | number | boolean> {
  const output: Record<string, string | number | boolean> = {};
  for (const param of definition.params) output[param.key] = param.default;
  return output;
}
