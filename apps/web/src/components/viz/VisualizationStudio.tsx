"use client";

import { useMemo, useState } from "react";

import { barEpoch } from "@/lib/chartConfig";
import { usePersistentState, type OrderBookLevel } from "@/lib/hooks";
import type { VenueTrade } from "@/lib/liveCandles";
import type { Bar, QuantLabResult, QuantLabTable, ResearchRun } from "@/lib/types";
import { datasetsFromChartBars, datasetsFromQuantRun } from "@/lib/viz/datasets";
import { supportedDefinitions, VIZ_DEFINITIONS } from "@/lib/viz/registry";
import {
  defaultParams,
  VIZ_FAMILIES,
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
  /** Live aggressor tape for the chart's selected pair. */
  liveTrades?: VenueTrade[];
  /** Live order-book snapshot for the chart's selected pair. */
  liveDepth?: { bids: OrderBookLevel[]; asks: OrderBookLevel[]; status: string } | null;
  /** Pair currently driving the chart datasets. */
  pairSymbol?: string;
  pairOptions?: string[];
  /** The chart shell can render its own pair switcher above the studio. */
  showPairSelector?: boolean;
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
  liveTrades,
  liveDepth = null,
  pairSymbol,
  pairOptions,
  showPairSelector = true,
  onSelectSymbol,
  initialFamily,
  onOpenResearch,
}: VisualizationStudioProps) {
  const datasets = useMemo(() => {
    const research = run && result ? datasetsFromQuantRun(run, result) : [];
    // The chart's already-loaded series is offered as an explicitly live,
    // non-pinned dataset. It is never presented as a research snapshot.
    const live = marketBars ? datasetsFromChartBars(marketBars) : [];
    const liveProvenance = {
      source: "Live chart context · not a pinned research snapshot",
      symbols: marketBars ? [marketBars.symbol] : pairSymbol ? [pairSymbol] : [],
      interval: marketBars?.interval,
      range: marketBars?.range,
      retrievedAt: marketBars?.at ?? undefined,
      timezone: "UTC",
    };
    const monthly = marketBars ? monthlyReturnTable(marketBars.bars, marketBars.symbol) : null;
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
    const liveTape: VizDataset[] =
      liveTrades && liveTrades.length > 0
        ? [
            {
              id: "live-trades",
              label: `${pairSymbol ?? "pair"} · live trade tape`,
              kind: "trades",
              provenance: {
                ...liveProvenance,
                source: "Live venue trade tape · aggressor side as reported by the venue",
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
                source: `Live order-book snapshot · ${liveDepth.status} · displayed liquidity only`,
              },
              bids: liveDepth.bids,
              asks: liveDepth.asks,
            },
          ]
        : [];
    return [...research, ...live, ...liveTables, ...liveTape, ...liveBook];
  }, [run, result, marketBars, liveTrades, liveDepth, pairSymbol]);
  const [datasetId, setDatasetId] = useState("");
  const [family, setFamily] = useState<VizFamily>(initialFamily ?? "statistics");
  const [definitionId, setDefinitionId] = useState("");
  const [paramsByViz, setParamsByViz] = useState<Record<string, VizParams>>({});
  const [savedConfigs, setSavedConfigs] = usePersistentState<SavedConfig[]>(
    "klurien.vizConfigs.v1",
    [],
  );
  const [copied, setCopied] = useState(false);

  const dataset: VizDataset | null =
    datasets.find((item) => item.id === datasetId) ?? datasets[0] ?? null;
  const entries = supportedDefinitions(dataset);
  const familyEntries = entries.filter((entry) => entry.definition.family === family);
  const selectedEntry =
    familyEntries.find((entry) => entry.definition.id === definitionId) ??
    familyEntries.find((entry) => entry.support.ok) ??
    familyEntries[0] ??
    null;
  const definition = selectedEntry?.definition ?? null;
  const groupOptions =
    dataset?.kind === "series" ? dataset.groups.map((group) => group.label) : [];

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
    if (!dataset || !definition) return null;
    const support = definition.supports(dataset);
    if (!support.ok) {
      return { error: support.reason ?? "This dataset cannot support the visualization." };
    }
    try {
      return { value: definition.build(dataset, params) };
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : "The visualization could not be built.",
      };
    }
  })();

  const artifact = (() => {
    if (!dataset || !definition) return null;
    return {
      schema: "klurien.viz.artifact.v1",
      createdAt: new Date().toISOString(),
      dataset: { id: dataset.id, label: dataset.label, kind: dataset.kind },
      provenance: dataset.provenance,
      visualization: {
        id: definition.id,
        label: definition.label,
        family: definition.family,
        method: definition.method,
        methodVersion: definition.methodVersion,
      },
      parameters: params,
      timezone: dataset.provenance.timezone,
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
    if (!artifact || !definition || !dataset) return;
    const entry: SavedConfig = {
      id: `${artifact.createdAt}-${savedConfigs.length}`,
      name: `${definition.label} · ${dataset.label}`,
      savedAt: artifact.createdAt,
      datasetId: dataset.id,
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
      <aside className="viz-controls" aria-label="Visualization configuration">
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
            <small className="viz-control-note">
              Switching pairs updates the chart behind this panel too.
            </small>
          </div>
        ) : null}

        <div className="viz-control-block">
          <span className="viz-control-label">Dataset</span>
          <select
            value={dataset?.id ?? ""}
            onChange={(event) => {
              setDatasetId(event.target.value);
              setDefinitionId("");
            }}
          >
            {datasets.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label} · {item.kind}
              </option>
            ))}
          </select>
          {dataset ? (
            <small className="viz-control-note">
              {dataset.provenance.source}
              {dataset.provenance.symbols.length > 0
                ? ` · ${dataset.provenance.symbols.join(" · ")}`
                : ""}
            </small>
          ) : null}
        </div>

        <div className="viz-control-block">
          <span className="viz-control-label">Family</span>
          <div className="viz-family-list" role="group" aria-label="Visualization family">
            {VIZ_FAMILIES.map((item) => (
              <button
                key={item.id}
                className={`viz-family ${family === item.id ? "is-active" : ""}`}
                onClick={() => {
                  setFamily(item.id);
                  setDefinitionId("");
                }}
                aria-pressed={family === item.id}
              >
                <span>{item.label}</span>
                <small>{item.note}</small>
              </button>
            ))}
          </div>
        </div>

        <div className="viz-control-block">
          <span className="viz-control-label">Visualization</span>
          <div className="viz-definition-list" role="group" aria-label="Visualization">
            {familyEntries.map((entry) => (
              <button
                key={entry.definition.id}
                className={`viz-definition ${definition?.id === entry.definition.id ? "is-active" : ""} ${
                  entry.support.ok ? "" : "is-disabled"
                }`}
                disabled={!entry.support.ok}
                title={entry.support.reason}
                onClick={() => setDefinitionId(entry.definition.id)}
                aria-pressed={definition?.id === entry.definition.id}
              >
                {entry.definition.label}
              </button>
            ))}
          </div>
          {familyEntries.some((entry) => !entry.support.ok) ? (
            <details className="viz-unavailable">
              <summary>
                {familyEntries.filter((entry) => !entry.support.ok).length} unavailable for this
                dataset
              </summary>
              {familyEntries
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

        {definition ? (
          <div className="viz-method">
            <span className="provider-section-label">Method &amp; conventions</span>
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
                <b>{dataset?.provenance.timezone ?? "UTC"}</b>
              </div>
              <div>
                <span>Provenance</span>
                <b title={dataset?.provenance.resultHash ?? dataset?.provenance.source}>
                  {dataset?.provenance.resultHash
                    ? `${dataset.provenance.resultHash.slice(0, 20)}…`
                    : "Live chart series"}
                </b>
              </div>
            </div>
            <p className="viz-method-note">
              This representation reads the selected dataset. Pinned research datasets never
              refetch market data, so a saved artifact reproduces the same inputs; live chart bars
              are labelled as live and are not reproducible snapshots.
            </p>
          </div>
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
