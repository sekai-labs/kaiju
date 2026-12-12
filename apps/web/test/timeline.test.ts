import { describe, expect, it } from "vitest";
import type { ErrorSample, StepRow, TimelinePoint } from "../src/shared/api/types";
import { buildTimelineOption } from "../src/shared/lib/charts";
import { countRangeErrors, filterStepsByRange, selectTimelineRange } from "../src/features/runs/services/timeline";

function point(index: number): TimelinePoint {
  return {
    ts: new Date(Date.UTC(2026, 0, 1, 12, 0, index)).toISOString(),
    requests: 100,
    rps: 20,
    failures: 1,
    errorRate: 0.01,
    timeouts: 0,
    p50: 100,
    p95: 200,
    p99: 300,
    vus: 10,
    dropped: 0,
  };
}

function step(stepId: string): StepRow {
  return {
    stepId,
    scope: "step",
    groupId: "g",
    requests: 100,
    failures: 1,
    timeouts: 0,
    dropped: 0,
    iterations: 50,
    vus: 10,
    errorRate: 0.01,
    timeoutRate: 0,
    rps: 10,
    durationSeconds: 10,
    p50: 100,
    p90: 150,
    p95: 200,
    p99: 300,
    avg: 120,
    min: 10,
    max: 400,
    histogram: [0, 1],
    timing: { blocked: 1, connecting: 1, tls: 0, sending: 1, waiting: 1, receiving: 1 },
    responseBytes: 100,
    responseSizeAvg: 1,
    status: { "200": { count: 99, category: "2xx" } },
    clipped: false,
  };
}

const items = Array.from({ length: 5 }, (_, index) => point(index));

describe("selectTimelineRange", () => {
  it("marks the full window", () => {
    const range = selectTimelineRange(items, 0, 100);
    expect(range.startIndex).toBe(0);
    expect(range.endIndex).toBe(4);
    expect(range.points).toHaveLength(5);
    expect(range.full).toBe(true);
    expect(range.from).toBe(items[0].ts);
    expect(range.to).toBe(items[4].ts);
  });

  it("maps percentages to inclusive indices", () => {
    const range = selectTimelineRange(items, 50, 100);
    expect(range.startIndex).toBe(2);
    expect(range.endIndex).toBe(4);
    expect(range.points.map((entry) => entry.ts)).toEqual(items.slice(2).map((entry) => entry.ts));
    expect(range.full).toBe(false);
  });

  it("swaps reversed percentages and clamps out-of-range input", () => {
    const range = selectTimelineRange(items, 120, -20);
    expect(range.startPercent).toBe(0);
    expect(range.endPercent).toBe(100);
    expect(range.points).toHaveLength(5);
  });

  it("handles an empty timeline", () => {
    const range = selectTimelineRange([], 10, 90);
    expect(range.points).toEqual([]);
    expect(range.from).toBeNull();
    expect(range.endIndex).toBe(-1);
    expect(range.full).toBe(true);
  });
});

describe("filterStepsByRange", () => {
  const steps = [step("a"), step("b")];
  const errors: ErrorSample[] = [
    {
      ts: items[1].ts,
      stepId: "a",
      groupId: "g",
      status: 500,
      category: "5xx",
      errorCode: null,
      method: "GET",
      endpoint: "GET /a",
      snippet: "boom",
    },
    {
      ts: items[4].ts,
      stepId: "b",
      groupId: "g",
      status: 500,
      category: "5xx",
      errorCode: null,
      method: "GET",
      endpoint: "GET /b",
      snippet: "boom",
    },
  ];

  it("returns every step for the full range", () => {
    expect(filterStepsByRange(steps, errors, selectTimelineRange(items, 0, 100))).toHaveLength(2);
  });

  it("keeps only steps with errors inside the selected window", () => {
    const filtered = filterStepsByRange(steps, errors, selectTimelineRange(items, 50, 100));
    expect(filtered.map((entry) => entry.stepId)).toEqual(["b"]);
    expect(filterStepsByRange(steps, [], selectTimelineRange(items, 50, 100))).toEqual([]);
  });

  it("counts error samples inclusively", () => {
    const range = selectTimelineRange(items, 0, 25);
    expect(range.from).toBe(items[0].ts);
    expect(range.to).toBe(items[1].ts);
    expect(countRangeErrors(errors, range)).toBe(1);
  });
});

describe("buildTimelineOption axis layout", () => {
  const option = buildTimelineOption(items) as {
    grid: { right: number };
    dataZoom: Array<{
      type: string;
      filterMode?: string;
      fillerColor?: string;
      handleStyle?: { borderWidth?: number };
      selectedDataBackground?: { areaStyle?: { color?: string } };
    }>;
    yAxis: Array<{ position?: string; offset?: number; name?: string }>;
  };

  it("keeps latency and error-rate axes on the right with separated offsets", () => {
    expect(option.yAxis[1]).toMatchObject({ position: "right", name: "latency ms" });
    expect(option.yAxis[2]).toMatchObject({ position: "right", name: "error %" });
    const latencyOffset = option.yAxis[1].offset ?? 0;
    const errorOffset = option.yAxis[2].offset ?? 0;
    expect(errorOffset - latencyOffset).toBeGreaterThanOrEqual(56);
    expect(option.grid.right).toBeGreaterThanOrEqual(errorOffset + 60);
  });

  it("keeps the range slider range-preserving and readable", () => {
    const slider = option.dataZoom.find((zoom) => zoom.type === "slider");
    expect(slider).toBeDefined();
    expect(slider?.filterMode).toBe("none");
    expect(slider?.fillerColor).toBe("rgba(240,160,60,0.28)");
    expect(slider?.handleStyle?.borderWidth).toBeGreaterThanOrEqual(2);
    expect(slider?.selectedDataBackground?.areaStyle?.color).toBe("rgba(240,160,60,0.18)");
  });
});
