"use client";

import { useMemo, useState } from "react";

import type { BookRecordingState } from "@/lib/bookmapRecorder";
import { barEpoch } from "@/lib/chartConfig";
import { usePersistentState, type OrderBookLevel } from "@/lib/hooks";
import type { VenueTrade } from "@/lib/liveCandles";
import type { Bar, QuantLabResult, QuantLabTable, ResearchRun } from "@/lib/types";
import { datasetsFromChartBars, datasetsFromQuantRun } from "@/lib/viz/datasets";
import { supportedDefinitions, VIZ_DEFINITIONS } from "@/lib/viz/registry";
import {
  defaultParams,
  VIZ_FAMILIES,
  type BookSnapshot,
  type SeriesGroup,
  type VizDataset,
  type VizDefinition,
  type VizFamily,
  type VizParam,
} from "@/lib/viz/types";

import VizRenderer from "./VizRenderer";

type VizParams = Record<string, string | number | boolean>;

interface SavedConfig {
  id: string;
  name: string;
  savedAt: string;
  datasetId: string;
  definitionId: string;
  family: VizFamily;
  params: VizParams;
  runId?: string;
  resultHash?: string;
}

interface MarketBarsInput {
  bars: Bar[];
  symbol: string;
  interval: string;
  range: string;
  at: string | null;
}

interface VisualizationStudioProps {
  run: ResearchRun | null;
  result: QuantLabResult | null;
  marketBars?: MarketBarsInput;
  /** A longer daily series so month-scale visuals do not depend on the chart window. */
  historyBars?: MarketBarsInput;
  /** Multi-pair close series for correlation, PCA and other cross-asset views. */
  liveSeries?: SeriesGroup[];
  onFamilyChange?: (family: VizFamily) => void;
  /** Live aggressor tape for the chart's selected pair. */
  liveTrades?: VenueTrade[];
  /** Live order-book snapshot for the chart's selected pair. */
  liveDepth?: {
    bids: OrderBookLevel[];
    asks: OrderBookLevel[];
    status: string;
    venue?: string;
  } | null;
  /** Forward-recorded book samples for the session heatmap and spread history. */
  bookHistory?: BookSnapshot[];
  /** Forward-recorded full-depth book session for Bookmap-style heatmaps. */
  bookRecording?: BookRecordingState;
  /** Pair currently driving the chart datasets. */
  pairSymbol?: string;
  pairOptions?: string[];
  /** The chart shell can render its own pair switcher above the studio. */
  showPairSelector?: boolean;
  /**
   * Resolve a dataset per visual automatically instead of asking the user to
   * pick one. Used on the chart page, where every visual should just work with
   * the live bars, tape and book.
   */
  autoDataset?: boolean;
  onSelectSymbol?: (symbol: string) => void;
  initialFamily?: VizFamily;
  onOpenResearch?: () => void;
}

function initialParams(definition: VizDefinition): VizParams {
  return defaultParams(definition);
}

/**
 * Month-by-month close-to-close returns as a numeric table so the existing
 * matrix renderer can show a genuine seasonality heatmap. Values are percent,
 * and a month with no previous close is left null rather than filled.
 */
function monthlyReturnTable(bars: Bar[], symbol: string): QuantLabTable | null {
  if (bars.length < 3) return null;
  const monthLastClose = new Map<string, number>();
  for (const bar of bars) {
    const epoch = barEpoch(bar.time);
    if (epoch == null || !Number.isFinite(bar.close)) continue;
    const date = new Date(epoch * 1000);
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    monthLastClose.set(key, bar.close);
  }
  const keys = [...monthLastClose.keys()].sort();
  if (keys.length < 2) return null;
  const byYear = new Map<string, Record<string, unknown>>();
  for (let index = 1; index < keys.length; index += 1) {
    const key = keys[index];
    const previous = monthLastClose.get(keys[index - 1]);
    const current = monthLastClose.get(key);
    if (previous == null || current == null || previous === 0) continue;
    const [year, month] = key.split("-");
    const row = byYear.get(year) ?? { year };
    row[month] = Number((((current - previous) / previous) * 100).toFixed(4));
    byYear.set(year, row);
  }
  const rows = [...byYear.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, row]) => row);
  if (rows.length === 0) return null;
  const monthLabels = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return {
    title: `${symbol} · monthly return %`,
    columns: [
      { key: "year", label: "Year", format: "text" },
      ...monthLabels.map((label, index) => ({
        key: String(index + 1).padStart(2, "0"),
        label,
        format: "percent",
      })),
    ],
    rows,
  };
}

export default function VisualizationStudio({
  run,
  result,
  marketBars,
  historyBars,
  liveSeries,
  onFamilyChange,
  liveTrades,
  liveDepth = null,
  bookHistory,
  bookRecording,
  pairSymbol,
  pairOptions,
  showPairSelector = true,
  autoDataset = false,
  onSelectSymbol,
  initialFamily,
  onOpenResearch,
}: VisualizationStudioProps) {
  const datasets = useMemo(() => {
    const research = run && result ? datasetsFromQuantRun(run, result) : [];
    // The chart's already-loaded series is offered as an explicitly live,
    // non-pinned dataset. It is never presented as a research snapshot.
    const live = marketBars ? datasetsFromChartBars(marketBars, "chart") : [];
    const history = historyBars ? datasetsFromChartBars(historyBars, "history") : [];
    const liveProvenance = {
      source: "Live chart context · not a pinned research snapshot",
      symbols: marketBars ? [marketBars.symbol] : pairSymbol ? [pairSymbol] : [],
      interval: marketBars?.interval,
      range: marketBars?.range,
      retrievedAt: marketBars?.at ?? undefined,
      timezone: "UTC",
    };
    const monthly = marketBars ? monthlyReturnTable(marketBars.bars, marketBars.symbol) : null;
    const historyMonthly = historyBars
      ? monthlyReturnTable(historyBars.bars, historyBars.symbol)
      : null;
    const liveTables: VizDataset[] = monthly
      ? [
          {
            id: "chart-monthly",
            label: `${marketBars?.symbol ?? pairSymbol ?? "pair"} · monthly returns`,
            kind: "table",
            provenance: {
              ...liveProvenance,
              source: "Live chart bars · monthly close-to-close returns · not a pinned snapshot",
            },
            table: monthly,
          },
        ]
      : [];
    const historyTables: VizDataset[] = historyMonthly
      ? [
          {
            id: "history-monthly",
            label: `${historyBars?.symbol ?? pairSymbol ?? "pair"} · monthly returns · full history`,
            kind: "table",
            provenance: {
              ...liveProvenance,
              source:
                "Live daily history · monthly close-to-close returns · not a pinned snapshot",
            },
            table: historyMonthly,
          },
        ]
      : [];
    const liveTape: VizDataset[] =
      liveTrades && liveTrades.length > 0
        ? [
            {
              id: "live-trades",
              label: `${pairSymbol ?? "pair"} · live trade tape`,
              kind: "trades",
              provenance: {
                ...liveProvenance,
                source: `Live venue trade tape · ${[
                  ...new Set(liveTrades.map((trade) => trade.venue).filter(Boolean)),
                ].join(" / ") || "venue"} · side from venue trade flags`,
              },
              trades: liveTrades,
            },
          ]
        : [];
    const liveBook: VizDataset[] =
      liveDepth && liveDepth.bids.length + liveDepth.asks.length > 1
        ? [
            {
              id: "live-depth",
              label: `${pairSymbol ?? "pair"} · live order book`,
              kind: "depth",
              provenance: {
                ...liveProvenance,
                source: `Live order-book snapshot · ${liveDepth.venue ?? "live venue"} · ${liveDepth.status} · displayed liquidity only`,
              },
              bids: liveDepth.bids,
              asks: liveDepth.asks,
            },
          ]
        : [];
    const liveMulti: VizDataset[] =
      liveSeries && liveSeries.length > 0
        ? [
            {
              id: "live-multi",
              label: `${liveSeries.length} pair close series`,
              kind: "series",
              provenance: {
                ...liveProvenance,
                symbols: liveSeries.map((group) => group.label),
                source: "Live multi-pair close series · daily closes · not a pinned snapshot",
              },
              title: "Multi-pair closes",
              groups: liveSeries,
            },
          ]
        : [];
    const liveBookHistory: VizDataset[] =
      bookHistory && bookHistory.length > 1
        ? [
            {
              id: "live-book-history",
              label: "Session order-book recording",
              kind: "bookhistory",
              provenance: {
                ...liveProvenance,
                source:
                  "Forward-recorded live order book · session only · no historical backfill",
              },
              snapshots: bookHistory,
            },
          ]
        : [];
    const liveBookFrames: VizDataset[] =
      bookRecording &&
      (bookRecording.frames.length > 0 || bookRecording.status !== "idle")
        ? [
            {
              id: "live-book-frames",
              label: `${pairSymbol ?? bookRecording.symbol} · full-depth book session`,
              kind: "bookframes",
              provenance: {
                ...liveProvenance,
                symbols: [pairSymbol ?? bookRecording.symbol],
                source: `Forward-recorded live full-depth order book · ${bookRecording.venue || "venue pending"} · ${bookRecording.transport || bookRecording.status} · session only · no historical backfill`,
              },
              symbol: pairSymbol ?? bookRecording.symbol,
              venue: bookRecording.venue,
              transport: bookRecording.transport,
              status: bookRecording.status,
              detail: bookRecording.detail,
              frames: bookRecording.frames,
              trades: liveTrades ?? [],
            },
          ]
        : [];
    return [
      ...research,
      ...live,
      ...history,
      ...liveMulti,
      ...liveTables,
      ...historyTables,
      ...liveTape,
      ...liveBook,
      ...liveBookHistory,
      ...liveBookFrames,
    ];
  }, [
    run,
    result,
    marketBars,
    historyBars,
    liveSeries,
    liveTrades,
    liveDepth,
    bookHistory,
    bookRecording,
    pairSymbol,
  ]);
  const [datasetId, setDatasetId] = useState("");
  const [family, setFamily] = useState<VizFamily>(initialFamily ?? "statistics");
  const [definitionId, setDefinitionId] = useState("");
  const [paramsByViz, setParamsByViz] = useState<Record<string, VizParams>>({});
  const [definitionQuery, setDefinitionQuery] = useState("");
  const [savedConfigs, setSavedConfigs] = usePersistentState<SavedConfig[]>(
    "klurien.vizConfigs.v1",
    [],
  );
  const [copied, setCopied] = useState(false);

  const dataset: VizDataset | null =
    datasets.find((item) => item.id === datasetId) ?? datasets[0] ?? null;
  const autoMode = autoDataset;
  // In auto mode each visual gets the first live dataset it can actually
  // render, so nobody has to understand dataset kinds to see a chart.
  const datasetFor = (target: VizDefinition | null): VizDataset | null => {
    if (!target || !autoMode) return dataset;
    const ready = datasets.find((item) => target.supports(item).ok);
    if (ready) return ready;
    // Keep the live book session attached while it warms up so the visual can
    // state the exact recorder status instead of a generic missing-data note.
    if (target.id === "bookmap-heatmap") {
      return datasets.find((item) => item.kind === "bookframes") ?? null;
    }
    return null;
  };
  const entries = autoMode
    ? VIZ_DEFINITIONS.map((item) => {
        const target = datasetFor(item);
        return {
          definition: item,
          support: target
            ? item.supports(target)
            : {
                ok: false,
                reason: `No live dataset can support this visual yet. Needs ${item.dataRequirements.join(" or ")}.`,
              },
        };
      })
    : supportedDefinitions(dataset);
  const familyEntries = entries.filter((entry) => entry.definition.family === family);
  const searchNeedle = definitionQuery.trim().toLowerCase();
  const searching = searchNeedle.length > 0;
  const searchEntries = searching
    ? entries.filter((entry) => {
        const familyLabel =
          VIZ_FAMILIES.find((item) => item.id === entry.definition.family)?.label ?? "";
        return `${entry.definition.label} ${entry.definition.description} ${familyLabel}`
          .toLowerCase()
          .includes(searchNeedle);
      })
    : [];
  const listedEntries = searching ? searchEntries : familyEntries;
  const selectedEntry =
    entries.find((entry) => entry.definition.id === definitionId) ??
    familyEntries.find((entry) => entry.support.ok) ??
    familyEntries[0] ??
    null;
  const definition = selectedEntry?.definition ?? null;
  const activeDataset = datasetFor(definition);
  const groupOptions =
    activeDataset?.kind === "series" ? activeDataset.groups.map((group) => group.label) : [];
  const visibleFamilyEntries = listedEntries;
  // Large result sets are grouped by metric (and family while searching) so
  // the list stays scannable instead of becoming a wall of chips.
  const groupDefinitions = visibleFamilyEntries.length > 18;
  const definitionGroups = (() => {
    if (!groupDefinitions) return [];
    const groups = new Map<string, typeof visibleFamilyEntries>();
    for (const entry of visibleFamilyEntries) {
      const metric = entry.definition.label.includes(" · ")
        ? entry.definition.label.split(" · ")[0]
        : "Core views";
      const familyLabel =
        VIZ_FAMILIES.find((item) => item.id === entry.definition.family)?.label ?? "Other";
      const key = searching ? `${familyLabel} · ${metric}` : metric;
      groups.set(key, [...(groups.get(key) ?? []), entry]);
    }
    return [...groups.entries()];
  })();
  const renderDefinition = (entry: (typeof entries)[number], shortLabel: boolean) => (
    <button
      key={entry.definition.id}
      className={`viz-definition ${definition?.id === entry.definition.id ? "is-active" : ""} ${
        entry.support.ok ? "" : "is-disabled"
      }`}
      disabled={!entry.support.ok}
      title={
        entry.support.ok
          ? entry.definition.description
          : `${entry.definition.description} · ${entry.support.reason}`
      }
      onClick={() => {
        setDefinitionId(entry.definition.id);
        setFamily(entry.definition.family);
      }}
      aria-pressed={definition?.id === entry.definition.id}
    >
      {shortLabel && entry.definition.label.includes(" · ")
        ? entry.definition.label.split(" · ").slice(1).join(" · ")
        : entry.definition.label}
    </button>
  );

  const params: VizParams = (() => {
    if (!definition) return {};
    const base = {
      ...initialParams(definition),
      ...(paramsByViz[definition.id] ?? {}),
    };
    if (groupOptions.length > 0) {
      for (const key of ["group", "group2"]) {
        if (!definition.params.some((param) => param.key === key)) continue;
        const current = typeof base[key] === "string" ? base[key] : "";
        if (!groupOptions.includes(current)) {
          base[key] = groupOptions[key === "group2" ? 1 : 0] ?? groupOptions[0];
        }
      }
    }
    return base;
  })();

  const payload = (() => {
    if (!definition) return null;
    if (!activeDataset) {
      return {
        error:
          selectedEntry?.support.reason ??
          (autoMode
            ? `No live dataset can support this visual yet. Needs ${definition.dataRequirements.join(" or ")}.`
            : "Select a dataset that supports this visualization."),
      };
    }
    const support = definition.supports(activeDataset);
    if (!support.ok) {
      return { error: support.reason ?? "This dataset cannot support the visualization." };
    }
    try {
      return { value: definition.build(activeDataset, params) };
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : "The visualization could not be built.",
      };
    }
  })();

  const artifact = (() => {
    if (!activeDataset || !definition) return null;
    return {
      schema: "klurien.viz.artifact.v1",
      createdAt: new Date().toISOString(),
      dataset: { id: activeDataset.id, label: activeDataset.label, kind: activeDataset.kind },
      provenance: activeDataset.provenance,
      visualization: {
        id: definition.id,
        label: definition.label,
        family: definition.family,
        method: definition.method,
        methodVersion: definition.methodVersion,
      },
      parameters: params,
      timezone: activeDataset.provenance.timezone,
      runId: run?.id,
      resultHash: run?.result_hash,
    };
  })();

  const updateParam = (param: VizParam, value: string | number | boolean) => {
    if (!definition) return;
    setParamsByViz((previous) => ({
      ...previous,
      [definition.id]: { ...params, [param.key]: value },
    }));
  };

  const saveConfiguration = () => {
    if (!artifact || !definition || !activeDataset) return;
    const entry: SavedConfig = {
      id: `${artifact.createdAt}-${savedConfigs.length}`,
      name: `${definition.label} · ${activeDataset.label}`,
      savedAt: artifact.createdAt,
      datasetId: activeDataset.id,
      definitionId: definition.id,
      family: definition.family,
      params,
      runId: run?.id,
      resultHash: run?.result_hash,
    };
    setSavedConfigs([entry, ...savedConfigs].slice(0, 24));
  };

  const loadConfiguration = (entry: SavedConfig) => {
    setDatasetId(entry.datasetId);
    setFamily(entry.family);
    setDefinitionId(entry.definitionId);
    setParamsByViz((previous) => ({ ...previous, [entry.definitionId]: entry.params }));
  };

  const copyArtifact = async () => {
    if (!artifact) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(artifact, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_800);
    } catch {
      setCopied(false);
    }
  };

  if (datasets.length === 0) {
    return (
      <div className="viz-studio-empty">
        <span className="state-kicker">{pairOptions ? "Waiting for market data" : "No dataset yet"}</span>
        <p>
          {pairOptions
            ? `The live series, tape and book for ${pairSymbol ?? "this pair"} appear here as they connect. No placeholder visualization is drawn.`
            : "The Visualization Studio consumes results from a Quant Lab run. Run any analysis first, then change its representation here without fetching different market data."}
        </p>
        {onOpenResearch ? (
          <button className="workspace-action" onClick={onOpenResearch}>
            Open research log
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="viz-studio">
      <aside className="viz-controls" id="viz-picker" aria-label="Visualization configuration">
        {showPairSelector && pairOptions && pairOptions.length > 0 ? (
          <div className="viz-control-block">
            <span className="viz-control-label">Pair</span>
            <select
              value={pairSymbol ?? pairOptions[0]}
              onChange={(event) => onSelectSymbol?.(event.target.value)}
              aria-label="Visualization pair"
            >
              {pairOptions.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        {!autoMode ? (
          <div className="viz-control-block">
            <span className="viz-control-label">Dataset</span>
            <div className="viz-dataset-list" role="group" aria-label="Dataset">
              {datasets.map((item) => (
                <button
                  key={item.id}
                  className={`viz-dataset ${dataset?.id === item.id ? "is-active" : ""}`}
                  onClick={() => {
                    setDatasetId(item.id);
                    setDefinitionId("");
                  }}
                  aria-pressed={dataset?.id === item.id}
                  title={item.provenance.source}
                >
                  <span>{item.label}</span>
                  <small>{item.kind}</small>
                </button>
              ))}
            </div>
            {dataset ? (
              <small className="viz-control-note">
                {dataset.provenance.source}
                {dataset.provenance.symbols.length > 0
                  ? ` · ${dataset.provenance.symbols.join(" · ")}`
                  : ""}
              </small>
            ) : null}
          </div>
        ) : null}

        <p className="viz-availability" role="status">
          <b>{entries.filter((entry) => entry.support.ok).length}</b> of {entries.length} visual
          types {autoMode ? "can render from the live data" : "can render from this dataset"}.
        </p>

        <div className="viz-control-block">
          <span className="viz-control-label">Family</span>
          <div className="viz-family-list" role="group" aria-label="Visualization family">
            {VIZ_FAMILIES.map((item) => {
              const familyEntries = entries.filter((entry) => entry.definition.family === item.id);
              const ready = familyEntries.filter((entry) => entry.support.ok).length;
              return (
                <button
                  key={item.id}
                  className={`viz-family ${family === item.id ? "is-active" : ""}`}
                  onClick={() => {
                    setFamily(item.id);
                    setDefinitionId("");
                    onFamilyChange?.(item.id);
                  }}
                  aria-pressed={family === item.id}
                >
                  <span>{item.label}</span>
                  <small>
                    {ready}/{familyEntries.length} ready · {item.note}
                  </small>
                </button>
              );
            })}
          </div>
        </div>

        <div className="viz-control-block">
          <span className="viz-control-label">
            {searching
              ? `Search results · ${visibleFamilyEntries.filter((entry) => entry.support.ok).length} available across all families`
              : `Visual type · ${familyEntries.filter((entry) => entry.support.ok).length} available`}
          </span>
          <input
            className="viz-definition-search"
            type="search"
            value={definitionQuery}
            onChange={(event) => setDefinitionQuery(event.target.value)}
            placeholder={`Search all ${entries.length} visual types…`}
            aria-label="Search all visual types"
          />
          {searching ? (
            <small className="viz-control-note">
              Searching every family. Pick a result to jump to its family.
            </small>
          ) : null}
          {groupDefinitions ? (
            <div className="viz-definition-groups">
              {definitionGroups.map(([groupLabel, groupEntries]) => (
                <div className="viz-definition-group" key={groupLabel}>
                  <span className="viz-definition-group-label">{groupLabel}</span>
                  <div className="viz-definition-list">
                    {groupEntries.map((entry) => renderDefinition(entry, true))}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="viz-definition-list" role="group" aria-label="Visualization">
              {visibleFamilyEntries.map((entry) => renderDefinition(entry, false))}
            </div>
          )}
          {visibleFamilyEntries.length === 0 ? (
            <small className="viz-control-note">
              No visual type matches “{definitionQuery}”.
            </small>
          ) : null}
          {listedEntries.some((entry) => !entry.support.ok) ? (
            <details className="viz-unavailable">
              <summary>
                {listedEntries.filter((entry) => !entry.support.ok).length} unavailable
                {autoMode ? " with the live data" : " for this dataset"}
              </summary>
              {listedEntries
                .filter((entry) => !entry.support.ok)
                .map((entry) => (
                  <p key={entry.definition.id}>
                    <b>{entry.definition.label}</b> · {entry.support.reason}
                  </p>
                ))}
            </details>
          ) : null}
        </div>

        {definition && definition.params.length > 0 ? (
          <div className="viz-control-block">
            <span className="viz-control-label">Parameters</span>
            {definition.params.map((param) => {
              const options =
                param.key.startsWith("group") && groupOptions.length > 0
                  ? groupOptions.map((group) => ({ value: group, label: group }))
                  : (param.options ?? []);
              const value = params[param.key] ?? param.default;
              if (param.type === "number") {
                return (
                  <label className="viz-param" key={param.key}>
                    <span>{param.label}</span>
                    <input
                      type="number"
                      min={param.min}
                      max={param.max}
                      step={param.step}
                      value={Number(value)}
                      onChange={(event) => updateParam(param, Number(event.target.value))}
                    />
                  </label>
                );
              }
              if (param.type === "toggle") {
                return (
                  <label className="viz-param is-toggle" key={param.key}>
                    <input
                      type="checkbox"
                      checked={Boolean(value)}
                      onChange={(event) => updateParam(param, event.target.checked)}
                    />
                    <span>{param.label}</span>
                  </label>
                );
              }
              if (options.length === 0) return null;
              return (
                <label className="viz-param" key={param.key}>
                  <span>{param.label}</span>
                  <select
                    value={String(value)}
                    onChange={(event) => updateParam(param, event.target.value)}
                  >
                    {options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
              );
            })}
          </div>
        ) : null}
      </aside>

      <div className="viz-main">
        <div className="viz-selected-head">
          <div>
            <span className="viz-control-label">Selected visualization</span>
            <h3>{definition?.label ?? "Choose a visualization"}</h3>
            <p>{definition?.description}</p>
          </div>
          <div className="viz-selected-actions">
            <label className="viz-mobile-picker">
              <span>Visual type</span>
              <select
                value={definition?.id ?? ""}
                onChange={(event) => {
                  const next = entries.find(
                    (entry) => entry.definition.id === event.target.value && entry.support.ok,
                  );
                  if (!next) return;
                  setDefinitionId(next.definition.id);
                  setFamily(next.definition.family);
                }}
                aria-label="Choose a visualization"
              >
                {definition && !selectedEntry?.support.ok ? (
                  <option value={definition.id}>{definition.label} · unavailable</option>
                ) : null}
                {VIZ_FAMILIES.map((familyItem) => {
                  const familyEntries = entries.filter(
                    (entry) => entry.definition.family === familyItem.id && entry.support.ok,
                  );
                  if (familyEntries.length === 0) return null;
                  return (
                    <optgroup key={familyItem.id} label={familyItem.label}>
                      {familyEntries.map((entry) => (
                        <option key={entry.definition.id} value={entry.definition.id}>
                          {entry.definition.label}
                        </option>
                      ))}
                    </optgroup>
                  );
                })}
              </select>
            </label>
            <button
              className="workspace-action viz-browse-action"
              onClick={() =>
                document
                  .getElementById("viz-picker")
                  ?.scrollIntoView({ behavior: "smooth", block: "start" })
              }
              title="Jump to the family and visual-type picker"
            >
              Browse visuals
            </button>
            <button className="workspace-action" onClick={saveConfiguration} disabled={!artifact}>
              Save configuration
            </button>
            <button className="workspace-action" onClick={copyArtifact} disabled={!artifact}>
              {copied ? "Copied" : "Copy artifact JSON"}
            </button>
          </div>
        </div>

        {payload && "error" in payload ? (
          <p className="viz-error">{payload.error}</p>
        ) : payload && "value" in payload ? (
          <VizRenderer payload={payload.value} />
        ) : null}

        {autoMode && activeDataset ? (
          <p className="viz-live-source">
            Live chart context · <b>{activeDataset.label}</b> · {activeDataset.provenance.source}
          </p>
        ) : null}

        {definition ? (
          <details className="viz-method">
            <summary>
              <span className="provider-section-label">Method &amp; conventions</span>
              <span className="viz-method-summary">
                {definition.methodVersion} · {activeDataset?.provenance.timezone ?? "UTC"}
              </span>
            </summary>
            <div className="viz-method-body">
              <p>{definition.method}</p>
              <div className="viz-method-grid">
                <div>
                  <span>Method version</span>
                  <b>{definition.methodVersion}</b>
                </div>
                <div>
                  <span>Data requirements</span>
                  <b>{definition.dataRequirements.join(" · ")}</b>
                </div>
                <div>
                  <span>Timezone</span>
                  <b>{activeDataset?.provenance.timezone ?? "UTC"}</b>
                </div>
                <div>
                  <span>Provenance</span>
                  <b
                    title={
                      activeDataset?.provenance.resultHash ?? activeDataset?.provenance.source
                    }
                  >
                    {activeDataset?.provenance.resultHash
                      ? `${activeDataset.provenance.resultHash.slice(0, 20)}…`
                      : (activeDataset?.label ?? "Live chart series")}
                  </b>
                </div>
              </div>
              <p className="viz-method-note">
                This representation reads the selected dataset. Pinned research datasets never
                refetch market data, so a saved artifact reproduces the same inputs; live chart bars
                are labelled as live and are not reproducible snapshots.
              </p>
            </div>
          </details>
        ) : null}

        {savedConfigs.length > 0 ? (
          <div className="viz-saved">
            <span className="provider-section-label">Saved in this browser</span>
            {savedConfigs.slice(0, 6).map((entry) => (
              <div className="viz-saved-row" key={entry.id}>
                <button className="viz-saved-load" onClick={() => loadConfiguration(entry)}>
                  <span>{entry.name}</span>
                  <small>
                    {entry.savedAt.slice(0, 19).replace("T", " ")}Z · run{" "}
                    {entry.runId?.slice(0, 8) ?? "unknown"} · {entry.resultHash?.slice(0, 10) ?? "no hash"}…
                  </small>
                </button>
                <button
                  className="viz-saved-delete"
                  onClick={() =>
                    setSavedConfigs(savedConfigs.filter((item) => item.id !== entry.id))
                  }
                  aria-label={`Delete saved configuration ${entry.name}`}
                >
                  ×
                </button>
              </div>
            ))}
            <p className="viz-method-note">
              Configurations are stored in this browser. Copy the artifact JSON to pin one outside
              the terminal.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export { VIZ_DEFINITIONS };
