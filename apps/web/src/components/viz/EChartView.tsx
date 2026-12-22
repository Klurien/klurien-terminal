"use client";

import { useEffect, useRef } from "react";
import * as echarts from "echarts/core";
import { BarChart, LineChart, PieChart, ScatterChart } from "echarts/charts";
import {
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsCoreOption } from "echarts/core";

echarts.use([
  LineChart,
  BarChart,
  ScatterChart,
  PieChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  TitleComponent,
  CanvasRenderer,
]);

interface EChartViewProps {
  option: Record<string, unknown>;
  title: string;
}

/**
 * Thin adapter around Apache ECharts for declarative visual variants. This
 * module (and therefore the chart types it registers) is loaded lazily by the
 * visual renderer, so the main terminal does not pay for it.
 */
export default function EChartView({ option, title }: EChartViewProps) {
  const elementRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    const chart = echarts.init(element, undefined, { renderer: "canvas" });
    chart.setOption(option as EChartsCoreOption, true);
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(element);
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  }, [option]);

  return (
    <div
      className="viz-echart"
      ref={elementRef}
      role="img"
      aria-label={title}
      data-engine="apache-echarts"
    />
  );
}
