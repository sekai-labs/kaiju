import { afterAll, beforeAll, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addValue, createBuckets, percentile } from "@kaiju/histogram";
import type { RunSummary, ScopeSummary, SloResult, Verdict } from "@kaiju/runner";
import {
  buildClassicWorkbook,
  buildCsv,
  buildJson,
  buildWorkbook,
  observedRpm,
  targetRpsLabel,
  type ExportRunData,
  type TimelinePoint,
} from "../src/index.js";

const SECRET_TOKEN = "sk_live_SECRETVALUE123456";
const SECRET_SNIPPET = "Authorization: Bearer sk_live_ABC123456789 password=hunter2";

interface RunConfig {
  index: number;
  label: string;
  stepIds: string[];
}

function makeScope(
  scope: ScopeSummary["scope"],
  seed: number,
  requests: number,
  failures: number,
  latencyBase: number,
): ScopeSummary {
  const buckets = createBuckets();
  const samples = 400;
  for (let i = 0; i < samples; i += 1) {
    const factor = 0.4 + (((i * 37 + seed * 11) % 100) / 100) * 0.9;
    addValue(buckets, latencyBase * factor);
  }
  const p50 = percentile(buckets, 0.5);
  const p90 = percentile(buckets, 0.9);
  const p95 = percentile(buckets, 0.95);
  const p99 = percentile(buckets, 0.99);
  const durationSeconds = 30;
  return {
    scope,
    groupId: scope === "group" ? "browse" : null,
    stepId: scope === "step" ? `step-${seed}` : null,
    requests,
    failures,
    timeouts: Math.floor(failures / 3),
    dropped: scope === "run" ? 12 + seed : 0,
    iterations: Math.floor(requests / 2),
    vus: 10 + seed,
    errorRate: requests > 0 ? failures / requests : 0,
    timeoutRate: requests > 0 ? Math.floor(failures / 3) / requests : 0,
    rps: requests / durationSeconds,
    durationSeconds,
    p50,
    p90,
    p95,
    p99,
    avg: latencyBase * 0.75,
    min: latencyBase * 0.3,
    max: latencyBase * 1.8,
    histogram: buckets,
    timing: {
      blocked: 1.2,
      connecting: 2.4,
      tls: 3.1,
      sending: 0.4,
      waiting: latencyBase * 0.5,
      receiving: latencyBase * 0.2,
    },
    requestBytes: requests * 64,
    requestSizeAvg: 64,
    responseBytes: requests * 512,
    responseSizeAvg: 512,
    status: {
      "200": { count: Math.max(0, requests - failures), category: "ok" },
      "500": { count: failures, category: "server_error" },
    },
    clipped: false,
  };
}

function makeRun(config: RunConfig): ExportRunData {
  const { index, label, stepIds } = config;
  const steps: Record<string, ScopeSummary> = {};
  let requestTotal = 0;
  let failureTotal = 0;
  stepIds.forEach((stepId, stepIndex) => {
    const requests = 1200 + stepIndex * 37;
    const failures = stepIndex === 0 ? 40 + index * 5 : stepIndex % 3;
    requestTotal += requests;
    failureTotal += failures;
    const step = makeScope("step", stepIndex + index * 10, requests, failures, 120 + stepIndex * 8 + index * 25);
    step.stepId = stepId;
    steps[stepId] = step;
  });

  const overall = makeScope("run", index, requestTotal, failureTotal, 145 + index * 30);
  const groups = { browse: makeScope("group", index * 3, Math.floor(requestTotal / 2), Math.floor(failureTotal / 2), 160 + index * 20) };

  const firstStep = stepIds[0];
  const firstStepSummary = steps[firstStep];
  const slos: SloResult[] = [
    {
      id: "p95-fast",
      metric: "p95",
      op: "<",
      target: 2000,
      actual: overall.p95,
      passed: (overall.p95 ?? 0) < 2000,
      scope: "run",
      description: "p95 under 2s",
    },
    {
      id: "few-errors",
      metric: "errorRate",
      op: "<",
      target: 0.02,
      actual: overall.errorRate,
      passed: overall.errorRate < 0.02,
      scope: "run",
    },
    {
      id: "step-p95",
      metric: "p95",
      op: "<",
      target: 100,
      actual: firstStepSummary.p95,
      passed: false,
      scope: `step:${firstStep}`,
      note: "step p95 exceeds budget",
    },
  ];
  const verdict: Verdict = {
    status: slos.every((slo) => slo.passed) ? "pass" : "fail",
    reasons: slos.filter((slo) => !slo.passed).map((slo) => `${slo.id} not met`),
    slos,
  };

  const summary: RunSummary = {
    runId: `run-${index + 1}`,
    planName: "Sample API campaign",
    durationSeconds: 30,
    overall,
    groups,
    steps,
    verdict,
    generatorLimited: false,
    generatorEvidence: [],
    requestTimeoutMs: 10_000,
    computedAt: "2026-01-01T00:05:00.000Z",
  };

  const timeline: TimelinePoint[] = Array.from({ length: 8 }, (_, pointIndex) => {
    const p95 = 140 + pointIndex * 9 + index * 20;
    return {
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, pointIndex * 5)).toISOString(),
      requests: 1200 + pointIndex * 50,
      rps: 20 + pointIndex,
      failures: 2 + pointIndex,
      errorRate: (2 + pointIndex) / (1200 + pointIndex * 50),
      timeouts: pointIndex % 3,
      p50: p95 * 0.6,
      p95,
      p99: p95 * 1.2,
      vus: 10 + index * 5,
      dropped: pointIndex,
    };
  });

  const planSteps = Object.fromEntries(
    stepIds.map((stepId) => [
      stepId,
      {
        method: stepId === "create-order" ? "POST" : "GET",
        path: stepId === "check-health" ? "/health" : `/api/${stepId}`,
        name: stepId.replace(/-/g, " "),
        group: "browse",
      },
    ]),
  );

  return {
    run: {
      id: `run-${index + 1}`,
      planName: "Sample API campaign",
      environmentName: `env-${index + 1}`,
      buildSha: `abc123${index}`,
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:00:30.000Z",
      timeoutSeconds: 120,
      warmupSeconds: 10,
      droppedIterations: 12 + index,
      mode: "campaign",
      cell: { stage: label, vus: 5 + index * 5, targetRps: 20 + index * 20, token: SECRET_TOKEN },
      targetRps: 20 + index * 20,
      rateControlled: true,
      k6Version: "2.4.0",
      generatorLimited: false,
      status: "completed",
      verdict: verdict.status,
    },
    summary,
    timeline,
    errors: [
      {
        ts: "2026-01-01T00:00:12.000Z",
        stepId: firstStep,
        groupId: "browse",
        status: 500,
        category: "server_error",
        errorCode: "E500",
        method: "GET",
        endpoint: `/products?token=${SECRET_TOKEN}`,
        snippet: SECRET_SNIPPET,
      },
      {
        ts: "2026-01-01T00:00:17.000Z",
        stepId: stepIds[1] ?? firstStep,
        groupId: "browse",
        status: 0,
        category: "network",
        errorCode: "ETIMEDOUT",
        method: "GET",
        endpoint: "/products",
        snippet: `timeout api_key=${SECRET_TOKEN}`,
      },
    ],
    target: "http://localhost:4100",
    planSteps,
  };
}

function makeRuns(stepCount: number): ExportRunData[] {
  const labels = ["Stage A", "Stage B", "Stage C"];
  return labels.map((label, index) => {
    const stepIds =
      stepCount === 4
        ? ["list-products", "get-product", "create-order", "check-health"]
        : Array.from({ length: stepCount }, (_, stepIndex) => `endpoint-${String(stepIndex + 1).padStart(2, "0")}`);
    return makeRun({ index, label, stepIds });
  });
}

async function readBack(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  return workbook;
}

function cellText(worksheet: ExcelJS.Worksheet, row: number, column: number): string {
  return String(worksheet.getCell(row, column).value ?? "");
}

function findRow(worksheet: ExcelJS.Worksheet, column: number, text: string): number {
  const rows = worksheet.rowCount;
  for (let row = 1; row <= rows; row += 1) {
    if (cellText(worksheet, row, column) === text) return row;
  }
  return -1;
}

describe("rate helpers", () => {
  it("computes observed RPM from requests and duration", () => {
    expect(observedRpm(1200, 30)).toBe(2400);
    expect(observedRpm(0, 30)).toBe(0);
    expect(observedRpm(100, 0)).toBeNull();
    expect(observedRpm(null, 30)).toBeNull();
    expect(observedRpm(100, Number.NaN)).toBeNull();
  });

  it("labels VU-based plans without an RPS target", () => {
    const [run] = makeRuns(1);
    expect(targetRpsLabel(run)).toBe(20);
    expect(
      targetRpsLabel({ ...run, run: { ...run.run, targetRps: null, rateControlled: false } }),
    ).toBe("VU-based");
  });
});

describe("classic Excel export", () => {
  let dir: string;
  let file: string;
  let buffer: Buffer;
  let runs: ExportRunData[];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "kaiju-export-"));
    file = join(dir, "report.xlsx");
    runs = makeRuns(4);
    buffer = await buildClassicWorkbook(runs);
    await writeFile(file, buffer);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates plan, stage and utility sheets", async () => {
    const workbook = await readBack(buffer);
    const names = workbook.worksheets.map((sheet) => sheet.name);
    expect(names[0]).toBe("Plan comparison");
    expect(names).toContain("Stage A");
    expect(names).toContain("Stage B");
    expect(names).toContain("Stage C");
    expect(names).toContain("Timeline");
    expect(names).toContain("Errors");
    expect(names).toContain("Heatmap");
    expect(names).toContain("SLO verdict");
    expect(names).not.toContain("Raw");
  });

  it("writes the title, plan count and stage summary", async () => {
    const workbook = await readBack(buffer);
    const sheet = workbook.getWorksheet("Plan comparison")!;
    expect(cellText(sheet, 1, 1)).toBe("kaiju report — Plan comparison");
    expect(cellText(sheet, 2, 2)).toBe("http://localhost:4100");
    expect(sheet.getCell(3, 2).value).toBe(3);

    const summaryHeader = findRow(sheet, 1, "Stage / run");
    expect(summaryHeader).toBeGreaterThan(0);
    expect(cellText(sheet, summaryHeader + 1, 1)).toContain("Stage A");
    expect(cellText(sheet, summaryHeader + 1, 11)).toBe("FAIL");
  });

  it("writes numeric KPI values with formats", async () => {
    const workbook = await readBack(buffer);
    const sheet = workbook.getWorksheet("Stage A")!;
    const requestsRow = findRow(sheet, 1, "Requests");
    expect(requestsRow).toBeGreaterThan(0);
    expect(sheet.getCell(requestsRow, 2).value).toBe(runs[0].summary.overall.requests);

    const errorRow = findRow(sheet, 1, "Error rate");
    expect(sheet.getCell(errorRow, 2).numFmt).toBe("0.00%");
    expect(typeof sheet.getCell(errorRow, 2).value).toBe("number");

    const p95Row = findRow(sheet, 1, "p95 latency");
    expect(sheet.getCell(p95Row, 2).numFmt).toBe('0 "ms"');

    const droppedRow = findRow(sheet, 1, "Dropped iterations");
    expect(sheet.getCell(droppedRow, 2).value).toBe(runs[0].run.droppedIterations);
  });

  it("writes endpoint performance rows and a native chart", async () => {
    const workbook = await readBack(buffer);
    const sheet = workbook.getWorksheet("Stage A")!;
    const header = findRow(sheet, 1, "Step ID");
    expect(header).toBeGreaterThan(0);
    expect(cellText(sheet, header + 1, 1)).toBe("check-health");
    expect(typeof sheet.getCell(header + 1, 7).value).toBe("number");
    expect(sheet.getCell(header + 1, 7).numFmt).toBe('0 "ms"');
    expect(sheet.getCell(header + 1, 4).numFmt).toBe("0.00%");
    const failingRow = findRow(sheet, 1, "list-products");
    expect(failingRow).toBeGreaterThan(0);
    expect(cellText(sheet, failingRow, 11)).toBe("FAIL");

    const zip = await JSZip.loadAsync(buffer);
    expect(zip.file("xl/charts/chart1.xml")).toBeTruthy();
    const chart = await zip.file("xl/charts/chart1.xml")!.async("string");
    expect(chart).toContain("barChart");
    expect(chart).toContain("p95");
    const stageIndex = workbook.worksheets.findIndex((ws) => ws.name === "Stage A") + 1;
    const rels = await zip.file(`xl/worksheets/_rels/sheet${stageIndex}.xml.rels`)!.async("string");
    expect(rels).toContain("drawing");
    const sheetXml = await zip.file(`xl/worksheets/sheet${stageIndex}.xml`)!.async("string");
    expect(sheetXml).toContain("<drawing");
  });

  it("writes one SLO row per SLO with pass/fail", async () => {
    const workbook = await readBack(buffer);
    const sheet = workbook.getWorksheet("SLO verdict")!;
    const header = findRow(sheet, 2, "SLO ID");
    expect(header).toBe(2);
    expect(cellText(sheet, 3, 2)).toBe("p95-fast");
    const passed = cellText(sheet, 3, 7);
    expect(["PASS", "FAIL"]).toContain(passed);
    const totalRows = sheet.rowCount - 2;
    expect(totalRows).toBe(runs.length * runs[0].summary.verdict.slos.length);
  });

  it("contains no secret-looking strings", async () => {
    const workbook = await readBack(buffer);
    for (const sheet of workbook.worksheets) {
      sheet.eachRow((row) => {
        row.eachCell((cell) => {
          const text = String(cell.value ?? "");
          expect(text).not.toContain("hunter2");
          expect(text).not.toContain("SECRETVALUE");
          expect(text).not.toContain("sk_live_");
        });
      });
    }
    const zip = await JSZip.loadAsync(buffer);
    const sharedStrings = await zip.file("xl/sharedStrings.xml")!.async("string");
    expect(sharedStrings).not.toContain("SECRETVALUE");
    expect(sharedStrings).not.toContain("hunter2");
  });
});

describe("detailed benchmark Excel export", () => {
  let buffer: Buffer;
  let runs: ExportRunData[];

  beforeAll(async () => {
    runs = makeRuns(4);
    buffer = await buildWorkbook(runs);
  });

  it("writes the plan comparison banner, stage summary and endpoint comparison", async () => {
    const workbook = await readBack(buffer);
    const sheet = workbook.getWorksheet("Plan comparison")!;
    expect(workbook.worksheets[0].name).toBe("Plan comparison");
    expect(workbook.worksheets.map((worksheet) => worksheet.name)).toEqual([
      "Plan comparison",
      "Stage A",
      "Stage B",
      "Stage C",
      "Diagnostics",
      "Timing & Payload",
      "SLO verdict",
      "Errors",
      "Error Reference",
      "Timeline",
    ]);
    expect(cellText(sheet, 1, 1)).toBe("API Benchmark — Rate Plan Comparison");
    expect(cellText(sheet, 2, 1)).toContain("Target: http://localhost:4100");
    expect(cellText(sheet, 2, 1)).toContain("Plans compared: 3");

    const stageSection = findRow(sheet, 1, "STAGE SUMMARY");
    expect(stageSection).toBeGreaterThan(0);
    const stageHeader = stageSection + 1;
    expect([
      "Stage",
      "VUs",
      "Target RPS",
      "Requests",
      "Successes",
      "Failures",
      "Timeouts",
      "Dropped Iterations",
      "Aggregate Observed req/s",
      "Peak p95 ms",
      "Peak p99 ms",
    ]).toEqual(Array.from({ length: 11 }, (_, index) => cellText(sheet, stageHeader, index + 1)));

    const firstStage = stageHeader + 1;
    expect(cellText(sheet, firstStage, 1)).toContain("Stage A");
    expect(sheet.getCell(firstStage, 2).value).toBe(5);
    expect(sheet.getCell(firstStage, 3).value).toBe(20);
    expect(sheet.getCell(firstStage, 4).value).toBe(runs[0].summary.overall.requests);
    expect(sheet.getCell(firstStage, 5).value).toBe(
      runs[0].summary.overall.requests - runs[0].summary.overall.failures,
    );
    expect(sheet.getCell(firstStage, 6).value).toBe(runs[0].summary.overall.failures);
    expect(sheet.getCell(firstStage, 9).value).toBe(runs[0].summary.overall.rps);
    expect(sheet.getCell(firstStage, 9).numFmt).toBe('#,##0.00');

    const endpointSection = findRow(sheet, 1, "ENDPOINT COMPARISON ACROSS STAGES");
    expect(endpointSection).toBe(39);
    const endpointHeader = endpointSection + 1;
    expect([
      "VU",
      "Duration",
      "Target RPS",
      "Method",
      "Endpoint",
      "Description",
      "Requests",
      "Successes",
      "Failures",
      "Failure %",
      "% of Plan Failures",
      "Observed req/s",
      "p50 ms",
      "p95 ms",
      "p99 ms",
      "HTTP status counts",
      "Timeouts",
      "Dropped Iterations",
    ]).toEqual(Array.from({ length: 18 }, (_, index) => cellText(sheet, endpointHeader, index + 1)));
    expect(sheet.autoFilter).toBe(`A${endpointHeader}:R${sheet.rowCount}`);

    const healthRow = findRow(sheet, 5, "/health");
    expect(healthRow).toBeGreaterThan(0);
    expect(sheet.getCell(healthRow, 1).value).toBe(5);
    expect(cellText(sheet, healthRow, 2)).toBe("30s");
    expect(cellText(sheet, healthRow, 4)).toBe("GET");
    expect(cellText(sheet, healthRow, 5)).toBe("/health");
    expect(cellText(sheet, healthRow, 6)).toBe("check health");
    const failingRow = findRow(sheet, 5, "/api/list-products");
    expect(cellText(sheet, failingRow, 16)).toContain('"500":');

    const orderRow = findRow(sheet, 5, "/api/create-order");
    expect(cellText(sheet, orderRow, 4)).toBe("POST");
    expect(sheet.getCell(orderRow, 7).value).toBe(runs[0].summary.steps["create-order"].requests);
  });

  it("writes the run banner, subtitle, metadata and KPI tiles", async () => {
    const workbook = await readBack(buffer);
    const sheet = workbook.getWorksheet("Stage A")!;
    expect(cellText(sheet, 1, 1)).toBe("API Benchmark Plan Report — 5 VUs @ 20 req/s (30s)");
    expect(cellText(sheet, 2, 1)).toContain("Target: http://localhost:4100");
    expect(cellText(sheet, 2, 1)).toContain("Environment: env-1");
    expect(cellText(sheet, 2, 1)).toContain("Build: abc1230");
    expect(cellText(sheet, 2, 1)).toContain("Timeout: 120s");
    expect(cellText(sheet, 2, 1)).toContain(`Dropped iterations (VU saturation): ${runs[0].run.droppedIterations}`);

    expect(cellText(sheet, 3, 1)).toBe("Execution Mode");
    expect(cellText(sheet, 3, 2)).toContain("campaign");
    expect(cellText(sheet, 3, 3)).toBe("Plan VUs");
    expect(sheet.getCell(3, 4).value).toBe(5);
    expect(cellText(sheet, 3, 5)).toBe("Duration");
    expect(cellText(sheet, 3, 6)).toBe("30s");
    expect(cellText(sheet, 3, 7)).toBe("Target RPS");
    expect(sheet.getCell(3, 8).value).toBe(20);
    expect(cellText(sheet, 3, 9)).toBe("Measured (s)");
    expect(sheet.getCell(3, 10).value).toBe(runs[0].summary.overall.durationSeconds);
    expect(cellText(sheet, 3, 11)).toBe("Warm-up (s)");
    expect(sheet.getCell(3, 12).value).toBe(10);
    expect(cellText(sheet, 3, 13)).toBe("Thresholds");
    expect(cellText(sheet, 3, 14)).toContain("p95");

    expect(cellText(sheet, 5, 1)).toBe("KPI SUMMARY");
    expect(cellText(sheet, 6, 1)).toBe("Endpoints Tested");
    expect(sheet.getCell(7, 1).value).toBe(4);
    expect(cellText(sheet, 6, 3)).toBe("Total Requests");
    expect(sheet.getCell(7, 3).value).toBe(runs[0].summary.overall.requests);
    expect(cellText(sheet, 6, 5)).toBe("Successes");
    expect(sheet.getCell(7, 5).value).toBe(
      runs[0].summary.overall.requests - runs[0].summary.overall.failures,
    );
    expect(cellText(sheet, 6, 7)).toBe("Failures");
    expect(sheet.getCell(7, 7).value).toBe(runs[0].summary.overall.failures);
    expect(cellText(sheet, 6, 9)).toBe("Overall Failure %");
    expect(sheet.getCell(7, 9).numFmt).toBe("0.00%");
    expect(cellText(sheet, 6, 11)).toBe("Aggregate Observed req/s");
    expect(cellText(sheet, 6, 13)).toBe("Peak Endpoint p99 (ms)");
  });

  it("matches the sample headers without RPM columns", async () => {
    const workbook = await readBack(buffer);
    const comparison = workbook.getWorksheet("Plan comparison")!;
    const stageHeader = findRow(comparison, 1, "STAGE SUMMARY") + 1;
    expect(cellText(comparison, stageHeader, 9)).toBe("Aggregate Observed req/s");
    expect(cellText(comparison, stageHeader, 10)).toBe("Peak p95 ms");
    expect(cellText(comparison, stageHeader, 11)).toBe("Peak p99 ms");

    const sheet = workbook.getWorksheet("Stage A")!;
    expect(cellText(sheet, 3, 9)).toBe("Measured (s)");
    expect(cellText(sheet, 3, 11)).toBe("Warm-up (s)");
    expect(cellText(sheet, 3, 13)).toBe("Thresholds");
    const header = findRow(sheet, 1, "ENDPOINT PERFORMANCE & FAILURE BREAKDOWN") + 1;
    expect(cellText(sheet, header, 8)).toBe("Observed req/s");
    expect(cellText(sheet, header, 9)).toBe("p50 ms");
  });

  it("excludes 2xx/3xx categories from the failure distribution", async () => {
    const run = makeRun({ index: 0, label: "Success only", stepIds: ["health"] });
    run.summary.overall.failures = 0;
    run.summary.overall.errorRate = 0;
    run.summary.overall.status = { "200": { count: 1200, category: "2xx" } };
    for (const step of Object.values(run.summary.steps)) {
      step.failures = 0;
      step.errorRate = 0;
      step.status = { "200": { count: 1200, category: "2xx" } };
    }
    const workbook = await readBack(await buildWorkbook([run], { template: "benchmark" }));
    const sheet = workbook.getWorksheet("Success only")!;
    const section = findRow(sheet, 1, "FAILURE DISTRIBUTION BY HTTP STATUS / ERROR CATEGORY");
    expect(cellText(sheet, section + 2, 1)).toBe("None");
    expect(cellText(sheet, section + 2, 3)).toBe("No failures (0)");
  });

  it("does not count expected 4xx responses with zero failures", async () => {
    const run = makeRun({ index: 0, label: "Expected 404s", stepIds: ["health"] });
    run.summary.overall.failures = 0;
    run.summary.overall.errorRate = 0;
    run.summary.overall.status = { "404": { count: 1200, category: "4xx" } };
    for (const step of Object.values(run.summary.steps)) {
      step.failures = 0;
      step.errorRate = 0;
      step.status = { "404": { count: 1200, category: "4xx" } };
    }
    const workbook = await readBack(await buildWorkbook([run], { template: "benchmark" }));
    const sheet = workbook.getWorksheet("Expected 404s")!;
    const section = findRow(sheet, 1, "FAILURE DISTRIBUTION BY HTTP STATUS / ERROR CATEGORY");
    expect(cellText(sheet, section + 2, 1)).toBe("None");
    expect(cellText(sheet, section + 2, 3)).toBe("No failures (0)");
    expect(findRow(sheet, 2, "/api/health")).toBeGreaterThan(0);
    const zip = await JSZip.loadAsync(await buildWorkbook([run], { template: "benchmark" }));
    expect(Object.keys(zip.files).filter((name) => /^xl\/charts\/chart\d+\.xml$/.test(name))).toHaveLength(3);
  });

  it("reconciles sampled failure statuses to the endpoint failure total", async () => {
    const run = makeRun({ index: 0, label: "Mixed statuses", stepIds: ["health"] });
    const step = run.summary.steps.health;
    step.requests = 140;
    step.failures = 40;
    step.errorRate = 40 / 140;
    step.status = {
      "401": { count: 100, category: "4xx" },
      "500": { count: 40, category: "5xx" },
    };
    run.summary.overall.requests = 140;
    run.summary.overall.failures = 40;
    run.summary.overall.errorRate = 40 / 140;
    run.summary.overall.status = step.status;
    run.errors = [
      {
        ts: "2026-01-01T00:00:00.000Z",
        stepId: "health",
        groupId: null,
        status: 500,
        category: "5xx",
        errorCode: null,
        method: "GET",
        endpoint: "GET /health",
        snippet: "",
      },
    ];
    const workbook = await readBack(await buildWorkbook([run], { template: "benchmark" }));
    const sheet = workbook.getWorksheet("Mixed statuses")!;
    const section = findRow(sheet, 1, "FAILURE DISTRIBUTION BY HTTP STATUS / ERROR CATEGORY");
    const first = section + 2;
    expect(cellText(sheet, first, 1)).toBe("500");
    expect(sheet.getCell(first, 4).value).toBe(40);
    expect(findRow(sheet, 1, "401")).toBe(-1);
    expect(sheet.getCell(first, 5).value).toBe(1);
  });

  it("keeps zero-status buckets distinct from timeouts", async () => {
    const run = makeRun({ index: 0, label: "Zero status", stepIds: ["health"] });
    const status = {
      "200": { count: 90, category: "ok" },
      timeout: { count: 5, category: "timeout" },
      "0": { count: 5, category: "auth" },
    };
    const step = run.summary.steps.health;
    step.requests = 100;
    step.failures = 10;
    step.errorRate = 10 / 100;
    step.status = status;
    run.summary.overall.requests = 100;
    run.summary.overall.failures = 10;
    run.summary.overall.errorRate = 10 / 100;
    run.summary.overall.status = status;

    const workbook = await readBack(await buildWorkbook([run], { template: "benchmark" }));
    const sheet = workbook.getWorksheet("Zero status")!;
    const row = findRow(sheet, 2, "/api/health");
    const text = cellText(sheet, row, 13);
    expect(text).toContain("timeout: 5 (timeout)");
    expect(text).toContain("0: 5 (auth)");
    expect(text).not.toContain("0: 5 (timeout)");
  });

  it("adds timeouts to readable status text when the status map omits them", async () => {
    const run = makeRun({ index: 0, label: "Timeout fallback", stepIds: ["health"] });
    const status = {
      "200": { count: 90, category: "ok" },
      "500": { count: 5, category: "5xx" },
    };
    const step = run.summary.steps.health;
    step.requests = 100;
    step.failures = 10;
    step.timeouts = 5;
    step.errorRate = 10 / 100;
    step.status = status;
    run.summary.overall.requests = 100;
    run.summary.overall.failures = 10;
    run.summary.overall.timeouts = 5;
    run.summary.overall.errorRate = 10 / 100;
    run.summary.overall.status = status;

    const workbook = await readBack(await buildWorkbook([run], { template: "benchmark" }));
    const sheet = workbook.getWorksheet("Timeout fallback")!;
    const row = findRow(sheet, 2, "/api/health");
    const text = cellText(sheet, row, 13);
    expect(text).toContain("timeout: 5 (timeout)");
    expect(text).toContain("500: 5 (server_error)");
  });

  it("writes failure distribution rows with category fills", async () => {
    const workbook = await readBack(buffer);
    const sheet = workbook.getWorksheet("Stage A")!;
    const section = findRow(sheet, 1, "FAILURE DISTRIBUTION BY HTTP STATUS / ERROR CATEGORY");
    expect(section).toBeGreaterThan(0);
    const header = section + 1;
    expect(cellText(sheet, header, 1)).toBe("Status Code");
    expect(cellText(sheet, header, 2)).toBe("Error Category");
    expect(cellText(sheet, header, 3)).toBe("Category Label");
    expect(cellText(sheet, header, 4)).toBe("Failure Count");
    expect(cellText(sheet, header, 5)).toBe("% of Total Failures");
    expect(cellText(sheet, header, 6)).toBe("Affected Endpoints");

    const first = header + 1;
    expect(cellText(sheet, first, 1)).toBe("500");
    expect(cellText(sheet, first, 2)).toBe("server_error");
    expect(sheet.getCell(first, 4).value).toBe(runs[0].summary.overall.failures);
    expect(sheet.getCell(first, 5).numFmt).toBe("0.00%");
    expect(sheet.getCell(first, 6).value).toBeGreaterThan(0);
    const totalRow = findRow(sheet, 1, "Total Failures");
    expect(sheet.getCell(totalRow, 4).value).toBe(runs[0].summary.overall.failures);
    expect(sheet.getCell(first, 2).fill).toMatchObject({
      type: "pattern",
      fgColor: { argb: "FFFEE2E2" },
    });
  });

  it("writes endpoint performance rows with metadata, failures and filters", async () => {
    const workbook = await readBack(buffer);
    const sheet = workbook.getWorksheet("Stage A")!;
    const section = findRow(sheet, 1, "ENDPOINT PERFORMANCE & FAILURE BREAKDOWN");
    expect(section).toBeGreaterThanOrEqual(28);
    const header = section + 1;
    const headers = [
      "Method",
      "Endpoint",
      "Description",
      "Requests",
      "Successes",
      "Failures",
      "Failure %",
      "Observed req/s",
      "p50 ms",
      "p95 ms",
      "p99 ms",
      "% of Total Failures",
      "Status / Error Category Counts",
      "Failure Breakdown (% of Total)",
    ];
    headers.forEach((value, index) => expect(cellText(sheet, header, index + 1)).toBe(value));

    const healthRow = findRow(sheet, 2, "/health");
    expect(healthRow).toBeGreaterThan(header);
    const health = runs[0].summary.steps["check-health"];
    expect(cellText(sheet, healthRow, 1)).toBe("GET");
    expect(cellText(sheet, healthRow, 3)).toBe("check health");
    expect(sheet.getCell(healthRow, 4).value).toBe(health.requests);
    expect(sheet.getCell(healthRow, 5).value).toBe(health.requests - health.failures);
    expect(sheet.getCell(healthRow, 6).value).toBe(health.failures);
    expect(sheet.getCell(healthRow, 7).numFmt).toBe("0.00%");
    expect(sheet.getCell(healthRow, 8).value).toBe(health.rps);
    expect(sheet.getCell(healthRow, 9).numFmt).toBe('#,##0.00" ms"');
    expect(sheet.getCell(healthRow, 12).numFmt).toBe("0.00%");
    expect(cellText(sheet, healthRow, 13)).toContain("200:");
    expect(cellText(sheet, healthRow, 13)).toContain("(success)");
    expect(cellText(sheet, healthRow, 14)).toBe("None (0.00%)");

    const stepCount = Object.keys(runs[0].summary.steps).length;
    expect(sheet.autoFilter).toBe(`A${header}:N${header + stepCount}`);
    const failingRow = findRow(sheet, 2, "/api/list-products");
    expect(cellText(sheet, failingRow, 13)).toContain("500:");
    expect(cellText(sheet, failingRow, 13)).toContain("(server_error)");
    expect(cellText(sheet, failingRow, 14)).toContain("HTTP 500 (Internal Server Error):");
    expect(sheet.getCell(failingRow, 6).fill).toMatchObject({
      type: "pattern",
      fgColor: { argb: "FFFEF3C7" },
    });
  });

  it("writes one drawing per sheet with all requested charts", async () => {
    const zip = await JSZip.loadAsync(buffer);
    const chartParts = Object.keys(zip.files).filter((name) => /^xl\/charts\/chart\d+\.xml$/.test(name));
    const drawingParts = Object.keys(zip.files).filter((name) => /^xl\/drawings\/drawing\d+\.xml$/.test(name));
    expect(chartParts).toHaveLength(runs.length + 2);
    expect(drawingParts).toHaveLength(runs.length + 1);

    const comparisonSheet = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
    expect(comparisonSheet).toContain("<drawing ");
    const comparisonDrawing = await zip.file("xl/drawings/drawing1.xml")!.async("string");
    expect(comparisonDrawing.match(/<xdr:twoCellAnchor>/g)).toHaveLength(2);

    const stageChart = await zip.file("xl/charts/chart3.xml")!.async("string");
    expect(stageChart).toContain("$C$11:$C$11");
    expect(stageChart).toContain("$D$11:$D$11");

    for (const part of chartParts) {
      const xml = await zip.file(part)!.async("string");
      const catAx = xml.slice(xml.indexOf("<c:catAx>"), xml.indexOf("</c:catAx>"));
      const valAx = xml.slice(xml.indexOf("<c:valAx>"), xml.indexOf("</c:valAx>"));
      expect(catAx.indexOf("<c:title>")).toBeGreaterThan(0);
      expect(catAx.indexOf("<c:title>")).toBeLessThan(catAx.indexOf("<c:crossAx"));
      expect(valAx.indexOf("<c:title>")).toBeLessThan(valAx.indexOf("<c:numFmt"));
      expect(valAx.indexOf("<c:numFmt")).toBeLessThan(valAx.indexOf("<c:crossAx"));
    }
  });

  it("keeps the classic template available", async () => {
    const classic = await buildWorkbook(makeRuns(2), { template: "classic" });
    const workbook = await readBack(classic);
    const sheet = workbook.getWorksheet("Plan comparison")!;
    expect(cellText(sheet, 1, 1)).toBe("kaiju report — Plan comparison");
  });

  it("writes Diagnostics sheet with recommendations, generator health, failed SLOs and top offenders", async () => {
    const customRuns = makeRuns(4).slice(0, 1);
    customRuns[0].run.generatorLimited = true;
    customRuns[0].summary.generatorLimited = true;
    customRuns[0].summary.generatorEvidence = ["CPU > 95% on agent-1"];
    const workbook = await readBack(await buildWorkbook(customRuns, { template: "benchmark" }));
    const sheet = workbook.getWorksheet("Diagnostics")!;
    expect(sheet).toBeTruthy();

    const recSection = findRow(sheet, 1, "ACTIONABLE RECOMMENDATIONS (WHAT TO IMPROVE)");
    expect(recSection).toBeGreaterThan(0);
    expect(cellText(sheet, recSection + 2, 1)).toBe("HIGH");
    expect(cellText(sheet, recSection + 2, 2)).toBe("Load Generator");
    expect(cellText(sheet, recSection + 2, 4)).toContain("CPU > 95% on agent-1");

    const genSection = findRow(sheet, 1, "OVERALL VERDICT & GENERATOR HEALTH");
    expect(genSection).toBeGreaterThan(recSection);
    expect(cellText(sheet, genSection + 2, 2)).toBe("FAIL");
    expect(cellText(sheet, genSection + 2, 3)).toBe("YES");
    expect(cellText(sheet, genSection + 2, 8)).toContain("Server / TTFB (waiting)");

    const sloSection = findRow(sheet, 1, "FAILED SLOS (TARGET VS. ACTUAL DELTA)");
    expect(sloSection).toBeGreaterThan(genSection);
    const stepSloRow = findRow(sheet, 2, "step-p95");
    expect(stepSloRow).toBeGreaterThan(sloSection);
    expect(cellText(sheet, stepSloRow, 8)).toContain("+");

    const slowSection = findRow(sheet, 1, "TOP SLOWEST ENDPOINTS (BY P95 / P99)");
    expect(slowSection).toBeGreaterThan(sloSection);
    expect(typeof sheet.getCell(slowSection + 2, 5).value).toBe("number");

    const failSection = findRow(sheet, 1, "TOP HIGHEST-FAILURE ENDPOINTS");
    expect(failSection).toBeGreaterThan(slowSection);
    expect(cellText(sheet, failSection + 2, 3)).toBe("/api/list-products");
  });

  it("writes an INFO recommendation when all SLOs pass and generator is healthy", async () => {
    const healthy = makeRun({ index: 0, label: "Healthy", stepIds: ["health"] });
    healthy.run.droppedIterations = 0;
    healthy.summary.overall.dropped = 0;
    healthy.summary.overall.failures = 0;
    healthy.summary.overall.errorRate = 0;
    healthy.summary.overall.rps = 20;
    healthy.summary.overall.timing.waiting = 40;
    healthy.summary.steps.health.failures = 0;
    healthy.summary.steps.health.errorRate = 0;
    healthy.summary.verdict = {
      status: "pass",
      reasons: [],
      slos: [{ id: "ok", metric: "p95", op: "<", target: 2000, actual: 120, passed: true, scope: "run" }],
    };
    healthy.run.verdict = "pass";
    const workbook = await readBack(await buildWorkbook([healthy], { template: "benchmark" }));
    const sheet = workbook.getWorksheet("Diagnostics")!;
    const recSection = findRow(sheet, 1, "ACTIONABLE RECOMMENDATIONS (WHAT TO IMPROVE)");
    expect(cellText(sheet, recSection + 2, 1)).toBe("INFO");
    expect(cellText(sheet, recSection + 2, 2)).toBe("Overall Health");
  });

  it("writes Timing & Payload, SLO verdict, Errors with Error Signatures, and Timeline in benchmark mode", async () => {
    const customRuns = makeRuns(4).slice(0, 1);
    customRuns[0].errors.push({
      ts: "2026-01-01T00:00:15.000Z",
      stepId: "list-products",
      groupId: "browse",
      status: 500,
      category: "server_error",
      errorCode: "E500",
      method: "GET",
      endpoint: `/products?token=${SECRET_TOKEN}`,
      snippet: SECRET_SNIPPET,
    });
    const workbook = await readBack(await buildWorkbook(customRuns, { template: "benchmark" }));

    const timingSheet = workbook.getWorksheet("Timing & Payload")!;
    expect(timingSheet).toBeTruthy();
    const tHeader = 4;
    expect(cellText(timingSheet, tHeader, 4)).toBe("Step Verdict");
    expect(cellText(timingSheet, tHeader, 15)).toBe("Wait (TTFB) ms");
    expect(cellText(timingSheet, tHeader, 19)).toBe("Timing Bottleneck");
    const listRow = findRow(timingSheet, 3, "/api/list-products");
    expect(listRow).toBeGreaterThan(tHeader);
    expect(cellText(timingSheet, listRow, 4)).toBe("FAIL");
    expect(timingSheet.getCell(listRow, 15).value).toBe(customRuns[0].summary.steps["list-products"].timing.waiting);
    expect(timingSheet.getCell(listRow, 17).value).toBe(64);
    expect(timingSheet.getCell(listRow, 18).value).toBe(512);
    expect(timingSheet.autoFilter).toBe(`A${tHeader}:S${timingSheet.rowCount}`);

    const sloSheet = workbook.getWorksheet("SLO verdict")!;
    expect(sloSheet).toBeTruthy();
    expect(findRow(sloSheet, 2, "step-p95")).toBeGreaterThan(2);

    const errorsSheet = workbook.getWorksheet("Errors")!;
    expect(errorsSheet).toBeTruthy();
    const sigSection = findRow(errorsSheet, 1, "ERROR SIGNATURES (GROUPED BY STEP, STATUS, CODE & NORMALIZED SNIPPET)");
    expect(sigSection).toBeGreaterThan(0);
    expect(errorsSheet.getCell(sigSection + 2, 6).value).toBe(2);
    expect(cellText(errorsSheet, sigSection + 2, 8)).not.toContain("hunter2");
    expect(cellText(errorsSheet, sigSection + 2, 8)).toContain("[REDACTED]");
    expect(cellText(errorsSheet, sigSection + 1, 9)).toBe("Error definition");
    expect(cellText(errorsSheet, sigSection + 2, 9)).toBe("Internal Server Error (see Error Reference)");
    const rawSection = findRow(errorsSheet, 1, "ERROR SAMPLES (RAW)");
    expect(rawSection).toBeGreaterThan(sigSection);
    expect(cellText(errorsSheet, rawSection + 1, 11)).toBe("Error definition");
    expect(cellText(errorsSheet, rawSection + 2, 11)).toBe("Internal Server Error (see Error Reference)");

    const refSheet = workbook.getWorksheet("Error Reference")!;
    expect(refSheet).toBeTruthy();
    const row500 = findRow(refSheet, 1, "500");
    expect(row500).toBeGreaterThan(2);
    expect(cellText(refSheet, row500, 3)).toBe("Internal Server Error");
    expect(cellText(refSheet, row500, 4)).toContain("HTTP 500 Internal Server Error");
    expect(cellText(refSheet, row500, 5)).toContain("database connection pool");
    expect(findRow(refSheet, 1, "1050")).toBeGreaterThan(2);
    expect(findRow(refSheet, 1, "timeout")).toBeGreaterThan(2);
    expect(findRow(refSheet, 1, "transport")).toBeGreaterThan(2);

    const timelineSheet = workbook.getWorksheet("Timeline")!;
    expect(timelineSheet).toBeTruthy();
    expect(timelineSheet.rowCount).toBeGreaterThan(2);
  });

  it("writes error definitions in failure distribution and calculation methodology for endpoint breakdown", async () => {
    const workbook = await readBack(buffer);
    const sheet = workbook.getWorksheet("Stage A")!;

    const distSection = findRow(sheet, 1, "FAILURE DISTRIBUTION BY HTTP STATUS / ERROR CATEGORY");
    expect(cellText(sheet, distSection + 1, 7)).toBe("Error Definition");
    expect(cellText(sheet, distSection + 2, 7)).toBe("Internal Server Error (see Error Reference)");

    const zip = await JSZip.loadAsync(buffer);
    const stageSheetXml = await zip.file("xl/worksheets/sheet2.xml")!.async("string");
    expect(stageSheetXml).toMatch(/<hyperlink ref="G\d+" location="(?:'|&apos;)Error Reference(?:'|&apos;)!A\d+"\/>/);

    const guideSection = findRow(
      sheet,
      1,
      "CALCULATION METHODOLOGY & METRIC DEFINITIONS (ENDPOINT PERFORMANCE & FAILURE BREAKDOWN)",
    );
    expect(guideSection).toBeGreaterThan(findRow(sheet, 1, "ENDPOINT PERFORMANCE & FAILURE BREAKDOWN"));
    expect(cellText(sheet, guideSection + 1, 1)).toBe("Column / Metric");
    expect(cellText(sheet, guideSection + 1, 4)).toBe("How It Is Calculated (Formula)");
    expect(cellText(sheet, guideSection + 1, 8)).toBe("Detailed Description & Interpretation");

    const loadTargetRow = guideSection + 2;
    expect(cellText(sheet, loadTargetRow, 1)).toContain("How This Test Load Worked (");
    expect(cellText(sheet, loadTargetRow, 8)).toContain("simulated users");
    expect(cellText(sheet, loadTargetRow, 8)).toContain("does NOT mean");

    const failurePctRow = findRow(sheet, 1, "Failure %");
    expect(failurePctRow).toBeGreaterThan(guideSection + 1);
    expect(cellText(sheet, failurePctRow, 4)).toContain("Failures / Requests");
    expect(cellText(sheet, failurePctRow, 8)).toContain("Share of this endpoint's requests that failed");
  });
});

describe("CSV and JSON helpers", () => {
  it("builds a run-level CSV with one row per run", () => {
    const runs = makeRuns(4);
    const csv = buildCsv(runs);
    const lines = csv.split("\n");
    expect(lines).toHaveLength(runs.length + 1);
    expect(lines[0]).toContain("runId");
    expect(lines[0]).toContain("sloFailed");
    expect(lines[0]).toContain("targetRps");
    expect(lines[0]).toContain("rpm");
    expect(lines[1]).toContain("run-1");
    expect(lines[1]).toContain("Stage");

    const headers = lines[0].split(",");
    const values = lines[1].split(",");
    expect(Number(values[headers.indexOf("targetRps")])).toBe(20);
    expect(Number(values[headers.indexOf("rpm")])).toBeCloseTo(
      observedRpm(runs[0].summary.overall.requests, runs[0].summary.overall.durationSeconds)!,
      6,
    );
  });

  it("builds a redacted JSON document", () => {
    const runs = makeRuns(4);
    const parsed = JSON.parse(buildJson(runs));
    expect(parsed.format).toBe("kaiju-export");
    expect(parsed.runs).toHaveLength(3);
    expect(parsed.runs[0].run.cell.token).toBe("[REDACTED]");
    expect(JSON.stringify(parsed)).not.toContain("SECRETVALUE");
    expect(JSON.stringify(parsed)).not.toContain("hunter2");
    expect(parsed.runs[0].summary.overall.requests).toBe(runs[0].summary.overall.requests);
    expect(parsed.runs[0].rate).toEqual({
      targetRps: 20,
      observedRps: runs[0].summary.overall.rps,
      observedRpm: observedRpm(
        runs[0].summary.overall.requests,
        runs[0].summary.overall.durationSeconds,
      ),
    });
  });
});

describe("merge and performance sanity", () => {
  it("handles 3 runs x 50 endpoints", async () => {
    const runs = makeRuns(50);
    const started = Date.now();
    const buffer = await buildClassicWorkbook(runs, { includeRaw: true, rawLimit: 5000 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(20_000);

    const workbook = await readBack(buffer);
    expect(workbook.worksheets.map((sheet) => sheet.name)).toContain("Raw");
    const sheet = workbook.getWorksheet("Stage A")!;
    const header = findRow(sheet, 1, "Step ID");
    let rows = 0;
    for (let row = header + 1; row <= sheet.rowCount; row += 1) {
      if (cellText(sheet, row, 1).startsWith("endpoint-")) rows += 1;
    }
    expect(rows).toBe(50);
    expect(workbook.getWorksheet("Raw")).toBeTruthy();
  });
});
