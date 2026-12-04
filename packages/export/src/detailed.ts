import ExcelJS from "exceljs";
import type { Worksheet } from "exceljs";
import { Buffer } from "node:buffer";
import type { ScopeSummary } from "@kaiju/runner";
import {
  observedRpm,
  runVerdict,
  safeSheetName,
  sortedStepIds,
  stageLabel,
  targetRps,
  targetVus,
} from "./helpers.js";
import { formatCell, redactSecrets } from "./sanitize.js";
import type { ExportOptions, ExportRunData, PlanStepMeta } from "./types.js";
import {
  buildErrorsSheet,
  buildHeatmapSheet,
  buildRawSheet,
  buildSloSheet,
  buildTimelineSheet,
} from "./workbook.js";

const NAVY = "FF1B365D";
const SLATE = "FF2C5282";
const SECTION = "FF334155";
const HEADER = "FF1F3864";
const WHITE = "FFFFFFFF";
const ZEBRA = "FFF8FAFC";
const META_LABEL = "FFEBF3FA";
const KPI_LABEL = "FFE2E8F0";
const BORDER_COLOR = "FFCBD5E1";

const INT = "#,##0";
const DEC = "#,##0.00";
const PCT = "0.00%";
const MS = '#,##0.00" ms"';

type Scalar = string | number | null;
type FillColor = { bg: string; fg: string };

const fillCache = new Map<string, ExcelJS.Fill>();
function fill(argb: string): ExcelJS.Fill {
  const cached = fillCache.get(argb);
  if (cached) return cached;
  const created: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb } };
  fillCache.set(argb, created);
  return created;
}

const BORDER: Partial<ExcelJS.Borders> = {
  left: { style: "thin", color: { argb: BORDER_COLOR } },
  right: { style: "thin", color: { argb: BORDER_COLOR } },
  top: { style: "thin", color: { argb: BORDER_COLOR } },
  bottom: { style: "thin", color: { argb: BORDER_COLOR } },
};

function put(
  worksheet: Worksheet,
  row: number,
  column: number,
  value: Scalar,
  numFmt?: string,
  options: { fill?: string; color?: string; bold?: boolean; align?: "left" | "right" | "center"; wrap?: boolean } = {},
): ExcelJS.Cell {
  const cell = worksheet.getCell(row, column);
  cell.value = value;
  if (numFmt) cell.numFmt = numFmt;
  if (options.fill) cell.fill = fill(options.fill);
  if (options.color || options.bold) {
    cell.font = { bold: options.bold === true, color: { argb: options.color ?? "FF0F172A" } };
  }
  if (options.align || options.wrap) {
    cell.alignment = { horizontal: options.align ?? "left", vertical: "middle", wrapText: options.wrap === true };
  }
  return cell;
}

function bannerCell(worksheet: Worksheet, row: number, text: string, span: number, height = 28): void {
  worksheet.mergeCells(row, 1, row, Math.max(1, span));
  const cell = worksheet.getCell(row, 1);
  cell.value = text;
  cell.font = { bold: true, size: 14, color: { argb: WHITE } };
  cell.fill = fill(NAVY);
  cell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  worksheet.getRow(row).height = height;
}

function subtitleCell(worksheet: Worksheet, row: number, text: string, span: number): void {
  worksheet.mergeCells(row, 1, row, Math.max(1, span));
  const cell = worksheet.getCell(row, 1);
  cell.value = text;
  cell.font = { size: 10, color: { argb: "FFF8FAFC" } };
  cell.fill = fill(SLATE);
  cell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  worksheet.getRow(row).height = 20;
}

function sectionCell(worksheet: Worksheet, row: number, text: string, span: number): void {
  worksheet.mergeCells(row, 1, row, Math.max(1, span));
  const cell = worksheet.getCell(row, 1);
  cell.value = text;
  cell.font = { bold: true, size: 10.5, color: { argb: WHITE } };
  cell.fill = fill(SECTION);
  cell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  worksheet.getRow(row).height = 22;
}

function headerCells(worksheet: Worksheet, row: number, headers: string[], span: number): void {
  headers.forEach((header, index) => {
    const cell = worksheet.getCell(row, index + 1);
    cell.value = header;
    cell.font = { bold: true, size: 10, color: { argb: WHITE } };
    cell.fill = fill(HEADER);
    cell.border = BORDER;
    cell.alignment = { horizontal: index === 0 ? "left" : "center", vertical: "middle", wrapText: true };
  });
  worksheet.getRow(row).height = 26;
}

function setWidths(worksheet: Worksheet, widths: number[]): void {
  worksheet.columns = widths.map((width) => ({ width }));
}

function severity(failures: number, failureRate: number): FillColor {
  if (failures <= 0) return { bg: "FFDCFCE7", fg: "FF166534" };
  if (failureRate <= 0.05) return { bg: "FFFEF3C7", fg: "FF92400E" };
  return { bg: "FFFEE2E2", fg: "FF991B1B" };
}

function categoryPalette(category: string): FillColor {
  const key = category.toLowerCase();
  if (key === "ok" || key === "success" || key === "none") return { bg: "FFDCFCE7", fg: "FF166534" };
  if (key === "http_error" || key === "server_error" || key === "error") return { bg: "FFFEE2E2", fg: "FF991B1B" };
  if (key === "rate_limit" || key === "client_error") return { bg: "FFFEF3C7", fg: "FF92400E" };
  if (key === "timeout") return { bg: "FFFFEDD5", fg: "FF9A3412" };
  if (key === "transport_error" || key === "network") return { bg: "FFEDE9FE", fg: "FF5B21B6" };
  return { bg: "FFE2E8F0", fg: "FF334155" };
}

function formatDuration(seconds: number | null | undefined): string {
  if (!Number.isFinite(seconds ?? NaN) || (seconds ?? 0) <= 0) return "n/a";
  const total = Math.round(seconds as number);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const remainder = total % 60;
  return remainder > 0 ? `${minutes}m ${remainder}s` : `${minutes}m`;
}

function formatThresholdValue(metric: string, value: number): string {
  if (metric === "errorRate" || metric === "timeoutRate") return `${(value * 100).toFixed(2)}%`;
  if (metric === "rps") return `${value} req/s`;
  if (metric === "droppedIterations") return String(value);
  return `${value}ms`;
}

function thresholdLabel(run: ExportRunData): string {
  const slos = run.summary.verdict.slos;
  if (slos.length === 0) return "None";
  return slos
    .slice(0, 5)
    .map((slo) => `${slo.metric} ${slo.op} ${formatThresholdValue(slo.metric, slo.target)}`)
    .join(", ");
}

function statusText(summary: ScopeSummary): string {
  const entries = Object.entries(summary.status).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
  if (entries.length === 0) return "None";
  return entries.map(([key, value]) => `${key}: ${value.count} (${value.category})`).join(", ");
}

function failureBreakdown(summary: ScopeSummary): string {
  if (summary.failures <= 0) return "None (0.00%)";
  const parts: string[] = [];
  let accounted = 0;
  for (const [key, value] of Object.entries(summary.status)) {
    if (value.category === "ok" || value.count <= 0) continue;
    accounted += value.count;
    const pct = summary.failures > 0 ? (value.count / summary.failures) * 100 : 0;
    parts.push(`${key} (${value.category}): ${value.count} (${pct.toFixed(2)}%)`);
  }
  const unaccounted = summary.failures - accounted;
  if (unaccounted > 0) {
    const pct = summary.failures > 0 ? (unaccounted / summary.failures) * 100 : 0;
    parts.push(`unknown (uncategorized): ${unaccounted} (${pct.toFixed(2)}%)`);
  }
  return parts.length > 0 ? parts.join(", ") : "None (0.00%)";
}

interface EndpointRow {
  stepId: string;
  meta: PlanStepMeta | null;
  summary: ScopeSummary;
  successes: number;
  failureRate: number;
}

function endpointRows(run: ExportRunData): EndpointRow[] {
  return sortedStepIds(run).flatMap((stepId) => {
    const summary = run.summary.steps[stepId];
    if (!summary) return [];
    return [
      {
        stepId,
        meta: run.planSteps?.[stepId] ?? null,
        summary,
        successes: Math.max(0, summary.requests - summary.failures),
        failureRate: summary.errorRate,
      },
    ];
  });
}

function peak(summaries: ScopeSummary[], key: "p95" | "p99"): number | null {
  let max: number | null = null;
  for (const summary of summaries) {
    const value = summary[key];
    if (value !== null && Number.isFinite(value) && (max === null || value > max)) max = value;
  }
  return max;
}

interface FailureBucket {
  status: string;
  category: string;
  count: number;
  endpoints: Set<string>;
}

function failureDistribution(endpoints: EndpointRow[]): FailureBucket[] {
  const buckets = new Map<string, FailureBucket>();
  for (const endpoint of endpoints) {
    for (const [status, value] of Object.entries(endpoint.summary.status)) {
      const numeric = Number(status);
      const successCategory =
        value.category === "ok" ||
        value.category === "2xx" ||
        value.category === "3xx" ||
        (Number.isFinite(numeric) && numeric >= 200 && numeric < 400);
      if (successCategory || value.count <= 0) continue;
      const key = `${status}\u0000${value.category}`;
      const existing = buckets.get(key);
      if (existing) {
        existing.count += value.count;
        existing.endpoints.add(endpoint.stepId);
      } else {
        buckets.set(key, {
          status,
          category: value.category,
          count: value.count,
          endpoints: new Set([endpoint.stepId]),
        });
      }
    }
  }
  return [...buckets.values()].sort(
    (a, b) => b.count - a.count || a.status.localeCompare(b.status) || a.category.localeCompare(b.category),
  );
}

function writeMetadataGrid(worksheet: Worksheet, run: ExportRunData, overall: ScopeSummary): void {
  const cellText = formatCell(run.run.cell);
  const cells: Array<[string, Scalar, string?]> = [
    ["Execution mode", `${run.run.mode}${cellText ? ` · ${cellText}` : ""}`],
    ["Plan VUs", targetVus(run, overall), INT],
    ["Duration", formatDuration(overall.durationSeconds)],
    ["Target RPS", targetRps(run) ?? "Unthrottled"],
    ["Measured RPS", overall.rps, DEC],
    ["Measured RPM", observedRpm(overall.requests, overall.durationSeconds), DEC],
    ["Warm-up", `${run.run.warmupSeconds}s`],
  ];
  cells.forEach(([label, value, numFmt], index) => {
    const labelCol = index * 2 + 1;
    const valueCol = labelCol + 1;
    const labelCell = put(worksheet, 3, labelCol, label, undefined, {
      fill: META_LABEL,
      color: "FF1E293B",
      bold: true,
      align: "left",
    });
    labelCell.border = BORDER;
    const valueCell = put(worksheet, 3, valueCol, value, numFmt, {
      fill: WHITE,
      color: "FF0F172A",
      align: typeof value === "number" ? "right" : "left",
    });
    valueCell.border = BORDER;
  });
  worksheet.getRow(3).height = 22;

  worksheet.mergeCells(4, 2, 4, 14);
  const thresholdLabelCell = put(worksheet, 4, 1, "Thresholds", undefined, {
    fill: META_LABEL,
    color: "FF1E293B",
    bold: true,
    align: "left",
  });
  thresholdLabelCell.border = BORDER;
  const thresholdValueCell = put(worksheet, 4, 2, thresholdLabel(run), undefined, {
    fill: WHITE,
    color: "FF0F172A",
    align: "left",
  });
  thresholdValueCell.border = BORDER;
  for (let column = 2; column <= 14; column += 1) worksheet.getCell(4, column).border = BORDER;
  worksheet.getRow(4).height = 20;
}

function writeKpiTiles(worksheet: Worksheet, endpoints: EndpointRow[], overall: ScopeSummary): void {
  const successful = Math.max(0, overall.requests - overall.failures);
  const failureRate = overall.requests > 0 ? overall.failures / overall.requests : 0;
  const failPalette = severity(overall.failures, failureRate);
  const p99 = peak(
    endpoints.map((endpoint) => endpoint.summary),
    "p99",
  );
  const tiles: Array<{ label: string; value: Scalar; fmt?: string; bg: string; fg: string }> = [
    { label: "Endpoints", value: endpoints.length, fmt: INT, bg: "FFF8FAFC", fg: "FF0F172A" },
    { label: "Requests", value: overall.requests, fmt: INT, bg: "FFF8FAFC", fg: "FF0F172A" },
    { label: "Successes", value: successful, fmt: INT, bg: "FFDCFCE7", fg: "FF166534" },
    { label: "Failures", value: overall.failures, fmt: INT, bg: failPalette.bg, fg: failPalette.fg },
    { label: "Failure %", value: failureRate, fmt: PCT, bg: failPalette.bg, fg: failPalette.fg },
    { label: "Observed RPS", value: overall.rps, fmt: DEC, bg: "FFF8FAFC", fg: "FF0F172A" },
    { label: "Peak endpoint p99", value: p99, fmt: MS, bg: "FFF8FAFC", fg: "FF0F172A" },
  ];

  tiles.forEach((tile, index) => {
    const labelCol = index * 2 + 1;
    const valueCol = labelCol + 1;
    worksheet.mergeCells(6, labelCol, 6, valueCol);
    const labelCell = put(worksheet, 6, labelCol, tile.label, undefined, {
      fill: KPI_LABEL,
      color: "FF1E293B",
      bold: true,
      align: "center",
    });
    labelCell.border = BORDER;
    worksheet.mergeCells(7, labelCol, 7, valueCol);
    const valueCell = put(worksheet, 7, labelCol, tile.value, tile.fmt, {
      fill: tile.bg,
      color: tile.fg,
      bold: true,
      align: "center",
    });
    valueCell.font = { bold: true, size: 13, color: { argb: tile.fg } };
    valueCell.border = BORDER;
    for (const column of [labelCol, valueCol]) {
      worksheet.getCell(6, column).border = BORDER;
      worksheet.getCell(7, column).border = BORDER;
    }
  });
  worksheet.getRow(6).height = 20;
  worksheet.getRow(7).height = 28;
}

function writeFailureDistribution(
  worksheet: Worksheet,
  endpoints: EndpointRow[],
  totalFailures: number,
  startRow: number,
): number {
  sectionCell(worksheet, startRow, "FAILURE DISTRIBUTION BY HTTP STATUS / ERROR CATEGORY", 14);
  const headerRow = startRow + 1;
  headerCells(worksheet, headerRow, [
    "Status",
    "Category",
    "Label",
    "Count",
    "% of Failures",
    "Affected Endpoints",
  ], 6);

  const buckets = failureDistribution(endpoints);
  let row = headerRow + 1;
  if (buckets.length === 0) {
    put(worksheet, row, 1, "None", undefined, { fill: WHITE });
    put(worksheet, row, 2, "none", undefined, { fill: categoryPalette("none").bg, color: categoryPalette("none").fg, bold: true, align: "center" });
    put(worksheet, row, 3, "No failures", undefined, { fill: WHITE });
    put(worksheet, row, 4, 0, INT, { fill: WHITE, align: "right" });
    put(worksheet, row, 5, 0, PCT, { fill: WHITE, align: "right" });
    put(worksheet, row, 6, 0, INT, { fill: WHITE, align: "right" });
    for (let column = 1; column <= 6; column += 1) worksheet.getCell(row, column).border = BORDER;
    row += 1;
  } else {
    buckets.forEach((bucket, index) => {
      const palette = categoryPalette(bucket.category);
      const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
      put(worksheet, row, 1, bucket.status, undefined, { fill: rowFill });
      put(worksheet, row, 2, bucket.category, undefined, {
        fill: palette.bg,
        color: palette.fg,
        bold: true,
        align: "center",
      });
      put(worksheet, row, 3, `${bucket.status} (${bucket.category})`, undefined, { fill: rowFill });
      put(worksheet, row, 4, bucket.count, INT, { fill: rowFill, align: "right" });
      put(worksheet, row, 5, totalFailures > 0 ? bucket.count / totalFailures : 0, PCT, {
        fill: rowFill,
        align: "right",
      });
      put(worksheet, row, 6, bucket.endpoints.size, INT, { fill: rowFill, align: "right" });
      for (let column = 1; column <= 6; column += 1) worksheet.getCell(row, column).border = BORDER;
      row += 1;
    });
  }

  const affected = endpoints.filter((endpoint) => endpoint.summary.failures > 0).length;
  put(worksheet, row, 1, "Total failures", undefined, { fill: KPI_LABEL, bold: true });
  put(worksheet, row, 2, null, undefined, { fill: KPI_LABEL });
  put(worksheet, row, 3, null, undefined, { fill: KPI_LABEL });
  put(worksheet, row, 4, totalFailures, INT, { fill: KPI_LABEL, bold: true, align: "right" });
  put(worksheet, row, 5, totalFailures > 0 ? 1 : 0, PCT, { fill: KPI_LABEL, bold: true, align: "right" });
  put(worksheet, row, 6, affected, INT, { fill: KPI_LABEL, bold: true, align: "right" });
  for (let column = 1; column <= 6; column += 1) worksheet.getCell(row, column).border = BORDER;
  return row;
}

function writeEndpointTable(
  worksheet: Worksheet,
  endpoints: EndpointRow[],
  totalFailures: number,
  startRow: number,
): number {
  sectionCell(worksheet, startRow, "ENDPOINT PERFORMANCE & FAILURE BREAKDOWN", 15);
  const headerRow = startRow + 1;
  headerCells(worksheet, headerRow, [
    "Method",
    "Path",
    "Name / description",
    "Requests",
    "Successes",
    "Failures",
    "Failure %",
    "Observed RPS",
    "Observed RPM",
    "p50",
    "p95",
    "p99",
    "% of Total Failures",
    "Status / category counts",
    "Failure breakdown",
  ], 15);

  let row = headerRow + 1;
  if (endpoints.length === 0) {
    put(worksheet, row, 1, "No endpoint data recorded");
    worksheet.mergeCells(row, 1, row, 15);
    return row;
  }

  endpoints.forEach((endpoint, index) => {
    const summary = endpoint.summary;
    const palette = severity(summary.failures, endpoint.failureRate);
    const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
    const share = totalFailures > 0 ? summary.failures / totalFailures : 0;
    const values: Array<[Scalar, string | undefined, "left" | "right" | "center"]> = [
      [endpoint.meta?.method ?? "—", undefined, "left"],
      [redactSecrets(endpoint.meta?.path ?? endpoint.stepId), undefined, "left"],
      [redactSecrets(endpoint.meta?.name ?? ""), undefined, "left"],
      [summary.requests, INT, "right"],
      [endpoint.successes, INT, "right"],
      [summary.failures, INT, "right"],
      [endpoint.failureRate, PCT, "right"],
      [summary.rps, DEC, "right"],
      [observedRpm(summary.requests, summary.durationSeconds), DEC, "right"],
      [summary.p50, MS, "right"],
      [summary.p95, MS, "right"],
      [summary.p99, MS, "right"],
      [share, PCT, "right"],
      [statusText(summary), undefined, "left"],
      [failureBreakdown(summary), undefined, "left"],
    ];
    values.forEach(([value, numFmt, align], valueIndex) => {
      const cell = put(worksheet, row, valueIndex + 1, value, numFmt, { fill: rowFill, align });
      cell.border = BORDER;
      if (valueIndex === 5 || valueIndex === 6) {
        cell.fill = fill(palette.bg);
        cell.font = { bold: summary.failures > 0, color: { argb: palette.fg } };
      }
    });
    worksheet.getRow(row).height = 22;
    row += 1;
  });

  worksheet.autoFilter = `A${headerRow}:O${row - 1}`;
  return row - 1;
}

function buildDetailedStageSheet(
  workbook: ExcelJS.Workbook,
  run: ExportRunData,
  label: string,
  sheetName: string,
): void {
  const worksheet = workbook.addWorksheet(sheetName);
  const overall = run.summary.overall;
  const endpoints = endpointRows(run);

  bannerCell(worksheet, 1, `${label} — ${run.summary.planName}`, 14);
  const subtitle = [
    `Target: ${redactSecrets(run.target) || "unspecified"}`,
    `Environment: ${run.run.environmentName ?? "—"}`,
    `Build: ${run.run.buildSha ?? "unknown"}`,
    `Started: ${run.run.startedAt ?? "n/a"}`,
    `Timeout: ${run.run.timeoutSeconds}s`,
    `Dropped: ${run.run.droppedIterations}`,
  ];
  subtitleCell(worksheet, 2, subtitle.join("  |  "), 14);
  writeMetadataGrid(worksheet, run, overall);

  sectionCell(worksheet, 5, "KPI SUMMARY", 14);
  writeKpiTiles(worksheet, endpoints, overall);

  const distributionEnd = writeFailureDistribution(worksheet, endpoints, overall.failures, 9);
  const endpointStart = distributionEnd + 2;
  writeEndpointTable(worksheet, endpoints, overall.failures, endpointStart);

  setWidths(worksheet, [12, 42, 34, 13, 12, 12, 11, 14, 14, 11, 11, 11, 14, 44, 52]);
  worksheet.views = [{ state: "frozen", ySplit: 3 }];
}

interface PlanTotals {
  label: string;
  run: ExportRunData;
  overall: ScopeSummary;
  endpoints: EndpointRow[];
  requests: number;
  successes: number;
  failures: number;
  timeouts: number;
  dropped: number;
  observedRps: number;
  observedRpm: number | null;
  peakP95: number | null;
  peakP99: number | null;
}

function planTotals(run: ExportRunData, label: string): PlanTotals {
  const overall = run.summary.overall;
  const endpoints = endpointRows(run);
  const requests = overall.requests;
  const failures = overall.failures;
  return {
    label,
    run,
    overall,
    endpoints,
    requests,
    successes: Math.max(0, requests - failures),
    failures,
    timeouts: overall.timeouts,
    dropped: run.run.droppedIterations || overall.dropped,
    observedRps: overall.rps,
    observedRpm: observedRpm(requests, overall.durationSeconds),
    peakP95: peak(
      endpoints.map((endpoint) => endpoint.summary),
      "p95",
    ),
    peakP99: peak(
      endpoints.map((endpoint) => endpoint.summary),
      "p99",
    ),
  };
}

function buildDetailedComparisonSheet(
  workbook: ExcelJS.Workbook,
  runs: ExportRunData[],
  labels: string[],
): Worksheet {
  const worksheet = workbook.addWorksheet("Plan comparison");
  const plans = runs.map((run, index) => planTotals(run, labels[index]));
  const targets = Array.from(new Set(runs.map((run) => redactSecrets(run.target)).filter(Boolean)));

  bannerCell(worksheet, 1, "kaiju report — API benchmark plan comparison", 18);
  subtitleCell(
    worksheet,
    2,
    `Target: ${targets.join(", ") || "unspecified"}  |  Plans compared: ${plans.length}`,
    18,
  );
  worksheet.getRow(3).height = 8;

  sectionCell(worksheet, 4, "STAGE SUMMARY", 12);
  const stageHeader = 5;
  headerCells(worksheet, stageHeader, [
    "Stage",
    "VUs",
    "Target RPS",
    "Requests",
    "Successes",
    "Failures",
    "Timeouts",
    "Dropped",
    "Observed RPS",
    "Observed RPM",
    "Peak p95",
    "Peak p99",
  ], 12);

  let row = stageHeader + 1;
  plans.forEach((plan, index) => {
    const failureRate = plan.requests > 0 ? plan.failures / plan.requests : 0;
    const palette = severity(plan.failures, failureRate);
    const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
    const values: Array<[Scalar, string | undefined, "left" | "right" | "center"]> = [
      [`${plan.label} (${plan.run.run.id})`, undefined, "left"],
      [targetVus(plan.run, plan.overall), INT, "right"],
      [targetRps(plan.run) ?? "Unthrottled", "#,##0.##", "right"],
      [plan.requests, INT, "right"],
      [plan.successes, INT, "right"],
      [plan.failures, INT, "right"],
      [plan.timeouts, INT, "right"],
      [plan.dropped, INT, "right"],
      [plan.observedRps, DEC, "right"],
      [plan.observedRpm, DEC, "right"],
      [plan.peakP95, DEC, "right"],
      [plan.peakP99, DEC, "right"],
    ];
    values.forEach(([value, numFmt, align], valueIndex) => {
      const cell = put(worksheet, row, valueIndex + 1, value, numFmt, { fill: rowFill, align });
      cell.border = BORDER;
      if (valueIndex === 4) cell.fill = fill("FFDCFCE7");
      if (valueIndex === 5) {
        cell.fill = fill(palette.bg);
        cell.font = { bold: plan.failures > 0, color: { argb: palette.fg } };
      }
    });
    worksheet.getRow(row).height = 20;
    row += 1;
  });

  row += 1;
  sectionCell(worksheet, row, "ENDPOINT COMPARISON ACROSS STAGES", 18);
  row += 1;
  const endpointHeader = row;
  headerCells(worksheet, endpointHeader, [
    "Plan",
    "VU",
    "Duration",
    "Target RPS",
    "Method",
    "Path",
    "Name",
    "Requests",
    "Successes",
    "Failures",
    "Failure %",
    "% of Plan Failures",
    "Observed RPS",
    "Observed RPM",
    "p50",
    "p95",
    "p99",
    "Status counts",
  ], 18);
  row += 1;

  let endpointRowsWritten = 0;
  plans.forEach((plan) => {
    const rps = targetRps(plan.run);
    for (const endpoint of plan.endpoints) {
      const summary = endpoint.summary;
      const share = plan.failures > 0 ? summary.failures / plan.failures : 0;
      const palette = severity(summary.failures, endpoint.failureRate);
      const rowFill = endpointRowsWritten % 2 === 1 ? ZEBRA : WHITE;
      const values: Array<[Scalar, string | undefined, "left" | "right" | "center"]> = [
        [plan.label, undefined, "left"],
        [targetVus(plan.run, plan.overall), INT, "right"],
        [formatDuration(summary.durationSeconds), undefined, "left"],
        [rps ?? "Unthrottled", "#,##0.##", "right"],
        [endpoint.meta?.method ?? "—", undefined, "left"],
        [redactSecrets(endpoint.meta?.path ?? endpoint.stepId), undefined, "left"],
        [redactSecrets(endpoint.meta?.name ?? ""), undefined, "left"],
        [summary.requests, INT, "right"],
        [endpoint.successes, INT, "right"],
        [summary.failures, INT, "right"],
        [endpoint.failureRate, PCT, "right"],
        [share, PCT, "right"],
        [summary.rps, DEC, "right"],
        [observedRpm(summary.requests, summary.durationSeconds), DEC, "right"],
        [summary.p50, MS, "right"],
        [summary.p95, MS, "right"],
        [summary.p99, MS, "right"],
        [statusText(summary), undefined, "left"],
      ];
      values.forEach(([value, numFmt, align], valueIndex) => {
        const cell = put(worksheet, row, valueIndex + 1, value, numFmt, { fill: rowFill, align });
        cell.border = BORDER;
        if (valueIndex === 8) cell.fill = fill("FFDCFCE7");
        if (valueIndex === 9 || valueIndex === 10) {
          cell.fill = fill(palette.bg);
          cell.font = { bold: summary.failures > 0, color: { argb: palette.fg } };
        }
      });
      worksheet.getRow(row).height = 20;
      row += 1;
      endpointRowsWritten += 1;
    }
  });

  if (endpointRowsWritten === 0) {
    put(worksheet, row, 1, "No endpoint data recorded");
    worksheet.mergeCells(row, 1, row, 18);
    row += 1;
  }
  if (endpointRowsWritten > 0) {
    worksheet.autoFilter = `A${endpointHeader}:R${row - 1}`;
  }

  setWidths(worksheet, [22, 8, 11, 12, 9, 38, 30, 12, 12, 11, 11, 14, 14, 14, 11, 11, 11, 44]);
  worksheet.views = [{ state: "frozen", ySplit: 2 }];
  return worksheet;
}

/**
 * Builds the detailed benchmark workbook: a plan comparison sheet plus one
 * report-style sheet per run, followed by the shared utility sheets.
 */
export async function buildDetailedWorkbook(
  runs: ExportRunData[],
  options: ExportOptions = {},
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "kaiju";
  workbook.title = "kaiju benchmark export";
  workbook.created = new Date();

  const used = new Set<string>(["plan comparison", "timeline", "errors", "heatmap", "slo verdict"]);
  if (options.includeRaw) used.add("raw");

  const labels = runs.map((run, index) => stageLabel(run, index));
  buildDetailedComparisonSheet(workbook, runs, labels);

  for (let index = 0; index < runs.length; index += 1) {
    const sheetName = safeSheetName(labels[index], used);
    buildDetailedStageSheet(workbook, runs[index], labels[index], sheetName);
  }

  buildTimelineSheet(workbook, runs, labels);
  buildErrorsSheet(workbook, runs, labels);
  buildHeatmapSheet(workbook, runs, labels);
  buildSloSheet(workbook, runs, labels);

  if (options.includeRaw) {
    const limit = Math.max(0, Math.floor(options.rawLimit ?? 5000));
    buildRawSheet(workbook, runs, labels, limit);
  }

  const raw = await workbook.xlsx.writeBuffer();
  return Buffer.from(raw as ArrayBuffer);
}
