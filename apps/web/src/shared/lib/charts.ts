import type { EChartsCoreOption } from "echarts/core";
import type { TimelinePoint } from "../api/types";
import { formatMs, formatPercent, formatTime } from "./format";

const FONT = 'ui-sans-serif, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const MONO = 'ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, Consolas, monospace';

export const chartColors = {
  rps: "#f0a03c",
  vus: "#4cc9f0",
  error: "#f87171",
  p95: "#6ee7b7",
  grid: "#202b3c",
  axis: "#7f8fa6",
  text: "#a8b6c9",
  surface: "#111722",
};

const baseText = { color: chartColors.text, fontFamily: FONT, fontSize: 11 };

export function buildTimelineOption(points: TimelinePoint[]): EChartsCoreOption {
  const labels = points.map((point) => formatTime(point.ts));
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { fontFamily: FONT },
    legend: {
      top: 0,
      left: 0,
      itemWidth: 14,
      itemHeight: 3,
      textStyle: { ...baseText, fontSize: 11 },
      data: ["Requests/s", "VUs", "p95", "Error rate"],
    },
    grid: { left: 52, right: 148, top: 42, bottom: 58, containLabel: false },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross", lineStyle: { color: "#3b4a61" }, crossStyle: { color: "#3b4a61" } },
      backgroundColor: "#0d131d",
      borderColor: "#2b3a50",
      textStyle: { color: "#e6edf7", fontFamily: MONO, fontSize: 11 },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const index = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0;
        const point = points[index];
        if (!point) return "";
        return [
          `<div style="color:#8393a8;margin-bottom:4px">${formatTime(point.ts)}</div>`,
          `<div>requests&nbsp;&nbsp;<b>${point.requests.toLocaleString()}</b></div>`,
          `<div>rps&nbsp;&nbsp;<b style="color:${chartColors.rps}">${point.rps.toFixed(2)}</b>&nbsp;&nbsp;vus&nbsp;<b style="color:${chartColors.vus}">${point.vus}</b></div>`,
          `<div>p50&nbsp;<b>${formatMs(point.p50)}</b>&nbsp;&nbsp;p95&nbsp;<b style="color:${chartColors.p95}">${formatMs(point.p95)}</b>&nbsp;&nbsp;p99&nbsp;<b>${formatMs(point.p99)}</b></div>`,
          `<div>errors&nbsp;<b style="color:${chartColors.error}">${formatPercent(point.errorRate)}</b>&nbsp;&nbsp;timeouts&nbsp;${point.timeouts}&nbsp;&nbsp;dropped&nbsp;${point.dropped}</div>`,
        ].join("");
      },
    },
    xAxis: {
      type: "category",
      data: labels,
      boundaryGap: false,
      axisLine: { lineStyle: { color: chartColors.grid } },
      axisTick: { show: false },
      axisLabel: { ...baseText, hideOverlap: true, fontFamily: MONO },
      splitLine: { show: false },
    },
    yAxis: [
      {
        type: "value",
        name: "req/s · VUs",
        nameTextStyle: { ...baseText, align: "left" },
        axisLabel: { ...baseText, fontFamily: MONO },
        axisLine: { show: false },
        splitLine: { lineStyle: { color: chartColors.grid, type: "dashed" } },
      },
      {
        type: "value",
        name: "latency ms",
        position: "right",
        offset: 0,
        min: 0,
        nameGap: 7,
        nameTextStyle: { ...baseText, align: "right" },
        axisLabel: { ...baseText, fontFamily: MONO, margin: 7 },
        axisLine: { show: false },
        splitLine: { show: false },
      },
      {
        type: "value",
        name: "error %",
        position: "right",
        offset: 64,
        min: 0,
        max: (value: { max: number }) => Math.max(1, Math.ceil(value.max * 2) / 2),
        nameGap: 7,
        nameTextStyle: { ...baseText, align: "right" },
        axisLabel: { ...baseText, fontFamily: MONO, formatter: (value: number) => `${value}%` },
        axisLine: { show: false },
        splitLine: { show: false },
      },
    ],
    dataZoom: [
      { type: "inside", xAxisIndex: 0, filterMode: "none", throttle: 60 },
      {
        type: "slider",
        xAxisIndex: 0,
        height: 18,
        bottom: 8,
        filterMode: "none",
        borderColor: "#4b5d78",
        backgroundColor: "#0d131d",
        fillerColor: "rgba(240,160,60,0.28)",
        handleStyle: {
          color: chartColors.text,
          borderColor: "#f0a03c",
          borderWidth: 2,
          shadowBlur: 6,
          shadowColor: "rgba(240,160,60,0.45)",
        },
        moveHandleStyle: { color: "#c3cfdf" },
        textStyle: { ...baseText, fontSize: 10, color: "#cbd5e1" },
        dataBackground: { lineStyle: { color: "#4b5d78" }, areaStyle: { color: "#1a2433" } },
        selectedDataBackground: { lineStyle: { color: chartColors.rps }, areaStyle: { color: "rgba(240,160,60,0.18)" } },
      },
    ],
    series: [
      {
        name: "Requests/s",
        type: "line",
        yAxisIndex: 0,
        data: points.map((point) => point.rps),
        showSymbol: false,
        symbol: "none",
        lineStyle: { width: 2, color: chartColors.rps },
        areaStyle: { color: "rgba(240,160,60,0.06)" },
        emphasis: { focus: "series" },
      },
      {
        name: "VUs",
        type: "line",
        yAxisIndex: 0,
        data: points.map((point) => point.vus),
        showSymbol: false,
        symbol: "none",
        lineStyle: { width: 1, color: chartColors.vus, type: "dashed" },
        emphasis: { focus: "series" },
      },
      {
        name: "p95",
        type: "line",
        yAxisIndex: 1,
        data: points.map((point) => point.p95),
        showSymbol: false,
        symbol: "none",
        connectNulls: false,
        lineStyle: { width: 1.5, color: chartColors.p95 },
        emphasis: { focus: "series" },
      },
      {
        name: "Error rate",
        type: "line",
        yAxisIndex: 2,
        data: points.map((point) => Number((point.errorRate * 100).toFixed(3))),
        showSymbol: false,
        symbol: "none",
        lineStyle: { width: 1.5, color: chartColors.error },
        areaStyle: { color: "rgba(248,113,113,0.05)" },
        emphasis: { focus: "series" },
      },
    ],
  };
}

/** Mirrors @kaiju/histogram: bucket 0 is [0,1]ms, bucket i > 0 covers 2^((i-1)/8)..2^(i/8) ms. */
export function bucketLowerBound(index: number): number {
  return index <= 0 ? 0 : Math.pow(2, (index - 1) / 8);
}

export function histogramPoints(histogram: number[]): Array<{ label: string; count: number; lower: number; upper: number }> {
  let first = -1;
  let last = -1;
  for (let index = 0; index < histogram.length; index += 1) {
    if ((histogram[index] ?? 0) > 0) {
      if (first === -1) first = index;
      last = index;
    }
  }
  const from = first === -1 ? 0 : Math.max(0, first - 1);
  const to = first === -1 ? 0 : Math.min(histogram.length - 1, last + 1);
  const points = [];
  for (let index = from; index <= to; index += 1) {
    const lower = bucketLowerBound(index);
    const upper = index <= 0 ? 1 : Math.pow(2, index / 8);
    points.push({
      label: formatMs(lower, lower < 10 ? 1 : 0),
      count: histogram[index] ?? 0,
      lower,
      upper,
    });
  }
  return points;
}

export function buildHistogramOption(histogram: number[]): EChartsCoreOption {
  const points = histogramPoints(histogram);
  const max = Math.max(1, ...points.map((point) => point.count));
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { fontFamily: FONT },
    grid: { left: 48, right: 14, top: 14, bottom: 28 },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "shadow", shadowStyle: { color: "rgba(240,160,60,0.06)" } },
      backgroundColor: "#0d131d",
      borderColor: "#2b3a50",
      textStyle: { color: "#e6edf7", fontFamily: MONO, fontSize: 11 },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const index = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0;
        const point = points[index];
        if (!point) return "";
        return `${formatMs(point.lower, 1)} – ${formatMs(point.upper, 1)}<br/><b>${point.count.toLocaleString()}</b> requests`;
      },
    },
    xAxis: {
      type: "category",
      data: points.map((point) => point.label),
      axisLine: { lineStyle: { color: chartColors.grid } },
      axisTick: { show: false },
      axisLabel: { ...baseText, fontFamily: MONO, hideOverlap: true, interval: Math.max(0, Math.ceil(points.length / 10) - 1) },
    },
    yAxis: {
      type: "value",
      max,
      splitNumber: 3,
      axisLabel: { ...baseText, fontFamily: MONO },
      axisLine: { show: false },
      splitLine: { lineStyle: { color: chartColors.grid, type: "dashed" } },
    },
    series: [
      {
        name: "requests",
        type: "bar",
        data: points.map((point) => point.count),
        barWidth: "86%",
        itemStyle: { color: chartColors.rps, borderRadius: [1, 1, 0, 0] },
        emphasis: { itemStyle: { color: "#ffb454" } },
      },
    ],
  };
}

export function buildCampaignCapacityOption(campaign: {
  capacity: { points: Array<{ vus: number | null; rps: number | null; achievedRps: number; p95: number | null; errorRate: number; verdict: string }>; maxSustainableRps: number | null; kneeRps: number | null };
  name: string;
}): EChartsCoreOption {
  const points = campaign.capacity.points
    .filter((point) => point.p95 !== null)
    .map((point) => ({
      value: [point.achievedRps, point.p95 as number],
      name: `${point.vus === null ? "VU —" : `VU ${point.vus}`} · ${point.rps === null ? "RPS —" : `RPS ${point.rps}`}`,
      verdict: point.verdict,
      errorRate: point.errorRate,
      itemStyle: {
        color: point.verdict === "pass" ? chartColors.p95 : point.verdict === "fail" ? chartColors.error : "#fbbf24",
      },
    }))
    .sort((a, b) => a.value[0] - b.value[0]);

  const marks: Array<{ xAxis: number; label: { formatter: string } }> = [];
  if (campaign.capacity.maxSustainableRps !== null) {
    marks.push({
      xAxis: campaign.capacity.maxSustainableRps,
      label: { formatter: `max sustainable ${campaign.capacity.maxSustainableRps.toFixed(1)}/s` },
    });
  }
  if (campaign.capacity.kneeRps !== null && campaign.capacity.kneeRps !== campaign.capacity.maxSustainableRps) {
    marks.push({
      xAxis: campaign.capacity.kneeRps,
      label: { formatter: `knee ${campaign.capacity.kneeRps.toFixed(1)}/s` },
    });
  }

  const verdicts = ["pass", "fail", "inconclusive"] as const;
  const verdictColors = { pass: chartColors.p95, fail: chartColors.error, inconclusive: "#fbbf24" };

  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { fontFamily: FONT },
    legend: {
      top: 0,
      left: 0,
      itemWidth: 10,
      itemHeight: 6,
      textStyle: { ...baseText, fontSize: 10 },
      data: ["pass", "fail", "inconclusive"],
    },
    grid: { left: 56, right: 24, top: 36, bottom: 42 },
    tooltip: {
      trigger: "item",
      backgroundColor: "#0d131d",
      borderColor: "#2b3a50",
      textStyle: { color: "#e6edf7", fontFamily: MONO, fontSize: 11 },
      formatter: (params: unknown) => {
        const item = params as { data?: { name?: string; value?: number[]; verdict?: string; errorRate?: number } };
        const data = item.data;
        if (!data?.value) return "";
        return [
          `<div style="color:#8393a8">${data.name ?? ""}</div>`,
          `<div>achieved <b>${data.value[0].toFixed(2)}/s</b></div>`,
          `<div>p95 <b>${formatMs(data.value[1])}</b></div>`,
          `<div>error <b>${formatPercent(data.errorRate ?? 0)}</b> · ${data.verdict ?? "—"}</div>`,
        ].join("");
      },
    },
    xAxis: {
      type: "value",
      name: "achieved req/s",
      nameTextStyle: { ...baseText, fontSize: 10 },
      axisLabel: { ...baseText, fontFamily: MONO },
      axisLine: { lineStyle: { color: chartColors.grid } },
      splitLine: { lineStyle: { color: chartColors.grid, type: "dashed" } },
    },
    yAxis: {
      type: "value",
      name: "p95 ms",
      nameTextStyle: { ...baseText, fontSize: 10 },
      axisLabel: { ...baseText, fontFamily: MONO },
      axisLine: { show: false },
      splitLine: { lineStyle: { color: chartColors.grid, type: "dashed" } },
    },
    series: [
      {
        name: "capacity",
        type: "line",
        data: points.map((point) => point.value),
        showSymbol: false,
        lineStyle: { color: "#42536b", width: 1, type: "dashed" },
        emphasis: { disabled: true },
        tooltip: { show: false },
      },
      ...verdicts.map((verdict) => ({
        name: verdict,
        type: "scatter",
        data: points.filter((point) => point.verdict === verdict),
        symbolSize: 9,
        emphasis: { scale: 1.5 },
        itemStyle: { color: verdictColors[verdict] },
        markLine: verdict === "pass" && marks.length > 0
          ? {
              silent: true,
              symbol: "none",
              lineStyle: { color: "#8b9bb3", type: "dashed", width: 1 },
              label: { color: "#a9b7ca", fontSize: 9, fontFamily: MONO },
              data: marks,
            }
          : undefined,
      })),
    ],
  };
}

/** Dedicated Throughput (RPS) + Virtual Users (VUs) diagram for running & completed runs. */
export function buildThroughputVuOption(points: TimelinePoint[]): EChartsCoreOption {
  const labels = points.map((point) => formatTime(point.ts));
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { fontFamily: FONT },
    legend: {
      top: 0,
      left: 0,
      itemWidth: 14,
      itemHeight: 3,
      textStyle: { ...baseText, fontSize: 11 },
      data: ["Requests/s", "Active VUs"],
    },
    grid: { left: 52, right: 52, top: 38, bottom: 52, containLabel: false },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross", lineStyle: { color: "#3b4a61" } },
      backgroundColor: "#0d131d",
      borderColor: "#2b3a50",
      textStyle: { color: "#e6edf7", fontFamily: MONO, fontSize: 11 },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const index = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0;
        const point = points[index];
        if (!point) return "";
        return [
          `<div style="color:#8393a8;margin-bottom:4px">${formatTime(point.ts)}</div>`,
          `<div>rps&nbsp;&nbsp;<b style="color:${chartColors.rps}">${point.rps.toFixed(2)}</b> req/s</div>`,
          `<div>vus&nbsp;&nbsp;<b style="color:${chartColors.vus}">${point.vus}</b></div>`,
          `<div>requests&nbsp;&nbsp;<b>${point.requests.toLocaleString()}</b></div>`,
        ].join("");
      },
    },
    xAxis: {
      type: "category",
      data: labels,
      boundaryGap: false,
      axisLine: { lineStyle: { color: chartColors.grid } },
      axisTick: { show: false },
      axisLabel: { ...baseText, hideOverlap: true, fontFamily: MONO },
    },
    yAxis: [
      {
        type: "value",
        name: "req/s",
        min: 0,
        nameTextStyle: { ...baseText, align: "left" },
        axisLabel: { ...baseText, fontFamily: MONO },
        splitLine: { lineStyle: { color: chartColors.grid, type: "dashed" } },
      },
      {
        type: "value",
        name: "VUs",
        position: "right",
        min: 0,
        nameTextStyle: { ...baseText, align: "right" },
        axisLabel: { ...baseText, fontFamily: MONO },
        splitLine: { show: false },
      },
    ],
    dataZoom: [
      { type: "inside", xAxisIndex: 0, filterMode: "none", throttle: 60 },
      {
        type: "slider",
        xAxisIndex: 0,
        height: 16,
        bottom: 6,
        filterMode: "none",
        borderColor: "#4b5d78",
        backgroundColor: "#0d131d",
        fillerColor: "rgba(240,160,60,0.25)",
        textStyle: { ...baseText, fontSize: 10, color: "#cbd5e1" },
      },
    ],
    series: [
      {
        name: "Requests/s",
        type: "line",
        yAxisIndex: 0,
        data: points.map((p) => Number(p.rps.toFixed(2))),
        showSymbol: false,
        smooth: 0.15,
        lineStyle: { color: chartColors.rps, width: 2 },
        itemStyle: { color: chartColors.rps },
        areaStyle: { color: "rgba(240,160,60,0.12)" },
      },
      {
        name: "Active VUs",
        type: "line",
        yAxisIndex: 1,
        step: "end",
        data: points.map((p) => p.vus),
        showSymbol: false,
        lineStyle: { color: chartColors.vus, width: 2 },
        itemStyle: { color: chartColors.vus },
      },
    ],
  };
}

/** Dedicated Errors, Timeouts & Error Rate (%) diagram. */
export function buildErrorsOption(points: TimelinePoint[]): EChartsCoreOption {
  const labels = points.map((point) => formatTime(point.ts));
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { fontFamily: FONT },
    legend: {
      top: 0,
      left: 0,
      itemWidth: 14,
      itemHeight: 3,
      textStyle: { ...baseText, fontSize: 11 },
      data: ["Error rate %", "Failures", "Timeouts", "Dropped"],
    },
    grid: { left: 52, right: 52, top: 38, bottom: 26, containLabel: false },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross", lineStyle: { color: "#3b4a61" } },
      backgroundColor: "#0d131d",
      borderColor: "#2b3a50",
      textStyle: { color: "#e6edf7", fontFamily: MONO, fontSize: 11 },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const index = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0;
        const point = points[index];
        if (!point) return "";
        return [
          `<div style="color:#8393a8;margin-bottom:4px">${formatTime(point.ts)}</div>`,
          `<div>error rate&nbsp;<b style="color:${chartColors.error}">${formatPercent(point.errorRate)}</b></div>`,
          `<div>failures&nbsp;<b>${point.failures}</b> · timeouts&nbsp;<b>${point.timeouts}</b> · dropped&nbsp;<b>${point.dropped}</b></div>`,
        ].join("");
      },
    },
    xAxis: {
      type: "category",
      data: labels,
      axisLine: { lineStyle: { color: chartColors.grid } },
      axisTick: { show: false },
      axisLabel: { ...baseText, hideOverlap: true, fontFamily: MONO },
    },
    yAxis: [
      {
        type: "value",
        name: "error %",
        min: 0,
        max: (value: { max: number }) => Math.max(1, Math.ceil(value.max * 2) / 2),
        nameTextStyle: { ...baseText, align: "left" },
        axisLabel: { ...baseText, fontFamily: MONO, formatter: (v: number) => `${v}%` },
        splitLine: { lineStyle: { color: chartColors.grid, type: "dashed" } },
      },
      {
        type: "value",
        name: "count",
        position: "right",
        min: 0,
        minInterval: 1,
        nameTextStyle: { ...baseText, align: "right" },
        axisLabel: { ...baseText, fontFamily: MONO },
        splitLine: { show: false },
      },
    ],
    series: [
      {
        name: "Failures",
        type: "bar",
        yAxisIndex: 1,
        stack: "err",
        data: points.map((p) => p.failures),
        itemStyle: { color: "rgba(248,113,113,0.75)" },
      },
      {
        name: "Timeouts",
        type: "bar",
        yAxisIndex: 1,
        stack: "err",
        data: points.map((p) => p.timeouts),
        itemStyle: { color: "rgba(251,191,36,0.75)" },
      },
      {
        name: "Dropped",
        type: "bar",
        yAxisIndex: 1,
        stack: "err",
        data: points.map((p) => p.dropped),
        itemStyle: { color: "rgba(167,139,250,0.75)" },
      },
      {
        name: "Error rate %",
        type: "line",
        yAxisIndex: 0,
        data: points.map((p) => Number((p.errorRate * 100).toFixed(3))),
        showSymbol: false,
        lineStyle: { color: chartColors.error, width: 2 },
        itemStyle: { color: chartColors.error },
      },
    ],
  };
}

/** Dedicated Latency Percentiles (p50, p95, p99) diagram. */
export function buildLatencyTimelineOption(points: TimelinePoint[]): EChartsCoreOption {
  const labels = points.map((point) => formatTime(point.ts));
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { fontFamily: FONT },
    legend: {
      top: 0,
      left: 0,
      itemWidth: 14,
      itemHeight: 3,
      textStyle: { ...baseText, fontSize: 11 },
      data: ["p50", "p95", "p99"],
    },
    grid: { left: 52, right: 16, top: 38, bottom: 26, containLabel: false },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross", lineStyle: { color: "#3b4a61" } },
      backgroundColor: "#0d131d",
      borderColor: "#2b3a50",
      textStyle: { color: "#e6edf7", fontFamily: MONO, fontSize: 11 },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const index = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0;
        const point = points[index];
        if (!point) return "";
        return [
          `<div style="color:#8393a8;margin-bottom:4px">${formatTime(point.ts)}</div>`,
          `<div>p50&nbsp;<b>${formatMs(point.p50)}</b> · p95&nbsp;<b style="color:${chartColors.p95}">${formatMs(point.p95)}</b> · p99&nbsp;<b style="color:${chartColors.rps}">${formatMs(point.p99)}</b></div>`,
        ].join("");
      },
    },
    xAxis: {
      type: "category",
      data: labels,
      boundaryGap: false,
      axisLine: { lineStyle: { color: chartColors.grid } },
      axisTick: { show: false },
      axisLabel: { ...baseText, hideOverlap: true, fontFamily: MONO },
    },
    yAxis: {
      type: "value",
      name: "ms",
      min: 0,
      nameTextStyle: { ...baseText, align: "left" },
      axisLabel: { ...baseText, fontFamily: MONO },
      splitLine: { lineStyle: { color: chartColors.grid, type: "dashed" } },
    },
    series: [
      {
        name: "p50",
        type: "line",
        data: points.map((p) => (p.p50 !== null ? Number(p.p50.toFixed(2)) : null)),
        showSymbol: false,
        lineStyle: { color: chartColors.vus, width: 1.5 },
        itemStyle: { color: chartColors.vus },
      },
      {
        name: "p95",
        type: "line",
        data: points.map((p) => (p.p95 !== null ? Number(p.p95.toFixed(2)) : null)),
        showSymbol: false,
        lineStyle: { color: chartColors.p95, width: 2 },
        itemStyle: { color: chartColors.p95 },
      },
      {
        name: "p99",
        type: "line",
        data: points.map((p) => (p.p99 !== null ? Number(p.p99.toFixed(2)) : null)),
        showSymbol: false,
        lineStyle: { color: chartColors.rps, width: 1.5, type: "dashed" },
        itemStyle: { color: chartColors.rps },
      },
    ],
  };
}

/** Agent CPU (%) & Memory (MB) diagram for all agents executing a run. */
export function buildAgentResourcesOption(
  samples: Array<{ ts: string; agentId?: string | null; cpuPercent: number | null; memoryBytes: number | null }>,
): EChartsCoreOption {
  const ordered = [...samples].sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  const labels = ordered.map((s) => formatTime(s.ts));
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { fontFamily: FONT },
    legend: {
      top: 0,
      left: 0,
      itemWidth: 14,
      itemHeight: 3,
      textStyle: { ...baseText, fontSize: 11 },
      data: ["CPU %", "Memory MB"],
    },
    grid: { left: 48, right: 56, top: 38, bottom: 26, containLabel: false },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "cross", lineStyle: { color: "#3b4a61" } },
      backgroundColor: "#0d131d",
      borderColor: "#2b3a50",
      textStyle: { color: "#e6edf7", fontFamily: MONO, fontSize: 11 },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        const index = (list[0] as { dataIndex?: number } | undefined)?.dataIndex ?? 0;
        const s = ordered[index];
        if (!s) return "";
        const memMb = s.memoryBytes !== null ? (s.memoryBytes / (1024 * 1024)).toFixed(1) : "—";
        const cpu = s.cpuPercent !== null ? `${s.cpuPercent.toFixed(1)}%` : "—";
        return [
          `<div style="color:#8393a8;margin-bottom:4px">${formatTime(s.ts)}</div>`,
          `<div>CPU&nbsp;<b style="color:${chartColors.vus}">${cpu}</b> · Memory&nbsp;<b style="color:${chartColors.p95}">${memMb} MB</b></div>`,
        ].join("");
      },
    },
    xAxis: {
      type: "category",
      data: labels,
      boundaryGap: false,
      axisLine: { lineStyle: { color: chartColors.grid } },
      axisTick: { show: false },
      axisLabel: { ...baseText, hideOverlap: true, fontFamily: MONO },
    },
    yAxis: [
      {
        type: "value",
        name: "CPU %",
        min: 0,
        max: 100,
        nameTextStyle: { ...baseText, align: "left" },
        axisLabel: { ...baseText, fontFamily: MONO, formatter: (v: number) => `${v}%` },
        splitLine: { lineStyle: { color: chartColors.grid, type: "dashed" } },
      },
      {
        type: "value",
        name: "MB",
        position: "right",
        min: 0,
        nameTextStyle: { ...baseText, align: "right" },
        axisLabel: { ...baseText, fontFamily: MONO },
        splitLine: { show: false },
      },
    ],
    series: [
      {
        name: "CPU %",
        type: "line",
        yAxisIndex: 0,
        data: ordered.map((s) => (s.cpuPercent !== null ? Number(s.cpuPercent.toFixed(1)) : null)),
        showSymbol: false,
        lineStyle: { color: chartColors.vus, width: 2 },
        itemStyle: { color: chartColors.vus },
        areaStyle: { color: "rgba(76,201,240,0.12)" },
      },
      {
        name: "Memory MB",
        type: "line",
        yAxisIndex: 1,
        data: ordered.map((s) => (s.memoryBytes !== null ? Number((s.memoryBytes / (1024 * 1024)).toFixed(1)) : null)),
        showSymbol: false,
        lineStyle: { color: chartColors.p95, width: 2 },
        itemStyle: { color: chartColors.p95 },
      },
    ],
  };
}
