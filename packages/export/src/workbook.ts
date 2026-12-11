import ExcelJS from "exceljs";
import type { Worksheet } from "exceljs";
import { Buffer } from "node:buffer";
import type { ScopeSummary, SloResult } from "@kaiju/runner";
import { injectCharts, type ChartSpec } from "./chart.js";
import {
  endpointCalculationGuide,
  ERROR_REFERENCE_CATALOG,
  shortErrorSummary,
} from "./error-definitions.js";
import {
  cellNumber,
  normalizeErrorSnippet,
  runVerdict,
  safeSheetName,
  sortedGroupIds,
  sortedStepIds,
  stageLabel,
  stepVerdict,
  targetRps,
  targetVus,
  timelineRows,
} from "./helpers.js";
import { formatCell, redactSecrets, sanitizeSnippet } from "./sanitize.js";
import type { ExportOptions, ExportRunData } from "./types.js";

const PCT = "0.00%";
const MS = '0 "ms"';
const INT = "#,##0";
const DEC = "0.00";
const BYTES = '#,##0 "B"';
const SECONDS = "0.00";

const TITLE_FILL = { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FF1F3864" } };
const SECTION_FILL = { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FFD9E1F2" } };
const HEADER_FILL = { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FFEFF3F8" } };
const RED_FILL = { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FFFFC7CE" } };

type Scalar = string | number | null;

function put(worksheet: Worksheet, row: number, column: number, value: Scalar, numFmt?: string): void {
  const cell = worksheet.getCell(row, column);
  cell.value = value;
  if (numFmt) cell.numFmt = numFmt;
}

export type ErrorRefMap = Map<string, number>;

export function putErrorRef(
  worksheet: Worksheet,
  row: number,
  column: number,
  status: string | number | null | undefined,
  category: string | null | undefined,
  errorCode: string | null | undefined,
  refRows?: ErrorRefMap,
): ExcelJS.Cell {
  const cell = worksheet.getCell(row, column);
  const summary = shortErrorSummary(status, category, errorCode);
  const targetRow = summary.refCode ? refRows?.get(summary.refCode.toLowerCase()) : undefined;
  if (targetRow) {
    cell.value = { text: summary.text, hyperlink: `#'Error Reference'!A${targetRow}` };
    cell.font = { color: { argb: "FF1D4ED8" }, underline: true };
  } else {
    cell.value = summary.text;
  }
  cell.alignment = { wrapText: true, vertical: "middle" };
  return cell;
}

export function buildErrorReferenceSheet(workbook: ExcelJS.Workbook): ErrorRefMap {
  const worksheet = workbook.addWorksheet("Error Reference");
  titleRow(worksheet, 1, "Error Reference — complete catalog of HTTP statuses, k6 codes & error categories", 5);
  headerRow(worksheet, 2, [
    "Code / Key",
    "Type",
    "Short Meaning",
    "Full Definition",
    "Common Causes & What to Check",
  ]);
  const refRows: ErrorRefMap = new Map();
  let row = 3;
  for (const entry of ERROR_REFERENCE_CATALOG) {
    put(worksheet, row, 1, entry.code);
    worksheet.getCell(row, 1).font = { bold: true };
    put(worksheet, row, 2, entry.kind);
    put(worksheet, row, 3, entry.shortLabel);
    worksheet.getCell(row, 3).font = { bold: true };
    put(worksheet, row, 4, entry.definition);
    put(worksheet, row, 5, entry.commonCauses);
    for (let c = 1; c <= 5; c += 1) {
      const cell = worksheet.getCell(row, c);
      cell.alignment = { wrapText: true, vertical: "middle" };
    }
    worksheet.getRow(row).height = 30;
    refRows.set(entry.code.toLowerCase(), row);
    row += 1;
  }
  if (row > 3) worksheet.autoFilter = `A2:E${row - 1}`;
  setWidths(worksheet, [16, 18, 30, 56, 56]);
  worksheet.views = [{ state: "frozen", ySplit: 2 }];
  return refRows;
}

function titleRow(worksheet: Worksheet, row: number, text: string, span: number): void {
  worksheet.mergeCells(row, 1, row, Math.max(1, span));
  const cell = worksheet.getCell(row, 1);
  cell.value = text;
  cell.font = { bold: true, size: 14, color: { argb: "FFFFFFFF" } };
  cell.fill = TITLE_FILL;
  cell.alignment = { vertical: "middle" };
  worksheet.getRow(row).height = 22;
}

function sectionRow(worksheet: Worksheet, row: number, text: string, span: number): void {
  worksheet.mergeCells(row, 1, row, Math.max(1, span));
  const cell = worksheet.getCell(row, 1);
  cell.value = text;
  cell.font = { bold: true };
  cell.fill = SECTION_FILL;
}

function headerRow(worksheet: Worksheet, row: number, headers: string[], fromColumn = 1): number {
  headers.forEach((header, index) => {
    const cell = worksheet.getCell(row, fromColumn + index);
    cell.value = header;
    cell.font = { bold: true };
    cell.fill = HEADER_FILL;
    cell.border = { bottom: { style: "thin", color: { argb: "FFB4B4B4" } } };
    cell.alignment = { vertical: "middle", wrapText: true };
  });
  return fromColumn + headers.length - 1;
}

function colorScale(worksheet: Worksheet, ref: string): void {
  worksheet.addConditionalFormatting({
    ref,
    rules: [
      {
        type: "colorScale",
        priority: 1,
        cfvo: [{ type: "min" }, { type: "percentile", value: 50 }, { type: "max" }],
        color: [{ argb: "FFC6EFCE" }, { argb: "FFFFEB9C" }, { argb: "FFFFC7CE" }],
      },
    ],
  });
}

function setWidths(worksheet: Worksheet, widths: number[]): void {
  worksheet.columns = widths.map((width) => ({ width }));
}

function statusEntries(summary: ScopeSummary): Array<{ key: string; count: number; category: string }> {
  return Object.entries(summary.status)
    .map(([key, value]) => ({ key, count: value.count, category: value.category }))
    .sort((a, b) => {
      const left = Number(a.key);
      const right = Number(b.key);
      const leftNumeric = Number.isFinite(left);
      const rightNumeric = Number.isFinite(right);
      if (leftNumeric && rightNumeric) return left - right;
      if (leftNumeric) return -1;
      if (rightNumeric) return 1;
      return a.key.localeCompare(b.key);
    });
}

function scopeRows(run: ExportRunData): Array<{ scope: string; groupId: string | null; stepId: string | null; summary: ScopeSummary }> {
  const rows: Array<{ scope: string; groupId: string | null; stepId: string | null; summary: ScopeSummary }> = [
    { scope: "run", groupId: null, stepId: null, summary: run.summary.overall },
  ];
  for (const groupId of sortedGroupIds(run)) {
    rows.push({ scope: "group", groupId, stepId: null, summary: run.summary.groups[groupId] });
  }
  for (const stepId of sortedStepIds(run)) {
    const step = run.summary.steps[stepId];
    if (step) rows.push({ scope: "step", groupId: null, stepId, summary: step });
  }
  return rows;
}

function stageKpis(run: ExportRunData): Array<[string, Scalar, string?]> {
  const overall = run.summary.overall;
  return [
    ["Requests", overall.requests, INT],
    ["Failures", overall.failures, INT],
    ["Timeouts", overall.timeouts, INT],
    ["Error rate", overall.errorRate, PCT],
    ["Timeout rate", overall.timeoutRate, PCT],
    ["Achieved RPS", overall.rps, DEC],
    ["VUs", overall.vus, INT],
    ["Iterations", overall.iterations, INT],
    ["Dropped iterations", overall.dropped, INT],
    ["p50 latency", overall.p50, MS],
    ["p90 latency", overall.p90, MS],
    ["p95 latency", overall.p95, MS],
    ["p99 latency", overall.p99, MS],
    ["Average latency", overall.avg, MS],
    ["Min latency", overall.min, MS],
    ["Max latency", overall.max, MS],
    ["Duration", overall.durationSeconds, SECONDS],
    ["Average request size", overall.requestSizeAvg, BYTES],
    ["Average response size", overall.responseSizeAvg, BYTES],
    ["Verdict", runVerdict(run)],
    ["Generator limited", run.run.generatorLimited ? "YES" : "NO"],
  ];
}

function buildStageSheet(
  workbook: ExcelJS.Workbook,
  run: ExportRunData,
  label: string,
  sheetName: string,
  index: number,
  refRows?: ErrorRefMap,
): ChartSpec | null {
  const worksheet = workbook.addWorksheet(sheetName);
  const overall = run.summary.overall;
  const span = 11;

  titleRow(worksheet, 1, `${label} — ${run.summary.planName}`, span);

  const headerBlock: Array<[string, Scalar]> = [
    ["Target", redactSecrets(run.target)],
    ["Environment", run.run.environmentName ?? "—"],
    ["Build SHA", run.run.buildSha ?? "—"],
    ["Started", run.run.startedAt ?? "—"],
    ["Ended", run.run.endedAt ?? "—"],
    ["Timeout", `${run.run.timeoutSeconds}s`],
    ["Warmup", `${run.run.warmupSeconds}s`],
    ["Dropped iterations", run.run.droppedIterations],
    ["k6 version", run.run.k6Version ?? "—"],
    ["Run status", run.run.status],
  ];
  let row = 2;
  for (const [key, value] of headerBlock) {
    put(worksheet, row, 1, key);
    worksheet.getCell(row, 1).font = { bold: true };
    put(worksheet, row, 2, value);
    row += 1;
  }
  const cellText = formatCell(run.run.cell);
  put(worksheet, row, 1, "Execution mode");
  worksheet.getCell(row, 1).font = { bold: true };
  put(worksheet, row, 2, `${run.run.mode}${cellText ? ` · ${cellText}` : ""}`);
  worksheet.mergeCells(row, 2, row, span);
  row += 2;

  sectionRow(worksheet, row, "KPI SUMMARY", span);
  row += 1;
  headerRow(worksheet, row, ["Metric", "Value"]);
  row += 1;
  for (const [metric, value, fmt] of stageKpis(run)) {
    put(worksheet, row, 1, metric);
    put(worksheet, row, 2, value, fmt);
    row += 1;
  }

  row += 1;
  sectionRow(worksheet, row, "FAILURE DISTRIBUTION BY HTTP STATUS / ERROR CATEGORY", span);
  row += 1;
  headerRow(worksheet, row, ["HTTP status", "Category", "Count", "Share", "Error definition"]);
  row += 1;
  const statuses = statusEntries(overall);
  if (statuses.length === 0) {
    put(worksheet, row, 1, "No failures recorded");
    worksheet.mergeCells(row, 1, row, 5);
    row += 1;
  } else {
    for (const status of statuses) {
      put(worksheet, row, 1, status.key);
      put(worksheet, row, 2, status.category);
      put(worksheet, row, 3, status.count, INT);
      put(worksheet, row, 4, overall.requests > 0 ? status.count / overall.requests : 0, PCT);
      putErrorRef(worksheet, row, 5, status.key, status.category, undefined, refRows);
      row += 1;
    }
  }

  row += 1;
  sectionRow(worksheet, row, "ENDPOINT PERFORMANCE & FAILURE BREAKDOWN", span);
  row += 1;
  const endpointHeader = row;
  headerRow(worksheet, row, [
    "Step ID",
    "Requests",
    "RPS",
    "Error %",
    "p50 (ms)",
    "p90 (ms)",
    "p95 (ms)",
    "p99 (ms)",
    "Avg req size",
    "Avg size",
    "Verdict",
  ]);
  row += 1;
  const firstEndpoint = row;
  const stepIds = sortedStepIds(run);
  for (const stepId of stepIds) {
    const step = run.summary.steps[stepId];
    if (!step) continue;
    put(worksheet, row, 1, stepId);
    put(worksheet, row, 2, step.requests, INT);
    put(worksheet, row, 3, step.rps, DEC);
    put(worksheet, row, 4, step.errorRate, PCT);
    put(worksheet, row, 5, step.p50, MS);
    put(worksheet, row, 6, step.p90, MS);
    put(worksheet, row, 7, step.p95, MS);
    put(worksheet, row, 8, step.p99, MS);
    put(worksheet, row, 9, step.requestSizeAvg, BYTES);
    put(worksheet, row, 10, step.responseSizeAvg, BYTES);
    put(worksheet, row, 11, stepVerdict(run, stepId));
    row += 1;
  }
  const lastEndpoint = row - 1;

  if (stepIds.length > 0) {
    colorScale(worksheet, `D${firstEndpoint}:D${lastEndpoint}`);
    colorScale(worksheet, `G${firstEndpoint}:G${lastEndpoint}`);
    worksheet.autoFilter = `A${endpointHeader}:K${lastEndpoint}`;
  }

  row += 1;
  sectionRow(worksheet, row, "CALCULATION METHODOLOGY (ENDPOINT PERFORMANCE & FAILURE BREAKDOWN)", span);
  row += 1;
  headerRow(worksheet, row, ["Metric / Column", "How It Is Calculated", "Detailed Description"]);
  worksheet.mergeCells(row, 3, row, span);
  row += 1;
  for (const item of endpointCalculationGuide(run)) {
    put(worksheet, row, 1, item.metric);
    worksheet.getCell(row, 1).font = { bold: true };
    worksheet.getCell(row, 1).alignment = { wrapText: true, vertical: "middle" };
    put(worksheet, row, 2, item.formula);
    worksheet.getCell(row, 2).alignment = { wrapText: true, vertical: "middle" };
    worksheet.mergeCells(row, 3, row, span);
    put(worksheet, row, 3, item.description);
    worksheet.getCell(row, 3).alignment = { wrapText: true, vertical: "middle" };
    worksheet.getRow(row).height = 30;
    row += 1;
  }

  setWidths(worksheet, [30, 14, 12, 12, 12, 12, 12, 12, 14, 14, 12]);
  worksheet.views = [{ state: "frozen", ySplit: 1 }];

  if (stepIds.length === 0) return null;
  const categories: string[] = [];
  const values: number[] = [];
  for (const stepId of stepIds) {
    const step = run.summary.steps[stepId];
    if (!step) continue;
    categories.push(stepId);
    values.push(step.p95 ?? 0);
  }
  return {
    sheetIndex: workbook.worksheets.length,
    sheetName,
    title: `${label}: p95 by endpoint (ms)`,
    series: [
      {
        name: "p95 (ms)",
        headerRow: endpointHeader,
        headerColumn: "G",
        firstRow: firstEndpoint,
        lastRow: lastEndpoint,
        valueColumn: "G",
        categories,
        values,
      },
    ],
    yTitle: "p95 (ms)",
  };
}

function buildComparisonSheet(workbook: ExcelJS.Workbook, runs: ExportRunData[], labels: string[]): Worksheet {
  const worksheet = workbook.addWorksheet("Plan comparison");
  const targets = Array.from(new Set(runs.map((run) => redactSecrets(run.target)).filter(Boolean)));
  const span = Math.max(11, 1 + runs.length * 2);
  titleRow(worksheet, 1, "kaiju report — Plan comparison", span);
  put(worksheet, 2, 1, "Target");
  worksheet.getCell(2, 1).font = { bold: true };
  put(worksheet, 2, 2, targets.join(", ") || "—");
  put(worksheet, 3, 1, "Plans");
  worksheet.getCell(3, 1).font = { bold: true };
  put(worksheet, 3, 2, runs.length, INT);

  sectionRow(worksheet, 5, "STAGE SUMMARY", 11);
  headerRow(worksheet, 6, [
    "Stage / run",
    "Target RPS",
    "VUs",
    "Requests",
    "Achieved RPS",
    "Error %",
    "p50 (ms)",
    "p95 (ms)",
    "p99 (ms)",
    "Dropped",
    "Verdict",
  ]);
  let row = 7;
  runs.forEach((run, index) => {
    const overall = run.summary.overall;
    const target = targetRps(run);
    put(worksheet, row, 1, `${labels[index]} (${run.run.id})`);
    put(worksheet, row, 2, target, DEC);
    put(worksheet, row, 3, targetVus(run, overall), INT);
    put(worksheet, row, 4, overall.requests, INT);
    put(worksheet, row, 5, overall.rps, DEC);
    put(worksheet, row, 6, overall.errorRate, PCT);
    put(worksheet, row, 7, overall.p50, MS);
    put(worksheet, row, 8, overall.p95, MS);
    put(worksheet, row, 9, overall.p99, MS);
    put(worksheet, row, 10, run.run.droppedIterations, INT);
    put(worksheet, row, 11, runVerdict(run));
    row += 1;
  });
  const summaryLast = row - 1;
  worksheet.autoFilter = `A6:K${summaryLast}`;

  row += 1;
  sectionRow(worksheet, row, "ENDPOINT COMPARISON ACROSS STAGES (p95 and error %)", span);
  row += 1;
  const firstHeader = row;
  put(worksheet, row, 1, "Step ID");
  worksheet.mergeCells(row, 1, row + 1, 1);
  worksheet.getCell(row, 1).font = { bold: true };
  worksheet.getCell(row, 1).fill = HEADER_FILL;
  worksheet.getCell(row, 1).alignment = { vertical: "middle" };
  labels.forEach((label, index) => {
    const start = 2 + index * 2;
    worksheet.mergeCells(row, start, row, start + 1);
    const cell = worksheet.getCell(row, start);
    cell.value = label;
    cell.font = { bold: true };
    cell.fill = HEADER_FILL;
    cell.alignment = { horizontal: "center" };
    put(worksheet, row + 1, start, "p95 (ms)");
    put(worksheet, row + 1, start + 1, "error %");
    worksheet.getCell(row + 1, start).font = { bold: true };
    worksheet.getCell(row + 1, start + 1).font = { bold: true };
    worksheet.getCell(row + 1, start).fill = HEADER_FILL;
    worksheet.getCell(row + 1, start + 1).fill = HEADER_FILL;
  });
  row += 2;

  const stepIds = Array.from(
    new Set(runs.flatMap((run) => Object.keys(run.summary.steps))),
  ).sort((a, b) => a.localeCompare(b));

  const firstData = row;
  for (const stepId of stepIds) {
    put(worksheet, row, 1, stepId);
    runs.forEach((run, index) => {
      const step = run.summary.steps[stepId];
      const start = 2 + index * 2;
      if (step) {
        put(worksheet, row, start, step.p95, MS);
        put(worksheet, row, start + 1, step.errorRate, PCT);
      } else {
        put(worksheet, row, start, null);
        put(worksheet, row, start + 1, null);
        worksheet.getCell(row, start + 1).numFmt = PCT;
      }
    });
    row += 1;
  }
  const lastData = row - 1;
  if (stepIds.length > 0) {
    runs.forEach((_, index) => {
      const start = 2 + index * 2;
      const letter = worksheet.getColumn(start).letter;
      const errorLetter = worksheet.getColumn(start + 1).letter;
      colorScale(worksheet, `${letter}${firstData}:${letter}${lastData}`);
      colorScale(worksheet, `${errorLetter}${firstData}:${errorLetter}${lastData}`);
    });
  }

  setWidths(worksheet, [24, ...Array.from({ length: runs.length * 2 }, () => 12)]);
  worksheet.views = [{ state: "frozen", ySplit: firstHeader - 1 || 6 }];

  return worksheet;
}

export function buildTimelineSheet(workbook: ExcelJS.Workbook, runs: ExportRunData[], labels: string[]): void {
  const worksheet = workbook.addWorksheet("Timeline");
  titleRow(worksheet, 1, "Timeline — numeric time series", 13);
  headerRow(worksheet, 2, [
    "Stage",
    "Timestamp",
    "Elapsed (s)",
    "Requests",
    "RPS",
    "Failures",
    "Error rate",
    "Timeouts",
    "p50 (ms)",
    "p95 (ms)",
    "p99 (ms)",
    "VUs",
    "Dropped",
  ]);
  let row = 3;
  runs.forEach((run, index) => {
    for (const item of timelineRows(run.timeline)) {
      const point = item.point;
      put(worksheet, row, 1, labels[index]);
      put(worksheet, row, 2, point.ts);
      put(worksheet, row, 3, item.elapsedSeconds, DEC);
      put(worksheet, row, 4, point.requests, INT);
      put(worksheet, row, 5, point.rps, DEC);
      put(worksheet, row, 6, point.failures, INT);
      put(worksheet, row, 7, point.errorRate, PCT);
      put(worksheet, row, 8, point.timeouts, INT);
      put(worksheet, row, 9, point.p50, MS);
      put(worksheet, row, 10, point.p95, MS);
      put(worksheet, row, 11, point.p99, MS);
      put(worksheet, row, 12, point.vus, INT);
      put(worksheet, row, 13, point.dropped, INT);
      row += 1;
    }
  });
  if (row > 3) {
    worksheet.autoFilter = `A2:M${row - 1}`;
    colorScale(worksheet, `J3:J${row - 1}`);
  }
  setWidths(worksheet, [18, 26, 12, 12, 10, 10, 12, 10, 10, 10, 10, 8, 10]);
  worksheet.views = [{ state: "frozen", ySplit: 2 }];
}

export function buildErrorsSheet(
  workbook: ExcelJS.Workbook,
  runs: ExportRunData[],
  labels: string[],
  options: { includeSignatures?: boolean; refRows?: ErrorRefMap } = {},
): void {
  const worksheet = workbook.addWorksheet("Errors");
  titleRow(worksheet, 1, "Errors — capped at 1000 samples", 11);
  let row = 2;

  if (options.includeSignatures) {
    interface SignatureBucket {
      stage: string;
      step: string;
      status: number;
      category: string;
      errorCode: string;
      snippet: string;
      count: number;
    }
    const groups = new Map<string, SignatureBucket>();
    let totalSampled = 0;
    runs.forEach((run, index) => {
      for (const error of run.errors) {
        totalSampled += 1;
        const stage = labels[index];
        const step = error.stepId ?? "—";
        const category = redactSecrets(error.category);
        const errorCode = error.errorCode ? redactSecrets(error.errorCode) : "—";
        const snippet = normalizeErrorSnippet(error.snippet);
        const key = `${stage}\u0000${step}\u0000${error.status}\u0000${category}\u0000${errorCode}\u0000${snippet}`;
        const existing = groups.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          groups.set(key, { stage, step, status: error.status, category, errorCode, snippet, count: 1 });
        }
      }
    });
    const sorted = [...groups.values()].sort(
      (a, b) => b.count - a.count || a.stage.localeCompare(b.stage) || a.step.localeCompare(b.step),
    );
    sectionRow(worksheet, row, "ERROR SIGNATURES (GROUPED BY STEP, STATUS, CODE & NORMALIZED SNIPPET)", 11);
    row += 1;
    headerRow(worksheet, row, [
      "Stage",
      "Step",
      "HTTP status",
      "Category",
      "Error code",
      "Count",
      "% of Sampled Errors",
      "Normalized snippet",
      "Error definition",
    ]);
    row += 1;
    if (sorted.length === 0) {
      put(worksheet, row, 1, "No error samples recorded");
      worksheet.mergeCells(row, 1, row, 9);
      row += 1;
    } else {
      for (const item of sorted) {
        put(worksheet, row, 1, item.stage);
        put(worksheet, row, 2, item.step);
        put(worksheet, row, 3, item.status, INT);
        put(worksheet, row, 4, item.category);
        put(worksheet, row, 5, item.errorCode);
        put(worksheet, row, 6, item.count, INT);
        put(worksheet, row, 7, totalSampled > 0 ? item.count / totalSampled : 0, PCT);
        put(worksheet, row, 8, item.snippet);
        putErrorRef(worksheet, row, 9, item.status, item.category, item.errorCode, options.refRows);
        row += 1;
      }
    }
    row += 1;
    sectionRow(worksheet, row, "ERROR SAMPLES (RAW)", 11);
    row += 1;
  }

  const sampleHeader = row;
  headerRow(worksheet, sampleHeader, [
    "Stage",
    "Timestamp",
    "Step",
    "Group",
    "HTTP status",
    "Category",
    "Error code",
    "Method",
    "Endpoint",
    "Snippet",
    "Error definition",
  ]);
  row = sampleHeader + 1;
  const firstSampleRow = row;
  const CAP = 1000;
  outer: for (let index = 0; index < runs.length; index += 1) {
    for (const error of runs[index].errors) {
      if (row - firstSampleRow >= CAP) break outer;
      put(worksheet, row, 1, labels[index]);
      put(worksheet, row, 2, error.ts);
      put(worksheet, row, 3, error.stepId ?? "—");
      put(worksheet, row, 4, error.groupId ?? "—");
      put(worksheet, row, 5, error.status, INT);
      put(worksheet, row, 6, redactSecrets(error.category));
      put(worksheet, row, 7, error.errorCode ? redactSecrets(error.errorCode) : "—");
      put(worksheet, row, 8, error.method ?? "—");
      put(worksheet, row, 9, error.endpoint ? redactSecrets(error.endpoint) : "—");
      put(worksheet, row, 10, sanitizeSnippet(error.snippet));
      putErrorRef(worksheet, row, 11, error.status, error.category, error.errorCode, options.refRows);
      row += 1;
    }
  }
  if (row > firstSampleRow) worksheet.autoFilter = `A${sampleHeader}:K${row - 1}`;
  setWidths(worksheet, [18, 24, 16, 16, 12, 18, 18, 10, 36, 60, 52]);
  worksheet.views = [{ state: "frozen", ySplit: options.includeSignatures ? 1 : 2 }];
}

export function buildHeatmapSheet(workbook: ExcelJS.Workbook, runs: ExportRunData[], labels: string[]): void {
  const worksheet = workbook.addWorksheet("Heatmap");
  const span = Math.max(1, 1 + runs.length * 2);
  titleRow(worksheet, 1, "Heatmap — endpoint p95 / error % by stage", span);
  const firstHeader = 2;
  put(worksheet, firstHeader, 1, "Step ID");
  worksheet.mergeCells(firstHeader, 1, firstHeader + 1, 1);
  worksheet.getCell(firstHeader, 1).font = { bold: true };
  worksheet.getCell(firstHeader, 1).fill = HEADER_FILL;
  worksheet.getCell(firstHeader, 1).alignment = { vertical: "middle" };
  labels.forEach((label, index) => {
    const start = 2 + index * 2;
    worksheet.mergeCells(firstHeader, start, firstHeader, start + 1);
    const cell = worksheet.getCell(firstHeader, start);
    cell.value = label;
    cell.font = { bold: true };
    cell.fill = HEADER_FILL;
    cell.alignment = { horizontal: "center" };
    put(worksheet, firstHeader + 1, start, "p95 (ms)");
    put(worksheet, firstHeader + 1, start + 1, "error %");
    worksheet.getCell(firstHeader + 1, start).font = { bold: true };
    worksheet.getCell(firstHeader + 1, start + 1).font = { bold: true };
    worksheet.getCell(firstHeader + 1, start).fill = HEADER_FILL;
    worksheet.getCell(firstHeader + 1, start + 1).fill = HEADER_FILL;
  });
  const stepIds = Array.from(new Set(runs.flatMap((run) => Object.keys(run.summary.steps)))).sort((a, b) =>
    a.localeCompare(b),
  );
  let row = firstHeader + 2;
  const firstData = row;
  for (const stepId of stepIds) {
    put(worksheet, row, 1, stepId);
    runs.forEach((run, index) => {
      const step = run.summary.steps[stepId];
      const start = 2 + index * 2;
      if (step) {
        put(worksheet, row, start, step.p95, MS);
        put(worksheet, row, start + 1, step.errorRate, PCT);
      } else {
        put(worksheet, row, start, null);
        put(worksheet, row, start + 1, null);
        worksheet.getCell(row, start + 1).numFmt = PCT;
      }
    });
    row += 1;
  }
  const lastData = row - 1;
  if (stepIds.length > 0) {
    runs.forEach((_, index) => {
      const start = 2 + index * 2;
      const letter = worksheet.getColumn(start).letter;
      const errorLetter = worksheet.getColumn(start + 1).letter;
      colorScale(worksheet, `${letter}${firstData}:${letter}${lastData}`);
      colorScale(worksheet, `${errorLetter}${firstData}:${errorLetter}${lastData}`);
    });
    worksheet.autoFilter = `A${firstHeader}:${worksheet.getColumn(span).letter}${lastData}`;
  }
  setWidths(worksheet, [24, ...Array.from({ length: runs.length * 2 }, () => 12)]);
  worksheet.views = [{ state: "frozen", ySplit: firstHeader + 1 }];
}

function sloActualFormat(result: SloResult): string {
  if (result.metric === "errorRate" || result.metric === "timeoutRate") return PCT;
  if (result.metric === "droppedIterations") return INT;
  if (result.metric === "rps") return DEC;
  return MS;
}

export function buildSloSheet(workbook: ExcelJS.Workbook, runs: ExportRunData[], labels: string[]): void {
  const worksheet = workbook.addWorksheet("SLO verdict");
  titleRow(worksheet, 1, "SLO verdict — one row per SLO", 9);
  headerRow(worksheet, 2, [
    "Stage",
    "SLO ID",
    "Metric",
    "Op",
    "Target",
    "Actual",
    "Passed",
    "Scope",
    "Description / note",
  ]);
  let row = 3;
  runs.forEach((run, index) => {
    for (const result of run.summary.verdict.slos) {
      const fmt = sloActualFormat(result);
      put(worksheet, row, 1, labels[index]);
      put(worksheet, row, 2, result.id);
      put(worksheet, row, 3, result.metric);
      put(worksheet, row, 4, result.op);
      put(worksheet, row, 5, result.target, fmt);
      put(worksheet, row, 6, result.actual ?? null, fmt);
      put(worksheet, row, 7, result.passed ? "PASS" : "FAIL");
      put(worksheet, row, 8, result.scope);
      put(worksheet, row, 9, result.description ?? result.note ?? "");
      row += 1;
    }
  });
  const lastRow = row - 1;
  if (lastRow >= 3) {
    worksheet.autoFilter = `A2:I${lastRow}`;
    worksheet.addConditionalFormatting({
      ref: `A3:I${lastRow}`,
      rules: [
        {
          type: "expression",
          priority: 2,
          formulae: [`$G3="FAIL"`],
          style: { fill: RED_FILL },
        },
      ],
    });
  }
  setWidths(worksheet, [18, 18, 14, 8, 14, 14, 10, 22, 50]);
  worksheet.views = [{ state: "frozen", ySplit: 2 }];
}

export function buildRawSheet(
  workbook: ExcelJS.Workbook,
  runs: ExportRunData[],
  labels: string[],
  limit: number,
): void {
  const worksheet = workbook.addWorksheet("Raw");
  titleRow(worksheet, 1, "Raw — per-run / group / step summary rows", 24);
  headerRow(worksheet, 2, [
    "Stage",
    "Run ID",
    "Scope",
    "Group",
    "Step",
    "Requests",
    "Failures",
    "Timeouts",
    "Dropped",
    "Iterations",
    "VUs",
    "Error rate",
    "RPS",
    "p50 (ms)",
    "p90 (ms)",
    "p95 (ms)",
    "p99 (ms)",
    "Avg (ms)",
    "Min (ms)",
    "Max (ms)",
    "Request bytes",
    "Avg request size",
    "Response bytes",
    "Avg size",
  ]);
  let row = 3;
  outer: for (let index = 0; index < runs.length; index += 1) {
    for (const item of scopeRows(runs[index])) {
      if (row - 3 >= limit) break outer;
      const summary = item.summary;
      put(worksheet, row, 1, labels[index]);
      put(worksheet, row, 2, runs[index].run.id);
      put(worksheet, row, 3, item.scope);
      put(worksheet, row, 4, item.groupId ?? "");
      put(worksheet, row, 5, item.stepId ?? "");
      put(worksheet, row, 6, summary.requests, INT);
      put(worksheet, row, 7, summary.failures, INT);
      put(worksheet, row, 8, summary.timeouts, INT);
      put(worksheet, row, 9, summary.dropped, INT);
      put(worksheet, row, 10, summary.iterations, INT);
      put(worksheet, row, 11, summary.vus, INT);
      put(worksheet, row, 12, summary.errorRate, PCT);
      put(worksheet, row, 13, summary.rps, DEC);
      put(worksheet, row, 14, summary.p50, MS);
      put(worksheet, row, 15, summary.p90, MS);
      put(worksheet, row, 16, summary.p95, MS);
      put(worksheet, row, 17, summary.p99, MS);
      put(worksheet, row, 18, summary.avg, MS);
      put(worksheet, row, 19, summary.min, MS);
      put(worksheet, row, 20, summary.max, MS);
      put(worksheet, row, 21, summary.requestBytes, INT);
      put(worksheet, row, 22, summary.requestSizeAvg, BYTES);
      put(worksheet, row, 23, summary.responseBytes, INT);
      put(worksheet, row, 24, summary.responseSizeAvg, BYTES);
      row += 1;
    }
  }
  if (row > 3) worksheet.autoFilter = `A2:X${row - 1}`;
  setWidths(worksheet, [18, 24, 10, 16, 18, 12, 10, 10, 10, 12, 8, 12, 10, 10, 10, 10, 10, 10, 10, 10, 14, 14, 14, 12]);
  worksheet.views = [{ state: "frozen", ySplit: 2 }];
}

/**
 * Builds the classic kaiju Excel report. Sheets: Plan comparison, one per
 * stage, Timeline, Errors, Heatmap, SLO verdict and optionally Raw.
 */
export async function buildClassicWorkbook(
  runs: ExportRunData[],
  options: ExportOptions = {},
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "kaiju";
  workbook.title = "kaiju run export";
  workbook.created = new Date();

  const used = new Set<string>(["plan comparison", "timeline", "errors", "heatmap", "slo verdict", "error reference"]);
  if (options.includeRaw) used.add("raw");

  const labels = runs.map((run, index) => stageLabel(run, index));

  buildComparisonSheet(workbook, runs, labels);
  const refRows = buildErrorReferenceSheet(workbook);

  const charts: ChartSpec[] = [];
  runs.forEach((run, index) => {
    const sheetName = safeSheetName(labels[index], used);
    const chart = buildStageSheet(workbook, run, labels[index], sheetName, index, refRows);
    if (chart) charts.push(chart);
  });

  buildTimelineSheet(workbook, runs, labels);
  buildErrorsSheet(workbook, runs, labels, { refRows });
  buildHeatmapSheet(workbook, runs, labels);
  buildSloSheet(workbook, runs, labels);

  if (options.includeRaw) {
    const limit = Math.max(0, Math.floor(options.rawLimit ?? 5000));
    buildRawSheet(workbook, runs, labels, limit);
  }

  const raw = await workbook.xlsx.writeBuffer();
  const buffer = Buffer.from(raw as ArrayBuffer);
  return injectCharts(buffer, charts);
}
