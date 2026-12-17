"use client";

import dynamic from "next/dynamic";
import { useMemo } from "react";

import {
  cacheLabel,
  delayLabel,
  formatCompact,
  formatDateOnly,
  formatPct,
  formatPrice,
  formatUtc,
  pricePrecision,
} from "@/lib/format";
import {
  barRefreshMs,
  useNow,
  type BarsState,
  type RealtimeStatus,
  type RealtimeTicker,
} from "@/lib/hooks";
import type { QuoteEnvelope } from "@/lib/types";

const ChartCanvas = dynamic(() => import("./ChartCanvas"), {
  ssr: false,
  loading: () => <div className="chart-loading">INITIALISING CHART ENGINE…</div>,
});

const DAILY_RANGES = [
  { id: "1mo", label: "1M" },
  { id: "3mo", label: "3M" },
  { id: "6mo", label: "6M" },
  { id: "ytd", label: "YTD" },
  { id: "1y", label: "1Y" },
  { id: "2y", label: "2Y" },
] as const;

const INTRADAY_RANGES = [
  { id: "1d", label: "1D" },
  { id: "5d", label: "5D" },
] as const;

const INTERVALS = [
  { id: "10s", label: "10s", title: "10 seconds (crypto: 1-second bars aggregated)", cryptoOnly: true },
  { id: "15s", label: "15s", title: "15 seconds (crypto: 1-second bars aggregated)", cryptoOnly: true },
  { id: "45s", label: "45s", title: "45 seconds (crypto: 1-second bars aggregated)", cryptoOnly: true },
  { id: "1m", label: "1m", title: "1 minute" },
  { id: "5m", label: "5m", title: "5 minutes" },
  { id: "15m", label: "15m", title: "15 minutes" },
  { id: "1h", label: "1H", title: "Hourly" },
  { id: "1d", label: "D", title: "Daily" },
  { id: "1wk", label: "W", title: "Weekly" },
  { id: "1mo", label: "M", title: "Monthly" },
] as const;

const SUB_MINUTE_INTERVALS = new Set(["10s", "15s", "45s"]);
const INTRADAY_INTERVALS = new Set(["10s", "15s", "45s", "1m", "5m", "15m", "1h"]);

interface ChartPanelProps {
  symbol: string;
  interval: string;
  range: string;
  bars: BarsState;
  onIntervalChange: (interval: string) => void;
  onRangeChange: (range: string) => void;
  onRefresh: () => void;
  live: boolean;
  onToggleLive: () => void;
  allowSubMinute: boolean;
  quote?: QuoteEnvelope | null;
  realtime?: RealtimeTicker | null;
  realtimeStatus?: RealtimeStatus;
  panelLabel?: string;
  focused?: boolean;
  onFocus?: () => void;
  onClose?: () => void;
}

interface BarStats {
  changePct: number | null;
  high: number | null;
  low: number | null;
  volume: number | null;
}

function computeStats(bars: BarsState["envelope"]): BarStats {
  const rows = bars?.data.bars ?? [];
  if (rows.length === 0) return { changePct: null, high: null, low: null, volume: null };
  const firstClose = rows[0].close;
  const lastClose = rows[rows.length - 1].close;
  let high = rows[0].high;
  let low = rows[0].low;
  let volume = 0;
  let hasVolume = false;
  for (const row of rows) {
    if (row.high > high) high = row.high;
    if (row.low < low) low = row.low;
    if (row.volume != null) {
      volume += row.volume;
      hasVolume = true;
    }
  }
  return {
    changePct: firstClose !== 0 ? ((lastClose - firstClose) / firstClose) * 100 : null,
    high,
    low,
    volume: hasVolume ? volume : null,
  };
}

export default function ChartPanel({
  symbol,
  interval,
  range,
  bars,
  onIntervalChange,
  onRangeChange,
  onRefresh,
  live,
  onToggleLive,
  allowSubMinute,
  quote = null,
  realtime = null,
  realtimeStatus = "idle",
  panelLabel,
  focused = false,
  onFocus,
  onClose,
}: ChartPanelProps) {
  const envelope = bars.envelope;
  const meta = envelope?.meta;
  const rows = envelope?.data.bars ?? [];
  const units = meta?.units ?? "price";
  const lastClose = rows[rows.length - 1]?.close ?? null;
  const precision = pricePrecision(units, lastClose);
  // Derive from the requested interval, not from a metadata field that only
  // arrives after the fetch: the range selector must be correct while loading.
  const isIntraday = INTRADAY_INTERVALS.has(interval);
  const isSubMinute = SUB_MINUTE_INTERVALS.has(interval);
  const stats = useMemo(() => computeStats(envelope), [envelope]);
  const ranges = isSubMinute
    ? INTRADAY_RANGES.filter((option) => option.id === "1d")
    : isIntraday
      ? INTRADAY_RANGES
      : DAILY_RANGES;
  const visibleIntervals = INTERVALS.filter(
    (option) => !("cryptoOnly" in option && option.cryptoOnly) || allowSubMinute,
  );
  const refreshSeconds = Math.round(barRefreshMs(interval) / 1000);
  const qualityStatus = meta?.quality?.status ?? "unknown";
  const changeTone = (stats.changePct ?? 0) >= 0 ? "value-up" : "value-down";
  const now = useNow(5_000);
  const realtimeIsCurrent =
    realtime !== null &&
    realtimeStatus === "connected" &&
    (now === 0 || now - realtime.at < 15_000);
  const lastPrice = realtimeIsCurrent ? realtime.price : (quote?.data.price ?? null);
  const lastPriceAt = realtimeIsCurrent
    ? new Date(realtime.at).toISOString()
    : (quote?.meta.retrieved_at ?? null);
  const lastPriceSource = realtimeIsCurrent
    ? "BINANCE WS"
    : quote
      ? quote.meta.provider.toUpperCase()
      : null;
  const lastPriceState = realtimeIsCurrent
    ? "REAL-TIME"
    : quote
      ? delayLabel(quote.meta.delay)
      : "NO QUOTE";
  const wsStatusLabel =
    realtimeStatus !== "idle" && !realtimeIsCurrent
      ? `WS ${realtimeStatus === "connected" ? "STALE" : realtimeStatus.toUpperCase()}`
      : null;

  return (
    <section
      className={`chart-panel panel ${focused ? "is-focused" : ""}`}
      aria-label={`${symbol} price chart`}
      onMouseDown={onFocus}
    >
      {panelLabel ? (
        <div className="chart-panel-strip">
          <span className={`panel-dot ${focused ? "is-focused" : ""}`} aria-hidden="true" />
          <span className="chart-panel-label">{panelLabel}</span>
          <span className="chart-panel-symbol">{symbol}</span>
          <span className="chart-panel-spacer" />
          {onClose ? (
            <button className="chart-panel-close" onClick={onClose} aria-label="Close panel">
              CLOSE ×
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="chart-toolbar">
        <div className="toolbar-group" role="group" aria-label="Bar interval">
          <span className="toolbar-label">TF</span>
          {visibleIntervals.map((option) => (
            <button
              key={option.id}
              className={`toolbar-button ${interval === option.id ? "is-active" : ""}`}
              onClick={() => onIntervalChange(option.id)}
              title={option.title}
              aria-pressed={interval === option.id}
            >
              {option.label}
            </button>
          ))}
        </div>

        <div className="toolbar-divider" aria-hidden="true" />

        <div className="toolbar-group" role="group" aria-label="Chart range">
          <span className="toolbar-label">RANGE</span>
          {ranges.map((option) => (
            <button
              key={option.id}
              className={`toolbar-button ${range === option.id ? "is-active" : ""}`}
              onClick={() => onRangeChange(option.id)}
              aria-pressed={range === option.id}
            >
              {option.label}
            </button>
          ))}
        </div>

        <div className="chart-toolbar-right">
          {meta ? (
            <>
              <span className="toolbar-badge" title={meta.provider_name}>
                {meta.provider.toUpperCase()}
              </span>
              <span className="toolbar-badge">{cacheLabel(meta.cache)}</span>
              <span className={`toolbar-badge quality-${qualityStatus}`}>
                {qualityStatus.toUpperCase()}
              </span>
            </>
          ) : null}
          <button
            className={`live-button ${live ? "is-live" : ""}`}
            onClick={onToggleLive}
            aria-pressed={live}
            title={
              live
                ? `Auto-refresh every ${refreshSeconds}s while this tab is visible. Public equity sources are delayed; crypto can use the Binance WebSocket when available.`
                : "Auto-refresh is paused; use refresh for a one-time update"
            }
          >
            <span className="live-dot" aria-hidden="true" />
            {live ? `AUTO ${refreshSeconds}s` : "PAUSED"}
          </button>
          <button
            className={`refresh-button ${bars.loading || bars.refreshing ? "is-loading" : ""}`}
            onClick={onRefresh}
            disabled={bars.loading || bars.refreshing}
            title="Refresh chart and quote snapshots"
          >
            ↻ REFRESH
          </button>
        </div>
      </div>

      <div className="chart-price-strip" aria-label="Latest available price">
        <span className="chart-price-caption">LAST</span>
        <span className={`chart-price-figure ${realtimeIsCurrent ? "is-realtime" : ""}`}>
          {lastPrice != null ? formatPrice(lastPrice, units) : "—"}
        </span>
        <span className={`chart-price-source ${realtimeIsCurrent ? "is-realtime" : "is-delayed"}`}>
          {lastPriceSource ?? "NO SOURCE"}
        </span>
        <span className="chart-price-state">{lastPriceState}</span>
        {lastPriceAt ? (
          <span className="chart-price-time">AT {formatUtc(lastPriceAt)}</span>
        ) : null}
        {wsStatusLabel ? (
          <span className={`chart-ws-status is-${realtimeStatus}`}>{wsStatusLabel}</span>
        ) : null}
        {!realtimeIsCurrent ? (
          <span className="chart-price-note" title="The free public equity endpoints are delayed; a licensed feed is required for true real-time equity prices.">
            NO FREE REAL-TIME EQUITY FEED
          </span>
        ) : null}
      </div>

      <div className="chart-stage">
        {bars.error && rows.length === 0 ? (
          <div className="chart-state chart-state-error" role="alert">
            <span className="state-kicker">PROVIDER / API FAILURE</span>
            <p className="state-title">No chart data loaded for {symbol}.</p>
            <p className="state-detail">{bars.error}</p>
            <p className="state-note">
              The terminal does not substitute synthetic prices. Try another range, retry, or inspect the
              provider status in the footer.
            </p>
            <button className="state-action" onClick={onRefresh}>
              RETRY FETCH
            </button>
          </div>
        ) : null}

        {bars.error && rows.length > 0 ? (
          <div className="chart-inline-error" role="status">
            REFRESH FAILED · {bars.error} · SHOWING LAST GOOD SERIES
          </div>
        ) : null}

        {!bars.error && bars.loading && rows.length === 0 ? (
          <div className="chart-state">
            <span className="state-kicker">FETCHING OHLCV</span>
            <p className="state-title">Requesting {symbol} · {interval} · {range}</p>
            <p className="state-note">Waiting for a provider response. No placeholder series is drawn.</p>
            <div className="loading-track" aria-hidden="true">
              <span />
            </div>
          </div>
        ) : null}

        {!bars.error && !bars.loading && rows.length === 0 ? (
          <div className="chart-state">
            <span className="state-kicker">EMPTY SERIES</span>
            <p className="state-title">The provider returned no usable bars.</p>
            <p className="state-note">
              This can happen outside market hours, for unsupported symbol/range pairs, or when upstream
              validation rejected every row. The response metadata below is authoritative.
            </p>
          </div>
        ) : null}

        {rows.length > 0 ? (
          <ChartCanvas
            bars={rows}
            symbol={envelope?.data.symbol ?? symbol}
            precision={precision}
            isIntraday={isIntraday}
            lastPrice={lastPrice}
            lastPriceIsRealtime={realtimeIsCurrent}
          />
        ) : null}
      </div>

      <div className="chart-stats" aria-label="Series statistics">
        <div className="stat-cell">
          <span className="stat-label">PERIOD CHANGE</span>
          <span className={`stat-value ${changeTone}`}>{formatPct(stats.changePct)}</span>
          <span className="stat-note">first → last close</span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">RANGE HIGH</span>
          <span className="stat-value">{formatPrice(stats.high, units)}</span>
          <span className="stat-note">visible series</span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">RANGE LOW</span>
          <span className="stat-value">{formatPrice(stats.low, units)}</span>
          <span className="stat-note">visible series</span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">BARS</span>
          <span className="stat-value">{rows.length > 0 ? rows.length : "—"}</span>
          <span className="stat-note">{meta?.frequency ?? interval}</span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">VOLUME</span>
          <span className="stat-value">{formatCompact(stats.volume)}</span>
          <span className="stat-note">sum, if reported</span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">OBSERVED</span>
          <span className="stat-value stat-value-small">
            {meta?.observation_start ? formatDateOnly(meta.observation_start) : "—"}
          </span>
          <span className="stat-note">
            {meta?.observation_end ? `to ${formatDateOnly(meta.observation_end)}` : "no observation end"}
          </span>
        </div>
      </div>

      <div className="chart-foot">
        <span>
          {meta ? `${delayLabel(meta.delay)} · ${meta.update_frequency}` : "No series metadata"}
        </span>
        <span>
          {meta?.observation_end
            ? `LAST BAR ${formatUtc(meta.observation_end, meta.bar_time_format === "epoch_seconds")}`
            : "LAST BAR —"}
        </span>
        <span className={bars.refreshing ? "is-refreshing" : undefined}>
          {bars.refreshing
            ? "UPDATING…"
            : `UPDATED ${formatUtc(meta?.served_at ?? meta?.retrieved_at)}`}
        </span>
      </div>
    </section>
  );
}
