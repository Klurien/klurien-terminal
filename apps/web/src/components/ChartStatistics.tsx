"use client";

import { useMemo } from "react";

import { buildChartTimeline } from "@/lib/chartTimeline";
import {
  delayLabel,
  formatCompact,
  formatDateOnly,
  formatPct,
  formatPrice,
  formatUtc,
} from "@/lib/format";
import {
  useNow,
  usePersistentState,
  type BarsState,
  type RealtimeStatus,
  type RealtimeTicker,
} from "@/lib/hooks";
import { DEFAULT_CHART_SETTINGS, type ChartSettings } from "@/lib/chartConfig";

interface ChartStatisticsProps {
  symbol: string;
  bars: BarsState;
  realtime?: RealtimeTicker | null;
  realtimeStatus?: RealtimeStatus;
  interval: string;
  range: string;
}

export default function ChartStatistics({
  symbol,
  bars,
  realtime = null,
  realtimeStatus = "idle",
  interval,
  range,
}: ChartStatisticsProps) {
  const meta = bars.envelope?.meta;
  const rows = useMemo(() => bars.envelope?.data.bars ?? [], [bars.envelope]);
  const units = meta?.units ?? "price";
  const now = useNow(5_000);
  const [settings] = usePersistentState<ChartSettings>(
    "klurien.chartSettings.v3",
    DEFAULT_CHART_SETTINGS,
  );
  const realtimeIsCurrent =
    realtime !== null &&
    realtimeStatus === "connected" &&
    (now === 0 || now - realtime.at < 30_000);

  const stats = useMemo(() => {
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
  }, [rows]);

  const timeline = useMemo(() => buildChartTimeline(rows, interval), [rows, interval]);
  const change = realtimeIsCurrent ? (realtime.changePct ?? stats.changePct) : stats.changePct;
  const high = realtimeIsCurrent ? (realtime.high ?? stats.high) : stats.high;
  const low = realtimeIsCurrent ? (realtime.low ?? stats.low) : stats.low;
  const volume = realtimeIsCurrent
    ? (realtime.quoteVolume ?? stats.volume)
    : stats.volume;
  const volumeIsQuote = realtimeIsCurrent && realtime.quoteVolume != null;
  const changeTone = (change ?? 0) >= 0 ? "value-up" : "value-down";
  const updatedAt = meta?.served_at ?? meta?.retrieved_at ?? null;

  return (
    <div className="series-stats" aria-label={`${symbol} series statistics`}>
      <div className="series-stats-head">
        <div>
          <span className="series-stats-kicker">Series statistics</span>
          <b>
            {symbol} <span>· {interval} · {range}</span>
          </b>
        </div>
        <span className="series-stats-provider">
          {meta ? `${meta.provider_name ?? meta.provider} · ${delayLabel(meta.delay)}` : "No series metadata"}
        </span>
      </div>

      <div className="series-stats-grid">
        <div className="stat-cell">
          <span className="stat-label">{realtimeIsCurrent ? "24h change" : "Period change"}</span>
          <span className={`stat-value ${changeTone}`}>{formatPct(change)}</span>
          <span className="stat-note">
            {realtimeIsCurrent ? "venue ticker" : "first → last close"}
          </span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">{realtimeIsCurrent ? "24h high" : "Range high"}</span>
          <span className="stat-value">{formatPrice(high, units)}</span>
          <span className="stat-note">
            {realtimeIsCurrent ? "rolling window" : "visible series"}
          </span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">{realtimeIsCurrent ? "24h low" : "Range low"}</span>
          <span className="stat-value">{formatPrice(low, units)}</span>
          <span className="stat-note">
            {realtimeIsCurrent ? "rolling window" : "visible series"}
          </span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">{realtimeIsCurrent ? "24h volume" : "Volume"}</span>
          <span className="stat-value">{formatCompact(volume)}</span>
          <span className="stat-note">
            {volumeIsQuote ? "quote, USD" : "base units, if reported"}
          </span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">Bars</span>
          <span className="stat-value">{rows.length > 0 ? rows.length : "—"}</span>
          <span className="stat-note">
            {meta?.frequency ?? interval} · offset {settings.rightOffsetPct}%
          </span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">Empty slots</span>
          <span className={`stat-value ${timeline.gapCount > 0 ? "value-warn" : ""}`}>
            {timeline.gapExpansionCapped ? "—" : timeline.gapCount}
          </span>
          <span className="stat-note">
            {timeline.gapExpansionCapped
              ? "gap expansion capped"
              : timeline.gapCount > 0
                ? "missing buckets drawn empty"
                : "every bucket has a candle"}
          </span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">Updated</span>
          <span
            className="stat-value stat-value-small"
            title={updatedAt ? formatUtc(updatedAt) : undefined}
          >
            {updatedAt ? formatUtc(updatedAt).slice(11, 19) : "—"}
          </span>
          <span className="stat-note">
            {updatedAt ? `${formatUtc(updatedAt, false)} UTC` : "no timestamp"}
          </span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">Last bar</span>
          <span className="stat-value stat-value-small">
            {meta?.observation_end
              ? formatUtc(meta.observation_end, meta.bar_time_format === "epoch_seconds").slice(11, 19)
              : "—"}
          </span>
          <span className="stat-note">
            {meta?.observation_start && meta?.observation_end
              ? `${formatDateOnly(meta.observation_start)} → ${formatDateOnly(meta.observation_end)}`
              : "no observation window"}
          </span>
        </div>
      </div>

      <p className="series-stats-note">
        {meta
          ? `${delayLabel(meta.delay)} · ${meta.update_frequency} · bars from ${meta.provider_name ?? meta.provider}. Missing provider intervals are kept as empty time slots; no synthetic fills are drawn.`
          : "Waiting for provider metadata."}
      </p>
    </div>
  );
}
