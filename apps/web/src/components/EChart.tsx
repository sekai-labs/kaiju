import { useEffect, useRef } from "react";
import * as echarts from "echarts/core";
import { BarChart, LineChart, ScatterChart } from "echarts/charts";
import { DataZoomComponent, GridComponent, LegendComponent, MarkLineComponent, TooltipComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsCoreOption } from "echarts/core";

echarts.use([
  LineChart,
  BarChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkLineComponent,
  CanvasRenderer,
]);

interface EChartProps {
  option: EChartsCoreOption;
  height: number | string;
  ariaLabel: string;
  className?: string;
  onRangeChange?: (range: { start: number; end: number } | null) => void;
}

interface DataZoomEvent {
  batch?: Array<{ start?: number; end?: number; startValue?: number; endValue?: number }>;
  start?: number;
  end?: number;
  startValue?: number;
  endValue?: number;
}

export function EChart({ option, height, ariaLabel, className, onRangeChange }: EChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ReturnType<typeof echarts.init> | null>(null);
  const rangeHandler = useRef(onRangeChange);
  rangeHandler.current = onRangeChange;

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const chart = echarts.init(node, undefined, { renderer: "canvas" });
    chartRef.current = chart;

    const handleZoom = (event: unknown) => {
      const payload = event as DataZoomEvent;
      const batch = payload.batch?.[0] ?? payload;
      let { start, end } = batch;
      if (typeof start !== "number" || typeof end !== "number") {
        if (typeof batch.startValue === "number" && typeof batch.endValue === "number") {
          start = batch.startValue;
          end = batch.endValue;
        } else {
          return;
        }
      }
      const handler = rangeHandler.current;
      if (handler) handler({ start, end });
    };
    chart.on("datazoom", handleZoom);

    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(node);
    const handleResize = () => chart.resize();
    window.addEventListener("resize", handleResize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", handleResize);
      chart.off("datazoom", handleZoom);
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.setOption(option, { notMerge: true, lazyUpdate: false });
    const handler = rangeHandler.current;
    if (handler) handler(null);
  }, [option]);

  return (
    <div
      ref={containerRef}
      className={className}
      style={{ height, width: "100%" }}
      role="img"
      aria-label={ariaLabel}
    />
  );
}
