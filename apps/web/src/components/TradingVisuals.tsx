"use client";

import { useEffect, useMemo, useState } from "react";

import {
  fetchLiveBrowserBars,
  useBars,
  useBinanceDepth,
  useBinanceTrades,
} from "@/lib/hooks";
import type { SeriesGroup, VizFamily } from "@/lib/viz/types";

import VisualizationStudio from "./viz/VisualizationStudio";

interface TradingVisualsProps {
  symbol: string;
  interval: string;
  range: string;
  symbols: string[];
  onSelectSymbol: (symbol: string) => void;
}

/**
 * Fetches a handful of watchlist pairs as daily close series for cross-asset
 * visuals. Only runs when the multivariate family is opened, so ordinary chart
 * use does not pay for six extra requests.
 */
function useMultiPairSeries(symbols: string[], enabled: boolean) {
  const key = symbols.slice(0, 6).join(",");
  const [state, setState] = useState<{ key: string; groups: SeriesGroup[]; errors: string[] }>({
    key: "",
    groups: [],
    errors: [],
  });

  useEffect(() => {
    if (!enabled || !key) return;
    const controller = new AbortController();
    let active = true;
    const load = async () => {
      const results = await Promise.allSettled(
        key.split(",").map(async (symbol) => {
          const envelope = await fetchLiveBrowserBars(symbol, "1d", "all", controller.signal);
          return { symbol, bars: envelope.data.bars };
        }),
      );
      if (!active) return;
      const groups: SeriesGroup[] = [];
      const errors: string[] = [];
      for (const result of results) {
        if (result.status === "fulfilled") {
          groups.push({
            label: result.value.symbol,
            points: result.value.bars.map((bar, index) => ({
              date:
                typeof bar.time === "number"
                  ? new Date(bar.time * 1000).toISOString()
                  : String(bar.time ?? index),
              value: bar.close,
            })),
          });
        } else {
          errors.push(String(result.reason));
        }
      }
      setState({ key, groups, errors });
    };
    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [enabled, key]);

  return {
    groups: state.key === key ? state.groups : [],
    errors: state.key === key ? state.errors : [],
    loading: enabled && state.key !== key,
  };
}

/**
 * Chart-side visuals: the same audited visualization registry used by Quant
 * Lab, fed by the live bars, aggressor tape and order book of the active
 * pair. Long daily history and a multi-pair close series are loaded so
 * month-scale and cross-asset visuals work without any dataset setup.
 */
export default function TradingVisuals({
  symbol,
  interval,
  range,
  symbols,
  onSelectSymbol,
}: TradingVisualsProps) {
  const bars = useBars(symbol, interval, range);
  // A second, longer series: daily bars over the full browser history. It
  // makes the monthly heatmap and multi-year statistics available regardless
  // of the chart's current zoom.
  const history = useBars(symbol, "1d", "all");
  const trades = useBinanceTrades(symbol);
  const book = useBinanceDepth(symbol);
  const [family, setFamily] = useState<VizFamily>("price");

  const rows = useMemo(() => bars.envelope?.data.bars ?? [], [bars.envelope]);
  const historyRows = useMemo(
    () => history.envelope?.data.bars ?? [],
    [history.envelope],
  );
  const pairOptions = useMemo(
    () => Array.from(new Set([symbol, ...symbols].filter(Boolean))),
    [symbol, symbols],
  );
  const multi = useMultiPairSeries(
    pairOptions,
    family !== "price" && family !== "microstructure",
  );
  const marketBars = useMemo(
    () =>
      rows.length > 0
        ? {
            bars: rows,
            symbol,
            interval,
            range,
            at: bars.envelope?.meta.served_at ?? bars.envelope?.meta.retrieved_at ?? null,
          }
        : undefined,
    [bars.envelope, interval, range, rows, symbol],
  );
  const historyBars = useMemo(
    () =>
      historyRows.length > 1
        ? {
            bars: historyRows,
            symbol,
            interval: "1d",
            range: "all",
            at: history.envelope?.meta.served_at ?? history.envelope?.meta.retrieved_at ?? null,
          }
        : undefined,
    [history.envelope, historyRows, symbol],
  );

  return (
    <div className="chart-visuals">
      <div className="chart-visuals-bar">
        <label className="chart-visuals-pair">
          <span>Pair</span>
          <select
            value={symbol}
            onChange={(event) => onSelectSymbol(event.target.value)}
            aria-label="Visualization pair"
          >
            {pairOptions.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>
        <span className="chart-visuals-context">
          {interval.toUpperCase()} · {range.toUpperCase()} · {rows.length} bars ·{" "}
          {trades.trades.length} trades · {historyRows.length} daily history
          {family !== "price" && family !== "microstructure"
            ? multi.loading
              ? " · loading pair matrix…"
              : ` · ${multi.groups.length} pairs aligned`
            : ""}
        </span>
      </div>
      <VisualizationStudio
        run={null}
        result={null}
        marketBars={marketBars}
        historyBars={historyBars}
        liveSeries={multi.groups}
        onFamilyChange={setFamily}
        liveTrades={trades.trades}
        liveDepth={
          book.bids.length + book.asks.length > 1
            ? { bids: book.bids, asks: book.asks, status: book.status }
            : null
        }
        pairSymbol={symbol}
        pairOptions={pairOptions}
        showPairSelector={false}
        autoDataset
        onSelectSymbol={onSelectSymbol}
        initialFamily="price"
      />
      <p className="chart-visuals-source">
        {bars.error
          ? `Series error · ${bars.error}`
          : bars.loading
            ? `Loading ${symbol} ${interval} bars…`
            : `${symbol} · ${interval} · ${range} · ${rows.length} bars · live chart context, not a pinned research snapshot.`}
      </p>
    </div>
  );
}
