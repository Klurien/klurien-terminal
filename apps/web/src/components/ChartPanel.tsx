"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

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
  usePersistentState,
  type BarsState,
  type RealtimeStatus,
  type RealtimeTicker,
} from "@/lib/hooks";
import {
  barEpoch,
  CHART_MODES,
  CHART_TIMEZONES,
  DEFAULT_CHART_SETTINGS,
  EMA_WINDOWS,
  EMPTY_TRADE_PLAN,
  formatTradeTime,
  SMA_WINDOWS,
  timezoneLabel,
  tradePlanStats,
  type ChartDrawing,
  type ChartPositionLevel,
  type ChartSettings,
  type ChartTool,
  type TradePlan,
} from "@/lib/chartConfig";
import { intervalSeconds, mergeTradesIntoBars, type VenueTrade } from "@/lib/liveCandles";
import type { QuoteEnvelope, VenueFill } from "@/lib/types";

const ChartCanvas = dynamic(() => import("./ChartCanvas"), {
  ssr: false,
  loading: () => <div className="chart-loading">Preparing chart…</div>,
});

const INTERVALS = [
  { id: "15s", label: "15s", title: "15 seconds (1-second venue bars aggregated)", cryptoOnly: true },
  { id: "1m", label: "1m", title: "1 minute" },
  { id: "5m", label: "5m", title: "5 minutes" },
  { id: "15m", label: "15m", title: "15 minutes" },
  { id: "1h", label: "1H", title: "1 hour" },
  { id: "4h", label: "4H", title: "4 hours" },
  { id: "1d", label: "1D", title: "1 day" },
  { id: "1wk", label: "1W", title: "1 week" },
] as const;

const RANGES = [
  { id: "1h", label: "1H", title: "Visible history: 1 hour" },
  { id: "6h", label: "6H", title: "Visible history: 6 hours" },
  { id: "24h", label: "24H", title: "Visible history: 24 hours" },
  { id: "7d", label: "7D", title: "Visible history: 7 days" },
  { id: "30d", label: "30D", title: "Visible history: 30 days" },
  { id: "all", label: "ALL", title: "Visible history: full provider range" },
] as const;

const RIGHT_OFFSETS = [0, 5, 10, 15, 20] as const;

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
  trades?: VenueTrade[];
  tradesStatus?: RealtimeStatus;
  focusTrade?: VenueTrade | null;
  panelLabel?: string;
  focused?: boolean;
  onFocus?: () => void;
  onClose?: () => void;
  chartFocus?: boolean;
  onToggleFocus?: () => void;
  position?: ChartPositionLevel | null;
  executions?: VenueFill[];
}

const NO_EXECUTIONS: VenueFill[] = [];

const DRAWING_TOOLS: Array<{ id: ChartTool; glyph: string; label: string }> = [
  { id: "cursor", glyph: "✛", label: "Cursor" },
  { id: "hline", glyph: "―", label: "Horizontal line" },
  { id: "trend", glyph: "╱", label: "Trend line" },
  { id: "rect", glyph: "▭", label: "Rectangle" },
];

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
  trades = [],
  tradesStatus = "idle",
  focusTrade = null,
  panelLabel,
  focused = false,
  onFocus,
  onClose,
  chartFocus = false,
  onToggleFocus,
  position = null,
  executions = NO_EXECUTIONS,
}: ChartPanelProps) {
  const envelope = bars.envelope;
  const meta = envelope?.meta;
  const rows = useMemo(() => envelope?.data.bars ?? [], [envelope]);
  const units = meta?.units ?? "price";
  const lastClose = rows[rows.length - 1]?.close ?? null;
  const precision = pricePrecision(units, lastClose);
  const stats = useMemo(() => computeStats(envelope), [envelope]);
  const visibleIntervals = INTERVALS.filter(
    (option) => !("cryptoOnly" in option && option.cryptoOnly) || allowSubMinute,
  );
  const refreshSeconds = Math.round(barRefreshMs(interval) / 1000);
  const qualityStatus = meta?.quality?.status ?? "unknown";
  const now = useNow(5_000);
  const realtimeIsCurrent =
    realtime !== null &&
    realtimeStatus === "connected" &&
    (now === 0 || now - realtime.at < 30_000);
  const [settings, setSettings] = usePersistentState<ChartSettings>(
    "klurien.chartSettings.v3",
    DEFAULT_CHART_SETTINGS,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [follow, setFollow] = useState(true);
  const [tool, setTool] = useState<ChartTool>("cursor");
  const [drawingsBySymbol, setDrawingsBySymbol] = usePersistentState<
    Record<string, ChartDrawing[]>
  >("klurien.chartDrawings.v1", {});
  const symbolDrawings = Array.isArray(drawingsBySymbol?.[symbol])
    ? drawingsBySymbol[symbol]
    : [];
  const addDrawing = (drawing: ChartDrawing) => {
    setDrawingsBySymbol((previous) => ({
      ...(previous && typeof previous === "object" ? previous : {}),
      [symbol]: [...(previous?.[symbol] ?? []), drawing],
    }));
  };
  const clearDrawings = () => {
    setDrawingsBySymbol((previous) => ({
      ...(previous && typeof previous === "object" ? previous : {}),
      [symbol]: [],
    }));
    setTool("cursor");
  };

  const [plansBySymbol, setPlansBySymbol] = usePersistentState<Record<string, TradePlan>>(
    "klurien.tradePlans.v1",
    {},
  );
  const plan = plansBySymbol?.[symbol] ?? EMPTY_TRADE_PLAN;
  const planStats = useMemo(() => tradePlanStats(plan), [plan]);
  const planActive = [plan.entry, plan.stop, plan.target].some(
    (level) => level != null && Number.isFinite(level),
  );
  const [planOpen, setPlanOpen] = useState(false);
  const [planPos, setPlanPos] = useState<{
    left: number;
    top: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  const planWrapRef = useRef<HTMLDivElement | null>(null);
  const planPopRef = useRef<HTMLDivElement | null>(null);
  const positionPlan = useCallback(() => {
    const wrap = planWrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(318, vw - 16);
    const left = Math.round(Math.min(Math.max(8, rect.right - width), vw - width - 8));
    const top = Math.max(8, Math.min(Math.round(rect.bottom + 6), vh - 180));
    const maxHeight = Math.max(160, Math.min(560, vh - top - 12));
    setPlanPos({ left, top, width, maxHeight });
  }, []);
  const togglePlan = () => {
    if (planOpen) {
      setPlanOpen(false);
      return;
    }
    positionPlan();
    setPlanOpen(true);
  };
  useEffect(() => {
    if (!planOpen) return;
    positionPlan();
    window.addEventListener("resize", positionPlan);
    window.addEventListener("scroll", positionPlan, true);
    return () => {
      window.removeEventListener("resize", positionPlan);
      window.removeEventListener("scroll", positionPlan, true);
    };
  }, [planOpen, positionPlan]);
  useEffect(() => {
    if (!planOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPlanOpen(false);
    };
    const onPointer = (event: globalThis.PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (planWrapRef.current?.contains(target) || planPopRef.current?.contains(target)) return;
      setPlanOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [planOpen]);
  const patchPlan = (patch: Partial<TradePlan>) => {
    setPlansBySymbol((previous) => ({
      ...(previous && typeof previous === "object" ? previous : {}),
      [symbol]: { ...(previous?.[symbol] ?? EMPTY_TRADE_PLAN), ...patch },
    }));
  };
  const setPlanLevel = (key: "entry" | "stop" | "target", value: number | null) => {
    setPlansBySymbol((previous) => {
      const next = { ...(previous?.[symbol] ?? EMPTY_TRADE_PLAN) };
      next[key] = value;
      return { ...(previous && typeof previous === "object" ? previous : {}), [symbol]: next };
    });
  };
  const clearPlan = () => {
    setPlansBySymbol((previous) => {
      const next = { ...(previous && typeof previous === "object" ? previous : {}) };
      delete next[symbol];
      return next;
    });
    setPlanOpen(false);
  };

  const merged = useMemo(
    () => mergeTradesIntoBars(rows, trades, interval),
    [rows, trades, interval],
  );
  const lastTrade = trades.length > 0 ? trades[trades.length - 1] : null;
  const activeCandle = merged.bars[merged.bars.length - 1] ?? null;
  const previousCandle = merged.bars[merged.bars.length - 2] ?? null;
  const candleForming = (() => {
    if (!activeCandle) return false;
    const seconds = intervalSeconds(interval);
    const epoch = barEpoch(activeCandle.time);
    if (seconds == null || epoch == null || now === 0) return false;
    return epoch + seconds > now / 1000;
  })();
  const referencePrice = quote?.data.price ?? null;

  const lastPrice = lastTrade?.price ?? (realtimeIsCurrent ? realtime.price : null) ?? quote?.data.price ?? activeCandle?.close ?? null;
  const lastPriceSource = lastTrade
    ? `${lastTrade.venue} tape`
    : realtimeIsCurrent
      ? "Binance WS"
      : quote
        ? quote.meta.provider
        : activeCandle
          ? "Chart"
          : null;
  const lastPriceAt = lastTrade
    ? lastTrade.tradeAt
    : realtimeIsCurrent
      ? realtime.at
      : quote?.meta.retrieved_at
        ? Date.parse(quote.meta.retrieved_at)
        : null;
  const lastPriceState = lastTrade
    ? "Aggressor tape"
    : realtimeIsCurrent
      ? "Real-time"
      : quote
        ? delayLabel(quote.meta.delay)
        : activeCandle
          ? delayLabel(meta?.delay)
          : "No quote";
  const wsStatusLabel =
    realtimeStatus !== "idle" && !realtimeIsCurrent
      ? `WS ${realtimeStatus === "connected" ? "stale" : realtimeStatus}`
      : null;
  const changeTone = (stats.changePct ?? 0) >= 0 ? "value-up" : "value-down";
  const twentyFourChange = realtimeIsCurrent ? (realtime.changePct ?? stats.changePct) : stats.changePct;
  const twentyFourHigh = realtimeIsCurrent ? (realtime.high ?? stats.high) : stats.high;
  const twentyFourLow = realtimeIsCurrent ? (realtime.low ?? stats.low) : stats.low;
  const twentyFourVolume = realtimeIsCurrent
    ? (realtime.quoteVolume ?? stats.volume)
    : stats.volume;
  const twentyFourVolumeIsQuote = realtimeIsCurrent && realtime.quoteVolume != null;
  const seconds = intervalSeconds(interval);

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
              Close ×
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="chart-toolbar">
        <div className="toolbar-group" role="group" aria-label="Candle interval">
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

        <div className="toolbar-group" role="group" aria-label="Visible historical range">
          {RANGES.map((option) => (
            <button
              key={option.id}
              className={`toolbar-button ${range === option.id ? "is-active" : ""}`}
              onClick={() => onRangeChange(option.id)}
              title={option.title}
              aria-pressed={range === option.id}
            >
              {option.label}
            </button>
          ))}
        </div>

        <div className="toolbar-divider" aria-hidden="true" />

        <div className="toolbar-group chart-tool-group" role="group" aria-label="Chart drawing tools">
          {DRAWING_TOOLS.map((item) => (
            <button
              key={item.id}
              className={`toolbar-button ${tool === item.id ? "is-active" : ""}`}
              onClick={() => setTool(item.id)}
              aria-pressed={tool === item.id}
              aria-label={`${item.label} tool`}
              title={`${item.label} tool`}
            >
              {item.glyph}
            </button>
          ))}
          <button
            className="toolbar-button"
            onClick={clearDrawings}
            disabled={symbolDrawings.length === 0}
            aria-label="Clear drawings"
            title="Clear drawings for this symbol"
          >
            ⌫
          </button>
        </div>

        <div className="chart-toolbar-right">
          {meta ? (
            <span
              className={`toolbar-badge quality-${qualityStatus}`}
              title={`${meta.provider_name} · ${cacheLabel(meta.cache)}`}
            >
              {meta.provider} · {qualityStatus}
            </span>
          ) : null}
          <button
            className={`live-button chart-follow ${follow ? "is-live" : "is-paused"}`}
            onClick={() => setFollow(true)}
            aria-pressed={follow}
            title={
              follow
                ? "The chart follows the newest candle. Pan or zoom left to inspect history."
                : "Return the chart to the newest market activity"
            }
          >
            <span className="live-dot" aria-hidden="true" />
            {follow ? "Live" : "Go live"}
          </button>
          <button
            className={`live-button ${live ? "is-live" : ""}`}
            onClick={onToggleLive}
            aria-pressed={live}
            title={
              live
                ? `Auto-refresh every ${refreshSeconds}s while this tab is visible.`
                : "Auto-refresh is paused; use refresh for a one-time update"
            }
          >
            {live ? `Auto ${refreshSeconds}s` : "Paused"}
          </button>
          <button
            className={`refresh-button ${bars.loading || bars.refreshing ? "is-loading" : ""}`}
            onClick={onRefresh}
            disabled={bars.loading || bars.refreshing}
            title="Refresh chart and quote snapshots"
          >
            ↻
          </button>
          <div className="chart-settings-wrap" ref={planWrapRef}>
            <button
              className={`toolbar-button chart-plan-toggle ${planOpen ? "is-active" : ""} ${planActive ? "has-plan" : ""}`}
              onClick={togglePlan}
              aria-expanded={planOpen}
              aria-label="Trade plan"
              title="Trade plan · local sketch, not an order"
            >
              ⌖
            </button>
          </div>
          {planOpen && planPos && typeof document !== "undefined"
            ? createPortal(
                <div
                  ref={planPopRef}
                  className="chart-settings chart-plan"
                  role="dialog"
                  aria-label="Trade plan"
                  style={{
                    position: "fixed",
                    left: planPos.left,
                    top: planPos.top,
                    right: "auto",
                    width: planPos.width,
                    maxWidth: "calc(100vw - 16px)",
                    maxHeight: planPos.maxHeight,
                  }}
                >
                <div className="chart-settings-head">
                  <span>Trade plan</span>
                  <button
                    className="chart-settings-close"
                    onClick={() => setPlanOpen(false)}
                    aria-label="Close trade plan"
                  >
                    ×
                  </button>
                </div>
                <p className="chart-plan-note">
                  A local sketch drawn on the chart — drag the lines or enter prices. It is not an
                  order and never reaches the venue.
                </p>
                <div className="chart-plan-side" role="group" aria-label="Plan side">
                  <button
                    className={plan.side === "long" ? "is-active is-long" : ""}
                    onClick={() => patchPlan({ side: "long" })}
                    aria-pressed={plan.side === "long"}
                  >
                    Long
                  </button>
                  <button
                    className={plan.side === "short" ? "is-active is-short" : ""}
                    onClick={() => patchPlan({ side: "short" })}
                    aria-pressed={plan.side === "short"}
                  >
                    Short
                  </button>
                </div>
                {(
                  [
                    { key: "entry", label: "Entry" },
                    { key: "stop", label: "Stop loss" },
                    { key: "target", label: "Take profit" },
                  ] as const
                ).map((field) => (
                  <label className="chart-settings-field" key={field.key}>
                    <span>{field.label}</span>
                    <div className="chart-plan-input">
                      <input
                        type="number"
                        min="0"
                        step="any"
                        inputMode="decimal"
                        value={plan[field.key] ?? ""}
                        placeholder="price"
                        onChange={(event) =>
                          setPlanLevel(
                            field.key,
                            event.target.value === "" ? null : Number(event.target.value),
                          )
                        }
                      />
                      <button
                        type="button"
                        onClick={() => lastPrice != null && setPlanLevel(field.key, lastPrice)}
                        disabled={lastPrice == null}
                        title={`Use the last chart price${lastPrice != null ? ` (${formatPrice(lastPrice, units)})` : ""}`}
                      >
                        last
                      </button>
                    </div>
                  </label>
                ))}
                <label className="chart-settings-field">
                  <span>Size · USD notional</span>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    inputMode="decimal"
                    value={plan.notional ?? ""}
                    placeholder="e.g. 1000"
                    onChange={(event) =>
                      patchPlan({
                        notional: event.target.value === "" ? null : Number(event.target.value),
                      })
                    }
                  />
                </label>
                <div className="chart-plan-stats">
                  <div>
                    <span>Risk</span>
                    <b>{planStats.riskUsd != null ? `$${formatCompact(planStats.riskUsd)}` : "—"}</b>
                  </div>
                  <div>
                    <span>Reward</span>
                    <b>
                      {planStats.rewardUsd != null ? `$${formatCompact(planStats.rewardUsd)}` : "—"}
                    </b>
                  </div>
                  <div>
                    <span>R:R</span>
                    <b>{planStats.ratio != null ? `${planStats.ratio.toFixed(2)} : 1` : "—"}</b>
                  </div>
                  <div>
                    <span>Qty</span>
                    <b>
                      {planStats.quantity != null ? planStats.quantity.toPrecision(6) : "—"}
                    </b>
                  </div>
                </div>
                {plan.stop != null && !planStats.valid ? (
                  <p className="chart-plan-warn">
                    For a {plan.side}, the stop must be {plan.side === "long" ? "below" : "above"} the
                    entry, and the target on the other side.
                  </p>
                ) : null}
                <div className="chart-plan-foot">
                  <span>
                    {plan.side === "long" ? "LONG" : "SHORT"} · plan only · no order created
                  </span>
                  <button
                    className="chart-settings-close"
                    onClick={clearPlan}
                    disabled={!planActive}
                  >
                    Clear
                  </button>
                </div>
                </div>,
                document.body,
              )
            : null}
          <div className="chart-settings-wrap">
            <button
              className={`toolbar-button chart-settings-toggle ${settingsOpen ? "is-active" : ""}`}
              onClick={() => setSettingsOpen((value) => !value)}
              aria-expanded={settingsOpen}
              aria-label="Chart settings"
              title="Chart settings"
            >
              ⚙
            </button>
            {settingsOpen ? (
              <div className="chart-settings" role="dialog" aria-label="Chart settings">
                <div className="chart-settings-head">
                  <span>Chart settings</span>
                  <button
                    className="chart-settings-close"
                    onClick={() => setSettingsOpen(false)}
                    aria-label="Close chart settings"
                  >
                    ×
                  </button>
                </div>
                <label className="chart-settings-field">
                  <span>Display</span>
                  <select
                    value={settings.mode}
                    onChange={(event) =>
                      setSettings((previous) => ({
                        ...previous,
                        mode: event.target.value as ChartSettings["mode"],
                      }))
                    }
                  >
                    {CHART_MODES.map((option) => (
                      <option key={option.id} value={option.id} title={option.hint}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="chart-settings-field">
                  <span>Right offset</span>
                  <select
                    value={settings.rightOffsetPct}
                    onChange={(event) =>
                      setSettings((previous) => ({
                        ...previous,
                        rightOffsetPct: Number(event.target.value),
                      }))
                    }
                  >
                    {RIGHT_OFFSETS.map((value) => (
                      <option key={value} value={value}>
                        {value}% future space
                      </option>
                    ))}
                  </select>
                </label>
                <label className="chart-settings-field">
                  <span>Timezone</span>
                  <select
                    value={settings.timezone}
                    onChange={(event) =>
                      setSettings((previous) => ({
                        ...previous,
                        timezone: event.target.value as ChartSettings["timezone"],
                      }))
                    }
                  >
                    {CHART_TIMEZONES.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="chart-settings-check">
                  <input
                    type="checkbox"
                    checked={settings.showMarkers}
                    onChange={(event) =>
                      setSettings((previous) => ({
                        ...previous,
                        showMarkers: event.target.checked,
                      }))
                    }
                  />
                  <span>Trade markers from the tape</span>
                </label>
                {executions.length > 0 ? (
                  <label className="chart-settings-check">
                    <input
                      type="checkbox"
                      checked={settings.showExecutions !== false}
                      onChange={(event) =>
                        setSettings((previous) => ({
                          ...previous,
                          showExecutions: event.target.checked,
                        }))
                      }
                    />
                    <span>Venue fills on chart</span>
                  </label>
                ) : null}
                <label className="chart-settings-check">
                  <input
                    type="checkbox"
                    checked={settings.showVolume}
                    onChange={(event) =>
                      setSettings((previous) => ({
                        ...previous,
                        showVolume: event.target.checked,
                      }))
                    }
                  />
                  <span>Volume subchart</span>
                </label>
                <div className="chart-settings-row">
                  <label className="chart-settings-field">
                    <span>SMA</span>
                    <select
                      value={settings.sma}
                      onChange={(event) =>
                        setSettings((previous) => ({ ...previous, sma: Number(event.target.value) }))
                      }
                    >
                      {SMA_WINDOWS.map((value) => (
                        <option key={value} value={value}>
                          {value === 0 ? "Off" : value}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="chart-settings-field">
                    <span>EMA</span>
                    <select
                      value={settings.ema}
                      onChange={(event) =>
                        setSettings((previous) => ({ ...previous, ema: Number(event.target.value) }))
                      }
                    >
                      {EMA_WINDOWS.map((value) => (
                        <option key={value} value={value}>
                          {value === 0 ? "Off" : value}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="chart-settings-check">
                  <input
                    type="checkbox"
                    checked={settings.bollinger}
                    onChange={(event) =>
                      setSettings((previous) => ({
                        ...previous,
                        bollinger: event.target.checked,
                      }))
                    }
                  />
                  <span>Bollinger bands (20, 2σ)</span>
                </label>
                <label className="chart-settings-check">
                  <input
                    type="checkbox"
                    checked={settings.vwap}
                    onChange={(event) =>
                      setSettings((previous) => ({
                        ...previous,
                        vwap: event.target.checked,
                      }))
                    }
                  />
                  <span>VWAP (session, UTC day)</span>
                </label>
                <label className="chart-settings-check">
                  <input
                    type="checkbox"
                    checked={settings.logScale}
                    onChange={(event) =>
                      setSettings((previous) => ({
                        ...previous,
                        logScale: event.target.checked,
                      }))
                    }
                  />
                  <span>Logarithmic price scale</span>
                </label>
                <p className="chart-settings-note">
                  The last price, the active candle and the previous close are separate
                  concepts and are labelled separately.
                </p>
              </div>
            ) : null}
          </div>
          {onToggleFocus ? (
            <button
              className={`toolbar-button chart-focus-toggle ${chartFocus ? "is-active" : ""}`}
              onClick={onToggleFocus}
              aria-pressed={chartFocus}
              title={chartFocus ? "Leave chart focus (Esc)" : "Expand the chart workspace"}
            >
              {chartFocus ? "Exit focus" : "Focus"}
            </button>
          ) : null}
        </div>
      </div>

      <div className="chart-price-strip" aria-label="Price concepts">
        <span className="price-concept is-primary">
          <span className="price-concept-label">{lastTrade ? "Last trade" : "Last price"}</span>
          <b className={`price-concept-value ${realtimeIsCurrent || lastTrade ? "is-realtime" : ""}`}>
            {lastPrice != null ? formatPrice(lastPrice, units) : "—"}
          </b>
          <span className="price-concept-meta">
            {lastPriceSource ?? "No source"}
            {lastPriceAt
              ? ` · ${formatTradeTime(lastPriceAt, settings.timezone)} ${timezoneLabel(settings.timezone)}`
              : ""}
          </span>
        </span>
        <span className="price-concept">
          <span className="price-concept-label">Candle</span>
          <b className="price-concept-value">
            {activeCandle ? formatPrice(activeCandle.close, units) : "—"}
          </b>
          <span className="price-concept-meta">
            {interval}
            {candleForming ? " · forming" : " · closed"}
          </span>
        </span>
        <span className="price-concept">
          <span className="price-concept-label">Prev close</span>
          <b className="price-concept-value">
            {previousCandle ? formatPrice(previousCandle.close, units) : "—"}
          </b>
          <span className="price-concept-meta">last completed</span>
        </span>
        {referencePrice != null ? (
          <span className="price-concept">
            <span className="price-concept-label">Reference</span>
            <b className="price-concept-value">{formatPrice(referencePrice, units)}</b>
            <span className="price-concept-meta">{quote?.meta.provider ?? "provider"}</span>
          </span>
        ) : null}
        <span className="price-concept-meta price-concept-summary">
          {lastPriceState}
          {wsStatusLabel ? ` · ${wsStatusLabel}` : ""}
          {tradesStatus === "connected"
            ? ` · tape ${merged.applied > 0 ? `${merged.applied} trades folded` : "live"}`
            : tradesStatus !== "idle"
              ? ` · tape ${tradesStatus}`
              : ""}
        </span>
      </div>

      <div className="chart-stage">
        {bars.error && rows.length === 0 ? (
          <div className="chart-state chart-state-error" role="alert">
            <span className="state-kicker">Data source unavailable</span>
            <p className="state-title">No chart data loaded for {symbol}.</p>
            <p className="state-detail">{bars.error}</p>
            <p className="state-note">
              The terminal does not substitute synthetic prices. Try another range, retry, or inspect
              the provider status in the footer.
            </p>
            <button className="state-action" onClick={onRefresh}>
              Retry fetch
            </button>
          </div>
        ) : null}

        {bars.error && rows.length > 0 ? (
          <div className="chart-inline-error" role="status">
            Refresh failed · {bars.error} · showing last good series
          </div>
        ) : null}

        {!bars.error && bars.loading && rows.length === 0 ? (
          <div className="chart-state">
            <span className="state-kicker">Loading chart</span>
            <p className="state-title">
              Requesting {symbol} · {interval} · {range}
            </p>
            <p className="state-note">Waiting for a provider response. No placeholder series is drawn.</p>
            <div className="loading-track" aria-hidden="true">
              <span />
            </div>
          </div>
        ) : null}

        {!bars.error && !bars.loading && rows.length === 0 ? (
          <div className="chart-state">
            <span className="state-kicker">No series returned</span>
            <p className="state-title">The provider returned no usable bars.</p>
            <p className="state-note">
              This can happen outside market hours, for unsupported symbol/range pairs, or when
              upstream validation rejected every row. The response metadata below is authoritative.
            </p>
          </div>
        ) : null}

        {merged.bars.length > 0 ? (
          <ChartCanvas
            bars={merged.bars}
            symbol={envelope?.data.symbol ?? symbol}
            pairLabel={`${symbol}${meta?.instrument?.exchange ? ` · ${meta.instrument.exchange}` : ""}`}
            precision={precision}
            isIntraday={seconds != null && seconds < 86_400}
            interval={interval}
            lastPrice={lastPrice}
            lastPriceIsRealtime={Boolean(lastTrade) || realtimeIsCurrent}
            prevClose={previousCandle?.close ?? null}
            referencePrice={referencePrice}
            trades={trades}
            mode={settings.mode}
            rightOffsetPct={settings.rightOffsetPct}
            timezone={settings.timezone}
            showMarkers={settings.showMarkers}
            showVolume={settings.showVolume}
            follow={follow}
            onFollowChange={setFollow}
            focusTrade={focusTrade}
            sma={settings.sma}
            ema={settings.ema}
            bollinger={settings.bollinger}
            vwap={settings.vwap}
            logScale={settings.logScale}
            tool={tool}
            drawings={symbolDrawings}
            onAddDrawing={addDrawing}
            plan={planActive ? plan : null}
            onMovePlanLevel={setPlanLevel}
            position={position}
            executions={executions}
            showExecutions={settings.showExecutions !== false}
          />
        ) : null}
      </div>

      <div className="chart-stats" aria-label="Series statistics">
        <div className="stat-cell">
          <span className="stat-label">{realtimeIsCurrent ? "24h change" : "Period change"}</span>
          <span className={`stat-value ${changeTone}`}>{formatPct(twentyFourChange)}</span>
          <span className="stat-note">{realtimeIsCurrent ? "venue ticker" : "first → last close"}</span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">{realtimeIsCurrent ? "24h high" : "Range high"}</span>
          <span className="stat-value">{formatPrice(twentyFourHigh, units)}</span>
          <span className="stat-note">{realtimeIsCurrent ? "rolling window" : "visible series"}</span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">{realtimeIsCurrent ? "24h low" : "Range low"}</span>
          <span className="stat-value">{formatPrice(twentyFourLow, units)}</span>
          <span className="stat-note">{realtimeIsCurrent ? "rolling window" : "visible series"}</span>
        </div>
        <div className="stat-cell">
          <span className="stat-label">{realtimeIsCurrent ? "24h volume" : "Volume"}</span>
          <span className="stat-value">{formatCompact(twentyFourVolume)}</span>
          <span className="stat-note">
            {twentyFourVolumeIsQuote ? "quote, USD" : "base units, if reported"}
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
          <span className="stat-label">Updated</span>
          <span
            className="stat-value stat-value-small"
            title={
              meta?.served_at || meta?.retrieved_at
                ? formatUtc(meta.served_at ?? meta.retrieved_at)
                : undefined
            }
          >
            {meta?.served_at || meta?.retrieved_at
              ? formatUtc(meta.served_at ?? meta.retrieved_at)
              : "—"}
          </span>
          <span
            className="stat-note"
            title={
              meta?.observation_start
                ? `${formatDateOnly(meta.observation_start)} → ${formatDateOnly(meta.observation_end)}`
                : undefined
            }
          >
            {meta?.observation_start
              ? `${formatDateOnly(meta.observation_start)} → ${formatDateOnly(meta.observation_end)}`
              : "no observation range"}
          </span>
        </div>
      </div>

      <div className="chart-foot">
        <span>{meta ? `${delayLabel(meta.delay)} · ${meta.update_frequency}` : "No series metadata"}</span>
        <span>
          {meta?.observation_end
            ? `Last bar ${formatUtc(meta.observation_end, meta.bar_time_format === "epoch_seconds")}`
            : "Last bar —"}
        </span>
        <span className={bars.refreshing ? "is-refreshing" : undefined}>
          {bars.refreshing ? "Updating…" : `Updated ${formatUtc(meta?.served_at ?? meta?.retrieved_at)}`}
        </span>
      </div>
    </section>
  );
}
