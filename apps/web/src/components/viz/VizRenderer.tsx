"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef } from "react";

import type { Bar } from "@/lib/types";

import type { VizPayload } from "@/lib/viz/types";

const EChartView = dynamic(() => import("./EChartView"), {
  ssr: false,
  loading: () => <div className="viz-echart is-loading">Loading visualization engine…</div>,
});

const ThreeView = dynamic(() => import("./ThreeView"), {
  ssr: false,
  loading: () => <div className="viz-echart is-loading">Loading 3D engine…</div>,
});

const BookmapView = dynamic(() => import("./BookmapView"), {
  ssr: false,
  loading: () => <div className="viz-echart is-loading">Loading Bookmap heatmap…</div>,
});

const WIDTH = 720;
const HEIGHT = 260;
const PAD = { left: 52, right: 18, top: 16, bottom: 30 };

function formatNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  if (magnitude >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (magnitude >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  if (magnitude >= 100) return value.toFixed(1);
  if (magnitude >= 1) return value.toFixed(3);
  if (magnitude >= 0.0001) return value.toFixed(5);
  if (magnitude === 0) return "0";
  return value.toExponential(2);
}

function formatValue(value: number | null | undefined, format?: "number" | "percent" | "price"): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (format === "percent") return `${(value * 100).toFixed(2)}%`;
  return formatNumber(value);
}

function extent(values: Array<number | null | undefined>): [number, number] {
  const finite = values.filter((value): value is number => value != null && Number.isFinite(value));
  if (finite.length === 0) return [0, 1];
  let minimum = Math.min(...finite);
  let maximum = Math.max(...finite);
  if (minimum === maximum) {
    minimum -= 1;
    maximum += 1;
  }
  const pad = (maximum - minimum) * 0.06;
  return [minimum - pad, maximum + pad];
}

function scale(value: number, domain: [number, number], range: [number, number]): number {
  const span = domain[1] - domain[0] || 1;
  return range[0] + ((value - domain[0]) / span) * (range[1] - range[0]);
}

function ticks(domain: [number, number], count: number): number[] {
  return Array.from({ length: count }, (_, index) =>
    domain[0] + ((domain[1] - domain[0]) * index) / Math.max(1, count - 1),
  );
}

function Frame({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="viz-frame">
      <div className="viz-frame-head">
        <span>{title}</span>
        {note ? <small>{note}</small> : null}
      </div>
      {children}
    </div>
  );
}

function Empty({ message }: { message: string }) {
  return <p className="viz-empty">{message}</p>;
}

const FALLBACK_COLORS = ["#f2f2f2", "#a8a8a8", "#d7a45a", "#f0616d"];

function LineView({ payload }: { payload: Extract<VizPayload, { kind: "line" }> }) {
  const allValues = payload.series.flatMap((series) => series.values);
  const yDomain = extent(allValues);
  if (payload.zeroLine) yDomain[0] = Math.min(0, yDomain[0]);
  if (payload.zeroLine) yDomain[1] = Math.max(0, yDomain[1]);
  const innerWidth = WIDTH - PAD.left - PAD.right;
  const innerHeight = HEIGHT - PAD.top - PAD.bottom;
  const step = payload.xLabels.length > 1 ? innerWidth / (payload.xLabels.length - 1) : innerWidth;
  const x = (index: number) => PAD.left + index * step;
  const y = (value: number) => PAD.top + innerHeight - ((value - yDomain[0]) / (yDomain[1] - yDomain[0] || 1)) * innerHeight;
  const xTickIndexes = Array.from(
    new Set(
      [0, 0.25, 0.5, 0.75, 1].map((fraction) =>
        Math.round(fraction * (payload.xLabels.length - 1)),
      ),
    ),
  ).filter((index) => index >= 0 && index < payload.xLabels.length);
  const finitePoints = allValues.filter((value) => value != null && Number.isFinite(value)).length;
  return (
    <div className="viz-line">
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="viz-svg" role="img" aria-label={payload.title}>
        {ticks(yDomain, 5).map((tick) => (
          <g key={`y-${tick}`}>
            <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(tick)} y2={y(tick)} className="viz-grid" />
            <text x={PAD.left - 6} y={y(tick) + 3} textAnchor="end" className="viz-axis-label">
              {formatValue(tick, payload.format)}
            </text>
          </g>
        ))}
        {payload.zeroLine && yDomain[0] <= 0 && yDomain[1] >= 0 ? (
          <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(0)} y2={y(0)} className="viz-zero" />
        ) : null}
        {xTickIndexes.map((index) => (
          <text
            key={`x-${index}`}
            x={x(index)}
            y={HEIGHT - 10}
            textAnchor={index === 0 ? "start" : index === payload.xLabels.length - 1 ? "end" : "middle"}
            className="viz-axis-label"
          >
            {payload.xLabels[index]}
          </text>
        ))}
        {(payload.fillBetween ?? []).map(([lowerIndex, upperIndex], bandIndex) => {
          const upper = payload.series[upperIndex];
          const lower = payload.series[lowerIndex];
          if (!upper || !lower) return null;
          const commands: string[] = [];
          upper.values.forEach((value, index) => {
            if (value == null || !Number.isFinite(value)) return;
            commands.push(`${commands.length === 0 ? "M" : "L"}${x(index).toFixed(2)} ${y(value).toFixed(2)}`);
          });
          for (let index = lower.values.length - 1; index >= 0; index -= 1) {
            const value = lower.values[index];
            if (value == null || !Number.isFinite(value)) continue;
            commands.push(`L${x(index).toFixed(2)} ${y(value).toFixed(2)}`);
          }
          if (commands.length === 0) return null;
          return (
            <path
              key={`band-${bandIndex}`}
              d={`${commands.join(" ")} Z`}
              fill={upper.color ?? FALLBACK_COLORS[upperIndex % FALLBACK_COLORS.length]}
              opacity={0.12}
            />
          );
        })}
        {payload.series.map((series, seriesIndex) => {
          const color = series.color ?? FALLBACK_COLORS[seriesIndex % FALLBACK_COLORS.length];
          let path = "";
          let open = false;
          let firstIndex = -1;
          let lastIndex = -1;
          series.values.forEach((value, index) => {
            if (value == null || !Number.isFinite(value)) {
              open = false;
              return;
            }
            if (firstIndex < 0) firstIndex = index;
            lastIndex = index;
            path += `${open ? "L" : "M"}${x(index).toFixed(2)} ${y(value).toFixed(2)} `;
            open = true;
          });
          const areaPath =
            payload.area && lastIndex >= 0
              ? `${path} L${x(lastIndex).toFixed(2)} ${y(yDomain[0]).toFixed(2)} L${x(firstIndex).toFixed(2)} ${y(yDomain[0]).toFixed(2)} Z`
              : null;
          return (
            <g key={series.label}>
              {areaPath ? <path d={areaPath} fill={color} opacity={0.1} /> : null}
              <path d={path} fill="none" stroke={color} strokeWidth={1.6} />
              {finitePoints <= 400
                ? series.values.map((value, index) =>
                    value == null || !Number.isFinite(value) ? null : (
                      <circle key={`hit-${index}`} cx={x(index)} cy={y(value)} r={5} fill="transparent">
                        <title>{`${payload.xLabels[index] ?? index} · ${formatValue(value, payload.format)}`}</title>
                      </circle>
                    ),
                  )
                : null}
            </g>
          );
        })}
      </svg>
      {payload.series.length > 1 ? (
        <div className="viz-legend">
          {payload.series.map((series, index) => (
            <span key={series.label}>
              <i style={{ background: series.color ?? FALLBACK_COLORS[index % FALLBACK_COLORS.length] }} />
              {series.label}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function HistogramView({ payload }: { payload: Extract<VizPayload, { kind: "histogram" }> }) {
  if (payload.bins.length === 0) return <Empty message="No finite observations to bin." />;
  const xDomain: [number, number] = [payload.bins[0].x0, payload.bins[payload.bins.length - 1].x1];
  const maxCount = Math.max(1, ...payload.bins.map((bin) => bin.count));
  const densityMax = Math.max(0, ...(payload.density ?? []).map((point) => point.y));
  const yDomain: [number, number] = [0, Math.max(maxCount, densityMax) * 1.08];
  const innerWidth = WIDTH - PAD.left - PAD.right;
  const innerHeight = HEIGHT - PAD.top - PAD.bottom;
  const x = (value: number) => scale(value, xDomain, [PAD.left, WIDTH - PAD.right]);
  const y = (value: number) => PAD.top + innerHeight - (value / (yDomain[1] || 1)) * innerHeight;
  const barWidth = innerWidth / payload.bins.length;
  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="viz-svg" role="img" aria-label={payload.title}>
      {ticks(yDomain, 4).map((tick) => (
        <g key={`y-${tick}`}>
          <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(tick)} y2={y(tick)} className="viz-grid" />
          <text x={PAD.left - 6} y={y(tick) + 3} textAnchor="end" className="viz-axis-label">
            {tick.toFixed(0)}
          </text>
        </g>
      ))}
      {ticks(xDomain, 5).map((tick) => (
        <text
          key={`x-${tick}`}
          x={x(tick)}
          y={HEIGHT - 10}
          textAnchor="middle"
          className="viz-axis-label"
        >
          {formatValue(tick, payload.format)}
        </text>
      ))}
      {payload.bins.map((bin, index) => (
        <rect
          key={index}
          x={PAD.left + index * barWidth + 1}
          y={y(bin.count)}
          width={Math.max(1, barWidth - 2)}
          height={Math.max(1, PAD.top + innerHeight - y(bin.count))}
          className="viz-bar"
        >
          <title>{`[${formatValue(bin.x0, payload.format)}, ${formatValue(bin.x1, payload.format)}] · ${bin.count}`}</title>
        </rect>
      ))}
      {payload.density && payload.density.length > 1 ? (
        <path
          d={payload.density
            .map((point, index) => `${index === 0 ? "M" : "L"}${x(point.x).toFixed(2)} ${y(point.y).toFixed(2)}`)
            .join(" ")}
          fill="none"
          stroke="#a8a8a8"
          strokeWidth={1.5}
        />
      ) : null}
      {(payload.markers ?? []).map((marker, index) => (
        <g key={marker.label}>
          <line
            x1={x(marker.value)}
            x2={x(marker.value)}
            y1={PAD.top}
            y2={PAD.top + innerHeight}
            className={`viz-marker is-${marker.tone}`}
          />
          <text
            x={x(marker.value)}
            y={PAD.top - 4 - (index % 2) * 10}
            textAnchor="middle"
            className={`viz-marker-label is-${marker.tone}`}
          >
            {marker.label} {formatValue(marker.value, payload.format)}
          </text>
        </g>
      ))}
    </svg>
  );
}

function ScatterView({ payload }: { payload: Extract<VizPayload, { kind: "scatter" }> }) {
  if (payload.points.length === 0) return <Empty message="No paired observations." />;
  const xDomain = extent([
    ...payload.points.map((point) => point.x),
    ...(payload.highlights ?? []).map((point) => point.x),
  ]);
  const yDomain = extent([
    ...payload.points.map((point) => point.y),
    ...(payload.highlights ?? []).map((point) => point.y),
  ]);
  const x = (value: number) => scale(value, xDomain, [PAD.left, WIDTH - PAD.right]);
  const y = (value: number) => scale(value, yDomain, [PAD.top + HEIGHT - PAD.top - PAD.bottom, PAD.top]);
  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="viz-svg" role="img" aria-label={payload.title}>
      {ticks(yDomain, 5).map((tick) => (
        <g key={`y-${tick}`}>
          <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(tick)} y2={y(tick)} className="viz-grid" />
          <text x={PAD.left - 6} y={y(tick) + 3} textAnchor="end" className="viz-axis-label">
            {formatValue(tick, payload.format)}
          </text>
        </g>
      ))}
      {ticks(xDomain, 5).map((tick) => (
        <text key={`x-${tick}`} x={x(tick)} y={HEIGHT - 10} textAnchor="middle" className="viz-axis-label">
          {formatValue(tick, payload.format)}
        </text>
      ))}
      {payload.fit ? (
        <line
          x1={x(xDomain[0])}
          x2={x(xDomain[1])}
          y1={y(payload.fit.intercept + payload.fit.slope * xDomain[0])}
          y2={y(payload.fit.intercept + payload.fit.slope * xDomain[1])}
          className="viz-fit"
        />
      ) : null}
      {payload.points.map((point, index) => (
        <circle key={index} cx={x(point.x)} cy={y(point.y)} r={2.6} className="viz-point">
          <title>{`${point.label ?? `Observation ${index + 1}`} · x ${formatValue(point.x, payload.format)} · y ${formatValue(point.y, payload.format)}`}</title>
        </circle>
      ))}
      {(payload.highlights ?? []).map((point) => (
        <g key={point.label}>
          <circle cx={x(point.x)} cy={y(point.y)} r={5} className={`viz-highlight is-${point.tone}`} />
          <text x={x(point.x) + 8} y={y(point.y) + 3} className="viz-axis-label">
            {point.label}
          </text>
        </g>
      ))}
      <text x={WIDTH / 2} y={HEIGHT - 1} textAnchor="middle" className="viz-axis-title">
        {payload.xLabel}
      </text>
      <text
        x={10}
        y={HEIGHT / 2}
        textAnchor="middle"
        transform={`rotate(-90 10 ${HEIGHT / 2})`}
        className="viz-axis-title"
      >
        {payload.yLabel}
      </text>
    </svg>
  );
}

function colorFor(value: number | null, min: number, max: number, diverging: boolean): string {
  if (value == null) return "rgba(129, 129, 129, 0.08)";
  if (diverging) {
    const limit = Math.max(Math.abs(min), Math.abs(max), 1e-9);
    const ratio = Math.max(-1, Math.min(1, value / limit));
    return ratio >= 0
      ? `rgba(242, 242, 242, ${0.1 + Math.abs(ratio) * 0.72})`
      : `rgba(240, 97, 109, ${0.1 + Math.abs(ratio) * 0.72})`;
  }
  const ratio = max === min ? 0.5 : (value - min) / (max - min);
  return `rgba(242, 242, 242, ${0.08 + Math.max(0, Math.min(1, ratio)) * 0.68})`;
}

function MatrixView({ payload }: { payload: Extract<VizPayload, { kind: "matrix" }> }) {
  const columns = payload.values[0]?.length ?? 0;
  if (columns === 0) return <Empty message="The matrix has no numeric columns." />;
  const columnLabel = (index: number) => {
    const label = payload.columnLabels?.[index];
    if (!label) return String(index + 1);
    return label.length > 16 ? `${label.slice(0, 15)}…` : label;
  };
  const cellWidth = Math.min(96, (WIDTH - 140) / columns);
  const cellHeight = 26;
  const matrixWidth = cellWidth * columns;
  const startX = 116 + Math.max(0, (WIDTH - 116 - PAD.right - matrixWidth) / 2);
  const height = payload.labels.length * cellHeight + 66;
  return (
    <svg
      viewBox={`0 0 ${WIDTH} ${height}`}
      className="viz-svg viz-matrix"
      role="img"
      aria-label={payload.title}
    >
      {payload.labels.map((label, rowIndex) => (
        <text
          key={`label-${label}-${rowIndex}`}
          x={104}
          y={48 + rowIndex * cellHeight + cellHeight / 2 + 3}
          textAnchor="end"
          className="viz-axis-label"
        >
          {label}
        </text>
      ))}
      {Array.from({ length: columns }, (_, columnIndex) => (
        <text
          key={`column-${columnIndex}`}
          x={startX + columnIndex * cellWidth + cellWidth / 2}
          y={40}
          textAnchor="end"
          transform={`rotate(-32 ${startX + columnIndex * cellWidth + cellWidth / 2} 40)`}
          className="viz-axis-label"
        >
          {columnLabel(columnIndex)}
        </text>
      ))}
      {payload.values.map((row, rowIndex) =>
        row.map((value, columnIndex) => (
          <g key={`${rowIndex}-${columnIndex}`}>
            <rect
              x={startX + columnIndex * cellWidth}
              y={44 + rowIndex * cellHeight}
              width={cellWidth - 2}
              height={cellHeight - 2}
              rx={2}
              fill={colorFor(value, payload.min, payload.max, payload.format === "corr")}
            >
              <title>{`${payload.labels[rowIndex]} × ${columnLabel(columnIndex)}: ${value == null ? "n/a" : value.toFixed(4)}`}</title>
            </rect>
            {cellWidth >= 44 && value != null ? (
              <text
                x={startX + columnIndex * cellWidth + (cellWidth - 2) / 2}
                y={44 + rowIndex * cellHeight + cellHeight / 2 + 3}
                textAnchor="middle"
                className="viz-cell-label"
              >
                {payload.format === "corr" ? value.toFixed(2) : formatNumber(value)}
              </text>
            ) : null}
          </g>
        )),
      )}
      <text x={116} y={height - 6} className="viz-axis-label">
        {payload.format === "corr"
          ? "Pearson r · −1 red · 0 neutral · +1 white"
          : "Linear colour scale · observed min → max"}
      </text>
    </svg>
  );
}

function BarsView({ payload }: { payload: Extract<VizPayload, { kind: "bars" }> }) {
  if (payload.items.length === 0) return <Empty message="No values to draw." />;
  if (payload.horizontal) {
    const max = Math.max(1e-9, ...payload.items.map((item) => Math.abs(item.value)));
    return (
      <div className="viz-bars-h">
        {payload.items.map((item, index) => (
          <div className="viz-bar-row" key={`${item.label}-${index}`}>
            <span className="viz-bar-label">{item.label}</span>
            <div className="viz-bar-track">
              <i
                className={`viz-bar-fill tone-${item.tone ?? "accent"}`}
                style={{ width: `${(Math.abs(item.value) / max) * 100}%` }}
              />
            </div>
            <span className="viz-bar-value">{formatValue(item.value, payload.format)}</span>
          </div>
        ))}
      </div>
    );
  }
  const max = Math.max(1e-9, ...payload.items.map((item) => Math.abs(item.value)));
  return (
    <div className="viz-bars-v">
      {payload.items.map((item, index) => (
        <div className="viz-bar-col" key={`${item.label}-${index}`}>
          <span className="viz-bar-value">{formatValue(item.value, payload.format)}</span>
          <div className="viz-bar-col-track">
            <i
              className={`viz-bar-fill tone-${item.tone ?? "accent"}`}
              style={{ height: `${(Math.abs(item.value) / max) * 100}%` }}
            />
          </div>
          <span className="viz-bar-label">{item.label}</span>
        </div>
      ))}
    </div>
  );
}

function DepthView({ payload }: { payload: Extract<VizPayload, { kind: "depth" }> }) {
  if (payload.bids.length + payload.asks.length === 0) return <Empty message="No depth levels." />;
  const prices = [...payload.bids, ...payload.asks].map(([price]) => price);
  const totals = [...payload.bids, ...payload.asks].map(([, total]) => total);
  const xDomain = extent(prices);
  const yDomain: [number, number] = [0, Math.max(1, ...totals) * 1.06];
  const x = (value: number) => scale(value, xDomain, [PAD.left, WIDTH - PAD.right]);
  const y = (value: number) =>
    HEIGHT - PAD.bottom - (value / yDomain[1]) * (HEIGHT - PAD.top - PAD.bottom);
  const path = (levels: Array<[number, number]>) =>
    levels.map(([price, total], index) => `${index === 0 ? "M" : "L"}${x(price)} ${y(total)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="viz-svg" role="img" aria-label={payload.title}>
      {ticks(yDomain, 4).map((tick) => (
        <g key={tick}>
          <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(tick)} y2={y(tick)} className="viz-grid" />
          <text x={PAD.left - 6} y={y(tick) + 3} textAnchor="end" className="viz-axis-label">
            {formatNumber(tick)}
          </text>
        </g>
      ))}
      <path d={path(payload.bids)} className="viz-depth-bid" />
      <path d={path(payload.asks)} className="viz-depth-ask" />
      {ticks(xDomain, 5).map((tick) => (
        <text key={`x-${tick}`} x={x(tick)} y={HEIGHT - 10} textAnchor="middle" className="viz-axis-label">
          {formatNumber(tick)}
        </text>
      ))}
    </svg>
  );
}

function CandlesView({ payload }: { payload: Extract<VizPayload, { kind: "candles" }> }) {
  if (payload.bars.length < 2) return <Empty message="Not enough bars." />;
  const values = payload.bars.flatMap((bar) => [bar.low, bar.high]);
  const yDomain = extent(values);
  const innerWidth = WIDTH - PAD.left - PAD.right;
  const innerHeight = HEIGHT - PAD.top - PAD.bottom;
  const slot = innerWidth / payload.bars.length;
  const bodyWidth = Math.max(1, Math.min(8, slot * 0.6));
  const y = (value: number) => scale(value, yDomain, [PAD.top + innerHeight, PAD.top]);
  const x = (index: number) => PAD.left + slot * index + slot / 2;
  const label = (bar: Bar) =>
    typeof bar.time === "number"
      ? new Date(bar.time * 1000).toISOString().slice(0, 16).replace("T", " ")
      : String(bar.time);
  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="viz-svg" role="img" aria-label={payload.title}>
      {ticks(yDomain, 5).map((tick) => (
        <g key={tick}>
          <line x1={PAD.left} x2={WIDTH - PAD.right} y1={y(tick)} y2={y(tick)} className="viz-grid" />
          <text x={PAD.left - 6} y={y(tick) + 3} textAnchor="end" className="viz-axis-label">
            {formatNumber(tick)}
          </text>
        </g>
      ))}
      {payload.bars.map((bar, index) => {
        const up = bar.close >= bar.open;
        const top = y(Math.max(bar.open, bar.close));
        const bottom = y(Math.min(bar.open, bar.close));
        return (
          <g key={`${bar.time}-${index}`} className={up ? "viz-candle is-up" : "viz-candle is-down"}>
            <title>{`${label(bar)} · O ${bar.open} H ${bar.high} L ${bar.low} C ${bar.close}`}</title>
            <line x1={x(index)} x2={x(index)} y1={y(bar.high)} y2={y(bar.low)} />
            <rect
              x={x(index) - bodyWidth / 2}
              y={top}
              width={bodyWidth}
              height={Math.max(1, bottom - top)}
            />
          </g>
        );
      })}
    </svg>
  );
}

function FootprintView({ payload }: { payload: Extract<VizPayload, { kind: "footprint" }> }) {
  if (payload.rows.length === 0) return <Empty message="No sided trades." />;
  return (
    <div className="viz-footprint">
      <div className="viz-footprint-head">
        <span>Price</span>
        <span>Sell (red, left)</span>
        <span>Buy (green, right)</span>
        <span>Total</span>
      </div>
      {payload.rows.map((row, index) => {
        const total = row.buy + row.sell;
        return (
          <div className="viz-footprint-row" key={index}>
            <span>{formatNumber(row.price)}</span>
            <div className="viz-footprint-track is-sell">
              <i style={{ width: `${(row.sell / payload.maxTotal) * 100}%` }} />
            </div>
            <div className="viz-footprint-track is-buy">
              <i style={{ width: `${(row.buy / payload.maxTotal) * 100}%` }} />
            </div>
            <span>{formatNumber(total)}</span>
          </div>
        );
      })}
    </div>
  );
}

function HeatmapView({ payload }: { payload: Extract<VizPayload, { kind: "heatmap" }> }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const width = WIDTH;
    const height = HEIGHT;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const left = 62;
    const right = 12;
    const top = 8;
    const bottom = 24;
    const rows = payload.values.length;
    const columns = payload.values[0]?.length ?? 0;
    if (rows === 0 || columns === 0) return;
    const cellWidth = (width - left - right) / columns;
    const cellHeight = (height - top - bottom) / rows;
    const span = payload.max - payload.min || 1;

    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const value = payload.values[row][column];
        if (value == null) continue;
        const ratio = Math.max(0, Math.min(1, (value - payload.min) / span));
        ctx.fillStyle = `rgba(242, 242, 242, ${0.04 + ratio * 0.9})`;
        ctx.fillRect(
          left + column * cellWidth,
          top + row * cellHeight,
          Math.ceil(cellWidth),
          Math.ceil(cellHeight),
        );
      }
    }

    ctx.fillStyle = "#8a8a8a";
    ctx.font = "9px ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const fraction of [0, 0.5, 1]) {
      const index = Math.min(rows - 1, Math.round(fraction * (rows - 1)));
      ctx.fillText(payload.yLabels[index] ?? "", left - 5, top + index * cellHeight + cellHeight / 2);
    }

    ctx.textBaseline = "top";
    for (const fraction of [0, 0.5, 1]) {
      const index = Math.min(columns - 1, Math.round(fraction * (columns - 1)));
      ctx.textAlign = fraction === 0 ? "left" : fraction === 1 ? "right" : "center";
      ctx.fillText(
        payload.xLabels[index] ?? "",
        left + index * cellWidth + cellWidth / 2,
        height - bottom + 5,
      );
    }

    ctx.fillStyle = "#6a6a6a";
    ctx.textAlign = "right";
    ctx.fillText(payload.xLabel ?? "time", width - right, height - 10);
    ctx.save();
    ctx.translate(10, top + 46);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = "left";
    ctx.fillText(payload.yLabel ?? "price", 0, 0);
    ctx.restore();
  }, [payload]);

  return (
    <div className="viz-heatmap">
      <canvas
        ref={canvasRef}
        className="viz-heatmap-canvas"
        role="img"
        aria-label={`${payload.title}. ${payload.note ?? ""}`}
      />
      <div className="viz-heatmap-legend">
        <span>High price at top · low at bottom</span>
        <span className="viz-heatmap-scale" aria-hidden="true" />
        <span>
          {formatNumber(payload.min)} → {formatNumber(payload.max)} (
          {payload.format === "percent" ? "percent" : "observed"})
        </span>
      </div>
    </div>
  );
}

export default function VizRenderer({ payload }: { payload: VizPayload }) {
  return (
    <Frame title={payload.title} note={"note" in payload ? payload.note : undefined}>
      {payload.kind === "line" ? <LineView payload={payload} /> : null}
      {payload.kind === "histogram" ? <HistogramView payload={payload} /> : null}
      {payload.kind === "scatter" ? <ScatterView payload={payload} /> : null}
      {payload.kind === "matrix" ? <MatrixView payload={payload} /> : null}
      {payload.kind === "bars" ? <BarsView payload={payload} /> : null}
      {payload.kind === "depth" ? <DepthView payload={payload} /> : null}
      {payload.kind === "candles" ? <CandlesView payload={payload} /> : null}
      {payload.kind === "footprint" ? <FootprintView payload={payload} /> : null}
      {payload.kind === "heatmap" ? <HeatmapView payload={payload} /> : null}
      {payload.kind === "echarts" ? (
        <EChartView option={payload.option} title={payload.title} />
      ) : null}
      {payload.kind === "three" ? (
        <ThreeView scene={payload.scene} title={payload.title} />
      ) : null}
      {payload.kind === "bookmap" ? (
        <BookmapView
          key={`${payload.symbol}:${payload.depthPct}:${payload.windowMs}:${String(payload.bubblesEnabled)}:${String(payload.profileEnabled)}`}
          payload={payload}
        />
      ) : null}
    </Frame>
  );
}
