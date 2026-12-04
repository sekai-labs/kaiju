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
    expect(cellText(sheet, failingRow, 10)).toBe("FAIL");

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

describe("CSV and JSON helpers", () => {
  it("builds a run-level CSV with one row per run", () => {
    const runs = makeRuns(4);
    const csv = buildCsv(runs);
    const lines = csv.split("\n");
    expect(lines).toHaveLength(runs.length + 1);
    expect(lines[0]).toContain("runId");
    expect(lines[0]).toContain("sloFailed");
    expect(lines[1]).toContain("run-1");
    expect(lines[1]).toContain("Stage");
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
