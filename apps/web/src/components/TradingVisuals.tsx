"use client";

import { useMemo } from "react";

import { useBars, useBinanceDepth, useBinanceTrades } from "@/lib/hooks";

import VisualizationStudio from "./viz/VisualizationStudio";

interface TradingVisualsProps {
  symbol: string;
  interval: string;
  range: string;
  symbols: string[];
  onSelectSymbol: (symbol: string) => void;
}

/**
 * Chart-side visuals: the same audited visualization registry used by Quant
 * Lab, fed by the live bars, aggressor tape and order book of the active
 * pair. Switching the pair here switches the chart behind the panel too.
 */
export default function TradingVisuals({
  symbol,
  interval,
  range,
  symbols,
  onSelectSymbol,
}: TradingVisualsProps) {
  const bars = useBars(symbol, interval, range);
  const trades = useBinanceTrades(symbol);
  const book = useBinanceDepth(symbol);

  const rows = useMemo(() => bars.envelope?.data.bars ?? [], [bars.envelope]);
  const pairOptions = useMemo(
    () => Array.from(new Set([symbol, ...symbols].filter(Boolean))),
    [symbol, symbols],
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
          {trades.trades.length} trades
        </span>
      </div>
      <VisualizationStudio
        run={null}
        result={null}
        marketBars={marketBars}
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
