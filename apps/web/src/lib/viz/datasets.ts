import type { Bar, QuantLabResult, ResearchRun } from "@/lib/types";

import type { SeriesGroup, VizDataset, VizProvenance } from "./types";

export function provenanceFromRun(run: ResearchRun): VizProvenance {
  return {
    source: `Quant Lab run · ${run.title}`,
    runId: run.id,
    resultHash: run.result_hash,
    snapshotIds: run.sources
      .map((source) => source.bar_set_id)
      .filter((value): value is number => value != null),
    symbols: run.inputs.symbols ?? [],
    interval: run.inputs.interval,
    range: run.inputs.range,
    retrievedAt: run.created_at,
    timezone: "UTC",
  };
}

/**
 * Datasets are adapters over an existing research result. The studio never
 * fetches market data itself: every number it draws came from the pinned run
 * (or from a live session dataset that is explicitly labelled as such).
 */
export function datasetsFromQuantRun(run: ResearchRun, result: QuantLabResult): VizDataset[] {
  const provenance = provenanceFromRun(run);
  const datasets: VizDataset[] = [];

  result.series.forEach((series, index) => {
    const groups = new Map<string, SeriesGroup>();
    for (const point of series.points) {
      if (!Number.isFinite(point.value)) continue;
      const label = point.group?.trim() || series.title;
      const group = groups.get(label) ?? { label, points: [] };
      group.points.push({ date: point.date, value: point.value });
      groups.set(label, group);
    }
    const cleaned = [...groups.values()]
      .map((group) => ({
        ...group,
        points: group.points.sort((left, right) => left.date.localeCompare(right.date)),
      }))
      .filter((group) => group.points.length > 0);
    if (cleaned.length === 0) return;
    datasets.push({
      id: `series-${index}`,
      label: series.title,
      kind: "series",
      provenance,
      title: series.title,
      groups: cleaned,
    });
  });

  result.tables.forEach((table, index) => {
    if (table.rows.length === 0) return;
    datasets.push({
      id: `table-${index}`,
      label: table.title,
      kind: "table",
      provenance,
      table,
    });
  });

  return datasets;
}

export function datasetGroups(dataset: VizDataset): SeriesGroup[] {
  return dataset.kind === "series" ? dataset.groups : [];
}

export interface ChartBarsInput {
  bars: Bar[];
  symbol: string;
  interval: string;
  range: string;
  at: string | null;
}

/**
 * Live chart bars yield both a bar snapshot and a single close series, so the
 * statistics/risk representations work without a Quant Lab run. This is a
 * live session dataset, never presented as a pinned research snapshot.
 */
export function datasetsFromChartBars(input: ChartBarsInput, idPrefix = "chart"): VizDataset[] {
  if (input.bars.length === 0) return [];
  const provenance: VizProvenance = {
    source: "Live chart series · not a pinned research snapshot",
    symbols: [input.symbol],
    interval: input.interval,
    range: input.range,
    retrievedAt: input.at ?? undefined,
    timezone: "UTC",
  };
  const stamp = (bar: Bar, index: number) =>
    typeof bar.time === "number"
      ? new Date(bar.time * 1000).toISOString()
      : String(bar.time ?? index);
  return [
    {
      id: `${idPrefix}-bars`,
      label: `${input.symbol} · ${input.interval} chart bars`,
      kind: "bars",
      provenance,
      bars: input.bars,
    },
    {
      id: `${idPrefix}-series`,
      label: `${input.symbol} · close series`,
      kind: "series",
      provenance,
      title: `${input.symbol} close`,
      groups: [
        {
          label: input.symbol,
          points: input.bars.map((bar, index) => ({ date: stamp(bar, index), value: bar.close })),
        },
      ],
    },
  ];
}

/** Numeric matrix from a table whose first column labels rows and the rest are numeric. */
export function tableMatrix(
  dataset: VizDataset,
): { labels: string[]; columns: string[]; values: Array<Array<number | null>> } | null {
  if (dataset.kind !== "table") return null;
  const { table } = dataset;
  const numericColumns = table.columns.filter((column) =>
    table.rows.some((row) => typeof row[column.key] === "number" && Number.isFinite(row[column.key] as number)),
  );
  if (numericColumns.length < 1) return null;
  const labelColumn =
    table.columns.find((column) => !numericColumns.some((numeric) => numeric.key === column.key)) ??
    null;
  const labels = table.rows.map((row, index) =>
    labelColumn ? String(row[labelColumn.key] ?? `Row ${index + 1}`) : `Row ${index + 1}`,
  );
  const values = table.rows.map((row) =>
    numericColumns.map((column) => {
      const value = row[column.key];
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    }),
  );
  return { labels, columns: numericColumns.map((column) => column.label), values };
}
