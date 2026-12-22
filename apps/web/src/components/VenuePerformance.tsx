"use client";

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import { formatCompact, formatPct, formatPrice, formatUtc } from "@/lib/format";
import { usePersistentState } from "@/lib/hooks";
import type { VenueAccountEnvelope } from "@/lib/types";

type PerformanceData = NonNullable<VenueAccountEnvelope["data"]["performance"]>;
type PeriodId = "day" | "week" | "month" | "allTime";

const PERIODS: Array<{ id: PeriodId; label: string }> = [
  { id: "day", label: "1D" },
  { id: "week", label: "1W" },
  { id: "month", label: "1M" },
  { id: "allTime", label: "ALL" },
];

const UP_COLOR = "#3fb968";
const DOWN_COLOR = "#f0616d";
const FLAT_COLOR = "#778290";
const TIP_WIDTH = 154;
const TIP_HEIGHT = 56;

interface SeriesPoint {
  t: number;
  v: number;
}

interface VenuePerformanceProps {
  performance?: PerformanceData | null;
  signedIn: boolean;
  network: "testnet" | "mainnet";
  onRequestSignIn?: () => void;
}

const TIME_HM = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});
const TIME_MD = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const TIME_MD_HM = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

function parseSeries(raw: Array<[number, string]> | undefined): SeriesPoint[] {
  if (!Array.isArray(raw)) return [];
  const points: SeriesPoint[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const t = Number(row[0]);
    const v = Number(row[1]);
    if (Number.isFinite(t) && Number.isFinite(v)) points.push({ t, v });
  }
  points.sort((a, b) => a.t - b.t);
  return points;
}

function maxDrawdownPct(points: SeriesPoint[]): number | null {
  if (points.length < 2) return null;
  let peak = -Infinity;
  let worst = 0;
  let hasPositivePeak = false;
  for (const point of points) {
    if (point.v > peak) peak = point.v;
    if (peak > 0) {
      hasPositivePeak = true;
      const drawdown = (point.v - peak) / peak;
      if (drawdown < worst) worst = drawdown;
    }
  }
  // A series that never rises above zero has no meaningful drawdown.
  return hasPositivePeak ? worst : null;
}

function usdMagnitude(value: number): string {
  return Math.abs(value) >= 1_000_000
    ? formatCompact(Math.abs(value))
    : formatPrice(Math.abs(value));
}

function usdCompact(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value < 0 ? "−" : ""}$${usdMagnitude(value)}`;
}

function signedUsd(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}$${usdMagnitude(value)}`;
}

function axisUsd(value: number, span: number): string {
  const magnitude = Math.abs(value);
  const sign = value < 0 ? "−" : "";
  if (magnitude >= 1_000_000) return `${sign}$${formatCompact(magnitude)}`;
  const digits = span < 1 ? 4 : span < 10 ? 2 : span < 1000 ? 1 : 0;
  return `${sign}$${magnitude.toLocaleString("en-US", {
    minimumFractionDigits: Math.min(2, digits),
    maximumFractionDigits: digits,
  })}`;
}

function signedPct(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return formatPct(value).replace(/^-/, "−");
}

function valueTone(value: number | null): "" | "value-up" | "value-down" {
  if (value == null || !Number.isFinite(value) || value === 0) return "";
  return value > 0 ? "value-up" : "value-down";
}

function axisTime(ts: number, spanMs: number): string {
  return spanMs <= 2 * 86_400_000 ? TIME_HM.format(new Date(ts)) : TIME_MD.format(new Date(ts));
}

function rangeLabel(start: number, end: number): string {
  const span = end - start;
  if (span <= 2 * 86_400_000) {
    return `${TIME_MD.format(new Date(start))} ${TIME_HM.format(new Date(start))} → ${
      span > 86_400_000 ? `${TIME_MD.format(new Date(end))} ` : ""
    }${TIME_HM.format(new Date(end))} UTC`;
  }
  return `${TIME_MD.format(new Date(start))} → ${TIME_MD.format(new Date(end))} UTC`;
}

function tooltipTime(ts: number): string {
  return `${TIME_MD_HM.format(new Date(ts))} UTC`;
}

function nearestPnl(pnl: SeriesPoint[], t: number): number | null {
  if (pnl.length === 0) return null;
  let best = pnl[0];
  let bestDistance = Math.abs(best.t - t);
  for (const point of pnl) {
    const distance = Math.abs(point.t - t);
    if (distance < bestDistance) {
      best = point;
      bestDistance = distance;
    }
  }
  return best.v;
}

function EquityChart({
  points,
  pnlPoints,
  positive,
}: {
  points: SeriesPoint[];
  pnlPoints: SeriesPoint[];
  positive: boolean | null;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const gradientId = `perf-fill-${useId().replace(/:/g, "")}`;

  useEffect(() => {
    const element = wrapRef.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const next = Math.round(entries[0]?.contentRect.width ?? 0);
      setWidth((previous) => (previous === next ? previous : next));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const height = 168;
  const pad = { top: 12, right: 10, bottom: 22, left: 58 };
  const innerW = Math.max(10, width - pad.left - pad.right);
  const innerH = height - pad.top - pad.bottom;
  const first = points[0];
  const last = points[points.length - 1];
  const spanT = Math.max(1, last.t - first.t);
  const values = points.map((point) => point.v);
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (high - low < 1e-9) {
    const padding = Math.max(Math.abs(low) * 0.01, 0.01);
    low -= padding;
    high += padding;
  } else {
    const padding = (high - low) * 0.08;
    low -= padding;
    high += padding;
  }
  const spanV = high - low || 1;
  const x = (t: number) => pad.left + ((t - first.t) / spanT) * innerW;
  const y = (v: number) => pad.top + innerH - ((v - low) / spanV) * innerH;
  const linePath = points
    .map((point, index) => `${index === 0 ? "M" : "L"}${x(point.t).toFixed(2)},${y(point.v).toFixed(2)}`)
    .join(" ");
  const areaPath = `${linePath} L ${x(last.t).toFixed(2)},${(pad.top + innerH).toFixed(2)} L ${x(first.t).toFixed(2)},${(pad.top + innerH).toFixed(2)} Z`;
  const color = positive == null ? FLAT_COLOR : positive ? UP_COLOR : DOWN_COLOR;
  const ticks = [0, 0.5, 1].map((fraction) => {
    const value = low + (high - low) * fraction;
    return { value, y: y(value) };
  });
  const xTicks = [first.t, first.t + spanT / 2, last.t];
  const activeIndex = hover != null && hover >= 0 && hover < points.length ? hover : null;
  const activePoint = activeIndex != null ? points[activeIndex] : null;
  const activeX = activePoint ? x(activePoint.t) : 0;
  const activeY = activePoint ? y(activePoint.v) : 0;
  const activePnl = activePoint
    ? (nearestPnl(pnlPoints, activePoint.t) ?? activePoint.v - first.v)
    : null;
  const placeTipLeft = activePoint != null && activeX + 12 + TIP_WIDTH > width - 4;
  const tipLeft = activePoint
    ? placeTipLeft
      ? Math.max(activeX - 12, TIP_WIDTH + 4)
      : Math.max(activeX + 12, 4)
    : 0;
  const tipTop = activePoint
    ? Math.min(Math.max(activeY - TIP_HEIGHT / 2, 4), Math.max(4, height - TIP_HEIGHT - 4))
    : 0;

  const handleMove = (event: PointerEvent<HTMLDivElement>) => {
    if (width <= 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const px = event.clientX - rect.left;
    let best = 0;
    let bestDistance = Infinity;
    for (let index = 0; index < points.length; index += 1) {
      const distance = Math.abs(x(points[index].t) - px);
      if (distance < bestDistance) {
        best = index;
        bestDistance = distance;
      }
    }
    if (best !== hover) setHover(best);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      setHover(null);
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    setHover((previous) => {
      const current = previous ?? points.length - 1;
      const delta = event.key === "ArrowRight" ? 1 : -1;
      return Math.min(points.length - 1, Math.max(0, current + delta));
    });
  };

  return (
    <div
      ref={wrapRef}
      className="perf-chart-wrap"
      style={{ height }}
      onPointerMove={handleMove}
      onPointerLeave={(event) => {
        if (document.activeElement !== event.currentTarget) setHover(null);
      }}
      onFocus={() => setHover((previous) => previous ?? points.length - 1)}
      onBlur={() => setHover(null)}
      onKeyDown={handleKeyDown}
      tabIndex={0}
      role="img"
      aria-label="Venue-reported equity curve. Use the left and right arrow keys to inspect points."
    >
      {width > 0 ? (
        <>
          <svg
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            className="perf-chart"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity={0.24} />
                <stop offset="100%" stopColor={color} stopOpacity={0} />
              </linearGradient>
            </defs>
            {ticks.map((tick) => (
              <g key={tick.value}>
                <line
                  x1={pad.left}
                  x2={width - pad.right}
                  y1={tick.y}
                  y2={tick.y}
                  stroke="var(--border)"
                  strokeDasharray="2 4"
                />
                <text
                  x={pad.left - 8}
                  y={tick.y + 3}
                  textAnchor="end"
                  className="perf-axis-label"
                >
                  {axisUsd(tick.value, spanV)}
                </text>
              </g>
            ))}
            {xTicks.map((tick, index) => (
              <text
                key={`${tick}-${index}`}
                x={index === 0 ? pad.left : index === 2 ? width - pad.right : x(tick)}
                y={height - 5}
                textAnchor={index === 0 ? "start" : index === 2 ? "end" : "middle"}
                className="perf-axis-label"
              >
                {axisTime(tick, spanT)}
              </text>
            ))}
            <path d={areaPath} fill={`url(#${gradientId})`} />
            <path
              d={linePath}
              fill="none"
              stroke={color}
              strokeWidth={1.6}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
            {activePoint ? (
              <>
                <line
                  x1={activeX}
                  x2={activeX}
                  y1={pad.top}
                  y2={pad.top + innerH}
                  stroke="var(--border-bright)"
                  strokeDasharray="3 3"
                />
                <circle cx={activeX} cy={activeY} r={3.5} fill={color} stroke="var(--bg)" strokeWidth={2} />
              </>
            ) : null}
          </svg>
          {activePoint ? (
            <div
              className="perf-tip"
              style={{
                left: tipLeft,
                top: tipTop,
                transform: placeTipLeft ? "translateX(-100%)" : "none",
              }}
            >
              <span>{tooltipTime(activePoint.t)}</span>
              <b>Equity {usdCompact(activePoint.v)}</b>
              <small>Period PnL {signedUsd(activePnl)}</small>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export default function VenuePerformance({
  performance,
  signedIn,
  network,
  onRequestSignIn,
}: VenuePerformanceProps) {
  const [storedPeriod, setStoredPeriod] = usePersistentState<PeriodId>(
    "klurien.perfPeriod.v1",
    "week",
  );
  const period: PeriodId = PERIODS.some((item) => item.id === storedPeriod) ? storedPeriod : "week";

  const series = useMemo(() => {
    const entries = performance?.portfolio ?? [];
    const found = entries.find(([id]) => id === period);
    const payload = found?.[1];
    return {
      equity: parseSeries(payload?.accountValueHistory),
      pnl: parseSeries(payload?.pnlHistory),
    };
  }, [performance, period]);

  if (!signedIn) {
    return (
      <div className="perf perf-empty">
        <p>
          Sign in and link a wallet to load venue-reported equity and PnL history. Klurien reads
          this from the venue and never places an order from this panel.
        </p>
        {onRequestSignIn ? (
          <button className="workspace-action" onClick={onRequestSignIn}>
            Sign in
          </button>
        ) : null}
      </div>
    );
  }
  if (!performance) {
    return (
      <div className="perf perf-empty">
        <p>
          Venue performance loads with your linked wallet in the Trade ticket. Add a wallet there
          to see the account&apos;s equity curve.
        </p>
      </div>
    );
  }
  if (performance.unavailable) {
    return (
      <div className="perf perf-empty">
        <p>
          The venue did not return portfolio history for this account right now. Account value,
          positions and fills are still shown in the ticket.
        </p>
      </div>
    );
  }

  const equity = series.equity;
  const pnl = series.pnl;
  const lastEquity = equity.length ? equity[equity.length - 1].v : null;
  const firstEquity = equity.length ? equity[0].v : null;
  const lastPnl = pnl.length
    ? pnl[pnl.length - 1].v
    : equity.length >= 2
      ? equity[equity.length - 1].v - equity[0].v
      : null;
  const returnPct =
    lastPnl != null && firstEquity != null && firstEquity > 0
      ? (lastPnl / firstEquity) * 100
      : null;
  const usingPnlFallback = equity.length < 2 && pnl.length >= 2;
  const chartPoints = equity.length >= 2 ? equity : pnl;
  // A brand-new account returns a flat zero series from the venue. Showing
  // that as an equity curve would imply performance that never happened.
  const allZero =
    chartPoints.length > 0 &&
    [...equity, ...pnl].every((point) => Math.abs(point.v) < 1e-9);
  const hasChart = chartPoints.length >= 2 && !allZero;
  const drawdown = allZero ? null : maxDrawdownPct(equity.length >= 2 ? equity : pnl);
  const positive = lastPnl == null || lastPnl === 0 ? null : lastPnl > 0;
  const showStats = allZero || hasChart;

  return (
    <div className="perf">
      <div className="perf-bar">
        <div className="perf-periods" role="tablist" aria-label="Performance period">
          {PERIODS.map((item) => (
            <button
              key={item.id}
              role="tab"
              aria-selected={period === item.id}
              className={`perf-period ${period === item.id ? "is-active" : ""}`}
              onClick={() => setStoredPeriod(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        {hasChart ? (
          <span className="perf-range">
            {rangeLabel(chartPoints[0].t, chartPoints[chartPoints.length - 1].t)}
          </span>
        ) : null}
      </div>
      {showStats ? (
        <>
          <div className="perf-stats">
            <div>
              <span>Equity</span>
              <b>{usdCompact(lastEquity)}</b>
            </div>
            <div>
              <span>Period PnL</span>
              <b className={valueTone(lastPnl)}>{signedUsd(lastPnl)}</b>
            </div>
            <div>
              <span>Return</span>
              <b className={valueTone(returnPct)}>{signedPct(returnPct)}</b>
            </div>
            <div>
              <span>Max drawdown</span>
              <b className={drawdown != null && drawdown < 0 ? "value-down" : ""}>
                {drawdown != null ? signedPct(drawdown * 100) : "—"}
              </b>
            </div>
          </div>
          {hasChart ? (
            <EquityChart points={chartPoints} pnlPoints={pnl} positive={positive} />
          ) : (
            <p className="perf-note">
              {allZero
                ? "The venue reports no account value or PnL history for this period yet."
                : "Only one venue report in this period. A curve appears once a second point arrives."}
            </p>
          )}
          <p className="perf-foot">
            Venue-reported portfolio history · Hyperliquid {network} · read-only
            {usingPnlFallback ? " · PnL series shown (no account-value curve)" : ""}
            {lastEquity != null && equity.length
              ? ` · updated ${formatUtc(new Date(equity[equity.length - 1].t).toISOString())}`
              : ""}
          </p>
        </>
      ) : (
        <p className="activity-empty">No venue performance history for this period yet.</p>
      )}
    </div>
  );
}
