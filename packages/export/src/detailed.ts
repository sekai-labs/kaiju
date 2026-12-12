import ExcelJS from "exceljs";
import type { Worksheet } from "exceljs";
import { Buffer } from "node:buffer";
import type { ScopeSummary } from "@kaiju/runner";
import { injectCharts, type ChartSeries, type ChartSpec } from "./chart.js";
import { endpointCalculationGuide, errorReferenceRowMap, friendlyErrorLabel, shortErrorSummary } from "./error-definitions.js";
import {
  classifyTimingBottleneck,
  runVerdict,
  safeSheetName,
  sortedStepIds,
  stageLabel,
  stepVerdict,
  targetRps,
  targetRpsLabel,
  targetVus,
} from "./helpers.js";
import { redactSecrets } from "./sanitize.js";
import type { ExportOptions, ExportRunData, PlanStepMeta } from "./types.js";
import {
  buildErrorReferenceSheet,
  buildErrorsSheet,
  buildRawSheet,
  buildSloSheet,
  buildTimelineSheet,
  putErrorRef,
  type ErrorRefMap,
} from "./workbook.js";

const NAVY = "FF1B365D";
const SLATE = "FF2C5282";
const SECTION = "FF334155";
const HEADER = "FF1B365D";
const WHITE = "FFFFFFFF";
const ZEBRA = "FFF8FAFC";
const META_LABEL = "FFEBF3FA";
const KPI_LABEL = "FFE2E8F0";
const BORDER_COLOR = "FFCBD5E1";

const INT = "#,##0";
const DEC = "#,##0.00";
const PCT = "0.00%";
const MS = '#,##0.00" ms"';
const BYTES = '#,##0" B"';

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
  options: { fill?: string; color?: string; bold?: boolean; align?: "left" | "right" | "center"; wrap?: boolean; size?: number } = {},
): ExcelJS.Cell {
  const cell = worksheet.getCell(row, column);
  cell.value = value;
  if (numFmt) cell.numFmt = numFmt;
  if (options.fill) cell.fill = fill(options.fill);
  cell.font = {
    name: "Calibri",
    size: options.size ?? 10,
    bold: options.bold === true,
    color: { argb: options.color ?? "FF0F172A" },
  };
  if (options.align || options.wrap) {
    cell.alignment = { horizontal: options.align ?? "left", vertical: "middle", wrapText: options.wrap === true };
  }
  return cell;
}

function border(cell: ExcelJS.Cell): void {
  cell.border = BORDER;
}

function bannerCell(worksheet: Worksheet, row: number, text: string, span: number, height = 28): void {
  worksheet.mergeCells(row, 1, row, Math.max(1, span));
  const cell = worksheet.getCell(row, 1);
  cell.value = text;
  cell.font = { name: "Calibri", bold: true, size: 14, color: { argb: WHITE } };
  cell.fill = fill(NAVY);
  cell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  worksheet.getRow(row).height = height;
}

function subtitleCell(worksheet: Worksheet, row: number, text: string, span: number): void {
  worksheet.mergeCells(row, 1, row, Math.max(1, span));
  const cell = worksheet.getCell(row, 1);
  cell.value = text;
  cell.font = { name: "Calibri", size: 10, color: { argb: "FFF8FAFC" } };
  cell.fill = fill(SLATE);
  cell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  worksheet.getRow(row).height = 20;
}

function sectionCell(worksheet: Worksheet, row: number, text: string, span: number): void {
  worksheet.mergeCells(row, 1, row, Math.max(1, span));
  const cell = worksheet.getCell(row, 1);
  cell.value = text;
  cell.font = { name: "Calibri", bold: true, size: 10.5, color: { argb: WHITE } };
  cell.fill = fill(SECTION);
  cell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  worksheet.getRow(row).height = 22;
}

function headerCells(worksheet: Worksheet, row: number, headers: string[]): void {
  headers.forEach((header, index) => {
    const cell = worksheet.getCell(row, index + 1);
    cell.value = header;
    cell.font = { name: "Calibri", bold: true, size: 10, color: { argb: WHITE } };
    cell.fill = fill(HEADER);
    cell.border = BORDER;
    cell.alignment = { horizontal: index === 0 ? "left" : "center", vertical: "middle", wrapText: true };
  });
  worksheet.getRow(row).height = 28;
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
  if (key === "ok" || key === "success" || key === "none" || key === "2xx" || key === "3xx") {
    return { bg: "FFDCFCE7", fg: "FF166534" };
  }
  if (key === "http_error" || key === "server_error" || key === "error" || key === "4xx" || key === "5xx") {
    return { bg: "FFFEE2E2", fg: "FF991B1B" };
  }
  if (key === "rate_limit" || key === "client_error") return { bg: "FFFEF3C7", fg: "FF92400E" };
  if (key === "timeout") return { bg: "FFFFEDD5", fg: "FF9A3412" };
  if (key === "transport_error" || key === "transport" || key === "network") {
    return { bg: "FFEDE9FE", fg: "FF5B21B6" };
  }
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

function categoryLabel(category: string): string {
  if (category === "ok" || category === "2xx") return "success";
  if (category === "3xx") return "redirect";
  if (category === "4xx") return "client_error";
  if (category === "5xx") return "server_error";
  if (category === "no-response") return "no_response";
  return category;
}

function statusJson(summary: ScopeSummary): string {
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(summary.status)) {
    if (value.count <= 0) continue;
    const normalized = normalizeStatus(key, value.category);
    counts[normalized] = (counts[normalized] ?? 0) + value.count;
  }
  if (summary.timeouts > 0 && counts.timeout === undefined) counts.timeout = summary.timeouts;
  const entries = Object.entries(counts).sort(([a], [b]) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  return `{${entries.map(([key, value]) => `"${key}": ${value}`).join(", ")}}`;
}

function statusText(summary: ScopeSummary): string {
  const entries = Object.entries(summary.status)
    .filter(([, value]) => value.count > 0)
    .map(([key, value]) => ({
      key: normalizeStatus(key, value.category),
      count: value.count,
      category: value.category,
    }));
  if (summary.timeouts > 0 && !entries.some((entry) => entry.key === "timeout")) {
    entries.push({ key: "timeout", count: summary.timeouts, category: "timeout" });
  }
  entries.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  if (entries.length === 0) return "None";
  return entries.map((entry) => `${entry.key}: ${entry.count} (${categoryLabel(entry.category)})`).join("\n");
}

function failureBreakdown(buckets: FailureCount[]): string {
  const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  if (total <= 0) return "None (0.00%)";
  return buckets
    .filter((bucket) => bucket.count > 0)
    .map((bucket) => {
      const pct = (bucket.count / total) * 100;
      const label = friendlyErrorLabel(bucket.status, bucket.category);
      return `${label}: ${bucket.count} of ${total} failures (${pct.toFixed(2)}%)`;
    })
    .join("\n");
}

interface EndpointRow {
  stepId: string;
  meta: PlanStepMeta | null;
  summary: ScopeSummary;
  successes: number;
  failureRate: number;
  /** Failure buckets reconciled to summary.failures, never to all response statuses. */
  failureBuckets: FailureCount[];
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
        failureBuckets: endpointFailureBuckets(stepId, summary, run.errors),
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

type FailureCount = Pick<FailureBucket, "status" | "category" | "count">;

function normalizeStatus(status: string, category?: string): string {
  // MetricsAggregator stores non-HTTP outcomes as their category and blocked
  // requests as "0"/auth; only legacy summaries used "0" for timeouts.
  if (status === "0" && category === "timeout") return "timeout";
  return status;
}

function isFailureCategory(category: string, status: string): boolean {
  const numeric = Number(status);
  if (category === "ok" || category === "2xx" || category === "3xx") return false;
  if (Number.isFinite(numeric) && numeric >= 200 && numeric < 400) return false;
  return true;
}

function allocateFailures(
  candidates: Array<{ status: string; category: string; count: number }>,
  target: number,
): Array<{ status: string; category: string; count: number }> {
  if (target <= 0) return [];
  const usable = candidates.filter((candidate) => candidate.count > 0);
  const total = usable.reduce((sum, candidate) => sum + candidate.count, 0);
  if (total === 0) return [{ status: "—", category: "unattributed", count: target }];
  if (total === target) return usable;
  if (total < target) {
    return [...usable, { status: "—", category: "unattributed", count: target - total }];
  }

  const scaled = usable.map((candidate) => {
    const exact = (candidate.count / total) * target;
    return { ...candidate, count: Math.floor(exact), fraction: exact - Math.floor(exact) };
  });
  let remainder = target - scaled.reduce((sum, candidate) => sum + candidate.count, 0);
  for (const candidate of [...scaled].sort(
    (a, b) =>
      b.fraction - a.fraction ||
      a.status.localeCompare(b.status, undefined, { numeric: true }) ||
      a.category.localeCompare(b.category),
  )) {
    if (remainder <= 0) break;
    candidate.count += 1;
    remainder -= 1;
  }
  return scaled
    .filter((candidate) => candidate.count > 0)
    .map(({ status, category, count }) => ({ status, category, count }));
}

function endpointFailureBuckets(
  stepId: string,
  summary: ScopeSummary,
  errors: ExportRunData["errors"],
): FailureCount[] {
  if (summary.failures <= 0) return [];
  const sampledStatuses = new Set(
    errors
      .filter((error) => error.stepId === stepId)
      .map((error) => normalizeStatus(String(error.status), error.category)),
  );
  const allCandidates = Object.entries(summary.status)
    .filter(([status, value]) => isFailureCategory(value.category, status))
    .map(([status, value]) => ({
      status: normalizeStatus(status, value.category),
      category: value.category,
      count: value.count,
    }));
  const sampledCandidates = allCandidates.filter((candidate) => sampledStatuses.has(candidate.status));
  const candidates = sampledCandidates.length > 0 ? sampledCandidates : allCandidates;
  return allocateFailures(candidates, summary.failures);
}

function failureDistribution(endpoints: EndpointRow[]): FailureBucket[] {
  const buckets = new Map<string, FailureBucket>();
  for (const endpoint of endpoints) {
    for (const bucket of endpoint.failureBuckets) {
      if (bucket.count <= 0) continue;
      const key = `${bucket.status}\u0000${bucket.category}`;
      const existing = buckets.get(key);
      if (existing) {
        existing.count += bucket.count;
        existing.endpoints.add(endpoint.stepId);
      } else {
        buckets.set(key, {
          status: bucket.status,
          category: bucket.category,
          count: bucket.count,
          endpoints: new Set([endpoint.stepId]),
        });
      }
    }
  }
  return [...buckets.values()].sort(
    (a, b) => b.count - a.count || a.status.localeCompare(b.status) || a.category.localeCompare(b.category),
  );
}

function writeStageMetadata(worksheet: Worksheet, run: ExportRunData, overall: ScopeSummary): void {
  const cells: Array<[string, Scalar, string?]> = [
    ["Execution Mode", run.run.mode],
    ["Plan VUs", targetVus(run, overall), INT],
    ["Duration", formatDuration(overall.durationSeconds)],
    ["Target RPS", targetRpsLabel(run)],
    ["Measured (s)", overall.durationSeconds, DEC],
    ["Warm-up (s)", run.run.warmupSeconds, INT],
    ["Thresholds", thresholdLabel(run)],
  ];
  cells.forEach(([label, value, numFmt], index) => {
    const labelCol = index * 2 + 1;
    const valueCol = labelCol + 1;
    const labelCell = put(worksheet, 3, labelCol, label, undefined, {
      fill: META_LABEL,
      color: "FF1E293B",
      bold: true,
      align: "left",
      size: 9.5,
    });
    border(labelCell);
    const valueCell = put(worksheet, 3, valueCol, value, numFmt, {
      fill: WHITE,
      color: "FF0F172A",
      align: typeof value === "number" ? "right" : "left",
    });
    border(valueCell);
  });
  worksheet.getRow(3).height = 22;
  worksheet.getRow(4).height = 8;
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
    { label: "Endpoints Tested", value: endpoints.length, fmt: INT, bg: "FFF8FAFC", fg: "FF0F172A" },
    { label: "Total Requests", value: overall.requests, fmt: INT, bg: "FFF8FAFC", fg: "FF0F172A" },
    { label: "Successes", value: successful, fmt: INT, bg: "FFDCFCE7", fg: "FF166534" },
    { label: "Failures", value: overall.failures, fmt: INT, bg: failPalette.bg, fg: failPalette.fg },
    { label: "Overall Failure %", value: failureRate, fmt: PCT, bg: failPalette.bg, fg: failPalette.fg },
    { label: "Aggregate Observed req/s", value: overall.rps, fmt: DEC, bg: "FFF8FAFC", fg: "FF0F172A" },
    { label: "Peak Endpoint p99 (ms)", value: p99, fmt: MS, bg: "FFF8FAFC", fg: "FF0F172A" },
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
      wrap: true,
      size: 9.5,
    });
    border(labelCell);
    worksheet.mergeCells(7, labelCol, 7, valueCol);
    const valueCell = put(worksheet, 7, labelCol, tile.value, tile.fmt, {
      fill: tile.bg,
      color: tile.fg,
      bold: true,
      align: "center",
    });
    valueCell.font = { name: "Calibri", bold: true, size: 13, color: { argb: tile.fg } };
    border(valueCell);
    valueCell.border = { ...BORDER, bottom: { style: "medium", color: { argb: BORDER_COLOR } } };
    for (const column of [labelCol, valueCol]) {
      border(worksheet.getCell(6, column));
      border(worksheet.getCell(7, column));
    }
  });
  worksheet.getRow(6).height = 22;
  worksheet.getRow(7).height = 28;
}

function writeFailureDistribution(
  worksheet: Worksheet,
  endpoints: EndpointRow[],
  totalFailures: number,
  startRow: number,
  refRows?: ErrorRefMap,
): { endRow: number; firstDataRow: number; lastDataRow: number; buckets: FailureBucket[] } {
  sectionCell(worksheet, startRow, "FAILURE DISTRIBUTION BY HTTP STATUS / ERROR CATEGORY", 7);
  const headerRow = startRow + 1;
  headerCells(worksheet, headerRow, [
    "Status Code",
    "Error Category",
    "Category Label",
    "Failure Count",
    "% of Total Failures",
    "Affected Endpoints",
    "Error Definition",
  ]);
  worksheet.getRow(headerRow).height = 24;

  const buckets = failureDistribution(endpoints);
  let row = headerRow + 1;
  const firstDataRow = row;
  if (buckets.length === 0) {
    put(worksheet, row, 1, "None", undefined, { fill: WHITE });
    put(worksheet, row, 2, "none", undefined, { fill: categoryPalette("none").bg, color: categoryPalette("none").fg, bold: true, align: "center" });
    put(worksheet, row, 3, "No failures (0)", undefined, { fill: WHITE });
    put(worksheet, row, 4, 0, INT, { fill: WHITE, align: "right" });
    put(worksheet, row, 5, 0, PCT, { fill: WHITE, align: "right" });
    put(worksheet, row, 6, 0, INT, { fill: WHITE, align: "right" });
    const defCell = putErrorRef(worksheet, row, 7, "None", "none", undefined, refRows);
    defCell.fill = fill(WHITE);
    for (let column = 1; column <= 7; column += 1) border(worksheet.getCell(row, column));
    worksheet.getRow(row).height = 24;
    row += 1;
  } else {
    buckets.forEach((bucket, index) => {
      const palette = categoryPalette(bucket.category);
      const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
      const summary = shortErrorSummary(bucket.status, bucket.category);
      put(worksheet, row, 1, bucket.status, undefined, { fill: rowFill });
      put(worksheet, row, 2, categoryLabel(bucket.category), undefined, {
        fill: palette.bg,
        color: palette.fg,
        bold: true,
        align: "center",
      });
      put(worksheet, row, 3, `${bucket.status} (${categoryLabel(bucket.category)})`, undefined, { fill: rowFill });
      put(worksheet, row, 4, bucket.count, INT, { fill: rowFill, align: "right" });
      put(worksheet, row, 5, totalFailures > 0 ? bucket.count / totalFailures : 0, PCT, {
        fill: rowFill,
        align: "right",
      });
      put(worksheet, row, 6, bucket.endpoints.size, INT, { fill: rowFill, align: "right" });
      const defCell = putErrorRef(worksheet, row, 7, bucket.status, bucket.category, undefined, refRows);
      defCell.fill = fill(rowFill);
      for (let column = 1; column <= 7; column += 1) border(worksheet.getCell(row, column));
      worksheet.getRow(row).height = Math.max(24, Math.ceil(summary.text.length / 26) * 14);
      row += 1;
    });
  }
  const lastDataRow = row - 1;

  const affected = endpoints.filter((endpoint) => endpoint.summary.failures > 0).length;
  put(worksheet, row, 1, "Total Failures", undefined, { fill: KPI_LABEL, bold: true });
  put(worksheet, row, 2, null, undefined, { fill: KPI_LABEL });
  put(worksheet, row, 3, null, undefined, { fill: KPI_LABEL });
  put(worksheet, row, 4, totalFailures, INT, { fill: KPI_LABEL, bold: true, align: "right" });
  put(worksheet, row, 5, totalFailures > 0 ? 1 : 0, PCT, { fill: KPI_LABEL, bold: true, align: "right" });
  put(worksheet, row, 6, affected, INT, { fill: KPI_LABEL, bold: true, align: "right" });
  put(worksheet, row, 7, null, undefined, { fill: KPI_LABEL });
  for (let column = 1; column <= 7; column += 1) border(worksheet.getCell(row, column));
  return { endRow: row, firstDataRow, lastDataRow, buckets };
}

function writeEndpointTable(
  worksheet: Worksheet,
  endpoints: EndpointRow[],
  totalFailures: number,
  startRow: number,
): number {
  sectionCell(worksheet, startRow, "ENDPOINT PERFORMANCE & FAILURE BREAKDOWN", 14);
  const headerRow = startRow + 1;
  headerCells(worksheet, headerRow, [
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
  ]);

  let row = headerRow + 1;
  if (endpoints.length === 0) {
    put(worksheet, row, 1, "No endpoint data recorded");
    worksheet.mergeCells(row, 1, row, 14);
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
      [summary.p50, MS, "right"],
      [summary.p95, MS, "right"],
      [summary.p99, MS, "right"],
      [share, PCT, "right"],
      [statusText(summary), undefined, "left"],
      [failureBreakdown(endpoint.failureBuckets), undefined, "left"],
    ];
    values.forEach(([value, numFmt, align], valueIndex) => {
      const cell = put(worksheet, row, valueIndex + 1, value, numFmt, { fill: rowFill, align, wrap: valueIndex >= 12 });
      border(cell);
      if (valueIndex === 5 || valueIndex === 6) {
        cell.fill = fill(palette.bg);
        cell.font = { bold: summary.failures > 0, color: { argb: palette.fg } };
      }
    });
    const statusLines = statusText(summary).split("\n").length;
    const breakdownLines = Math.max(1, endpoint.failureBuckets.length);
    worksheet.getRow(row).height = Math.max(34, Math.max(statusLines, breakdownLines) * 16 + 10);
    row += 1;
  });

  worksheet.autoFilter = `A${headerRow}:N${row - 1}`;
  return row - 1;
}

function writeEndpointCalculationGuide(worksheet: Worksheet, startRow: number, run: ExportRunData): number {
  sectionCell(
    worksheet,
    startRow,
    "CALCULATION METHODOLOGY & METRIC DEFINITIONS (ENDPOINT PERFORMANCE & FAILURE BREAKDOWN)",
    14,
  );
  const headerRow = startRow + 1;
  worksheet.mergeCells(headerRow, 1, headerRow, 3);
  worksheet.mergeCells(headerRow, 4, headerRow, 7);
  worksheet.mergeCells(headerRow, 8, headerRow, 14);
  const headerAssignments: Array<[number, string]> = [
    [1, "Column / Metric"],
    [4, "How It Is Calculated (Formula)"],
    [8, "Detailed Description & Interpretation"],
  ];
  for (const [col, title] of headerAssignments) {
    const cell = worksheet.getCell(headerRow, col);
    cell.value = title;
    cell.font = { name: "Calibri", bold: true, size: 10, color: { argb: WHITE } };
    cell.fill = fill(HEADER);
    cell.alignment = { horizontal: "left", vertical: "middle", wrapText: true };
  }
  for (let c = 1; c <= 14; c += 1) {
    const cell = worksheet.getCell(headerRow, c);
    cell.fill = fill(HEADER);
    border(cell);
  }
  worksheet.getRow(headerRow).height = 24;

  let row = headerRow + 1;
  endpointCalculationGuide(run).forEach((item, index) => {
    const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
    worksheet.mergeCells(row, 1, row, 3);
    worksheet.mergeCells(row, 4, row, 7);
    worksheet.mergeCells(row, 8, row, 14);
    put(worksheet, row, 1, item.metric, undefined, { fill: rowFill, bold: true, wrap: true });
    put(worksheet, row, 4, item.formula, undefined, { fill: rowFill, wrap: true });
    put(worksheet, row, 8, item.description, undefined, { fill: rowFill, wrap: true });
    for (let c = 1; c <= 14; c += 1) {
      const cell = worksheet.getCell(row, c);
      cell.fill = fill(rowFill);
      border(cell);
    }
    worksheet.getRow(row).height = Math.max(30, Math.ceil(item.description.length / 110) * 15);
    row += 1;
  });
  return row - 1;
}

function buildDetailedStageSheet(
  workbook: ExcelJS.Workbook,
  run: ExportRunData,
  label: string,
  sheetName: string,
  refRows?: ErrorRefMap,
): ChartSpec | null {
  const worksheet = workbook.addWorksheet(sheetName);
  const overall = run.summary.overall;
  const endpoints = endpointRows(run);
  const vus = targetVus(run, overall);
  const rps = targetRps(run);
  const heading = `API Benchmark Plan Report — ${vus > 0 ? `${vus} VUs` : "Load stage"}${
    rps !== null ? ` @ ${rps} req/s` : ""
  } (${formatDuration(overall.durationSeconds)})`;

  bannerCell(worksheet, 1, heading, 14);
  const subtitle = [
    `Target: ${redactSecrets(run.target) || "unspecified"}`,
    `Environment: ${run.run.environmentName ?? "—"}`,
    `Build: ${run.run.buildSha ?? "unknown"}`,
    `Started: ${run.run.startedAt ?? "n/a"}`,
    `Timeout: ${run.run.timeoutSeconds}s`,
  ];
  if (run.run.droppedIterations > 0) subtitle.push(`Dropped iterations (VU saturation): ${run.run.droppedIterations}`);
  subtitleCell(worksheet, 2, subtitle.join("  |  "), 14);
  writeStageMetadata(worksheet, run, overall);

  sectionCell(worksheet, 5, "KPI SUMMARY", 14);
  writeKpiTiles(worksheet, endpoints, overall);

  const distribution = writeFailureDistribution(worksheet, endpoints, overall.failures, 9, refRows);
  const endpointStart = Math.max(distribution.endRow + 2, 28);
  const endpointEnd = writeEndpointTable(worksheet, endpoints, overall.failures, endpointStart);
  writeEndpointCalculationGuide(worksheet, endpointEnd + 2, run);

  setWidths(worksheet, [16, 39, 48, 16, 18, 18, 30, 20, 16, 16, 16, 22, 42, 46]);

  const categories =
    distribution.buckets.length === 0
      ? ["No failures (0)"]
      : distribution.buckets.map((bucket) => `${bucket.status} (${categoryLabel(bucket.category)})`);
  const values = distribution.buckets.length === 0 ? [0] : distribution.buckets.map((bucket) => bucket.count);
  const lastRow = distribution.buckets.length === 0 ? distribution.firstDataRow : distribution.lastDataRow;
  const series: ChartSeries = {
    name: "Failure Count",
    headerRow: 10,
    headerColumn: "D",
    firstRow: distribution.firstDataRow,
    lastRow,
    valueColumn: "D",
    categoryColumn: "C",
    categories,
    values,
  };
  return {
    sheetIndex: workbook.worksheets.length,
    sheetName,
    title: "Failure Distribution by HTTP Status / Error Category",
    series: [series],
    anchorCol: 7,
    anchorRow: 8,
    xTitle: "HTTP Status / Error Category",
    yTitle: "Failure Count",
    varyColors: true,
  };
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

function stageSeries(
  plans: PlanTotals[],
  headerRow: number,
  firstRow: number,
  lastRow: number,
  column: string,
  name: string,
  pick: (plan: PlanTotals) => number | null,
): ChartSeries {
  return {
    name,
    headerRow,
    headerColumn: column,
    firstRow,
    lastRow,
    valueColumn: column,
    categories: plans.map((plan) => plan.label),
    values: plans.map((plan) => pick(plan) ?? 0),
  };
}

function buildDetailedComparisonSheet(
  workbook: ExcelJS.Workbook,
  runs: ExportRunData[],
  labels: string[],
): { worksheet: Worksheet; charts: ChartSpec[] } {
  const worksheet = workbook.addWorksheet("Plan comparison");
  const plans = runs.map((run, index) => planTotals(run, labels[index]));
  const targets = Array.from(new Set(runs.map((run) => redactSecrets(run.target)).filter(Boolean)));

  bannerCell(worksheet, 1, "API Benchmark — Rate Plan Comparison", 18);
  subtitleCell(
    worksheet,
    2,
    `Target: ${targets.join(", ") || "unspecified"}  |  Plans compared: ${plans.length}  |  Note: Stage Target RPS (e.g., 50 VUs / 100 RPS) is the aggregate rate shared across all VUs & endpoints, not per-endpoint or per-VU.`,
    18,
  );
  worksheet.getRow(3).height = 8;

  sectionCell(worksheet, 4, "STAGE SUMMARY", 11);
  const stageHeader = 5;
  headerCells(worksheet, stageHeader, [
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
  ]);
  worksheet.getRow(stageHeader).height = 26;

  let row = stageHeader + 1;
  const firstStageRow = row;
  plans.forEach((plan, index) => {
    const failureRate = plan.requests > 0 ? plan.failures / plan.requests : 0;
    const palette = severity(plan.failures, failureRate);
    const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
    const values: Array<[Scalar, string | undefined, "left" | "right" | "center"]> = [
      [plan.label, undefined, "left"],
      [targetVus(plan.run, plan.overall), INT, "right"],
      [targetRpsLabel(plan.run), "#,##0.##", "right"],
      [plan.requests, INT, "right"],
      [plan.successes, INT, "right"],
      [plan.failures, INT, "right"],
      [plan.timeouts, INT, "right"],
      [plan.dropped, INT, "right"],
      [plan.observedRps, DEC, "right"],
      [plan.peakP95, DEC, "right"],
      [plan.peakP99, DEC, "right"],
    ];
    values.forEach(([value, numFmt, align], valueIndex) => {
      const cell = put(worksheet, row, valueIndex + 1, value, numFmt, { fill: rowFill, align });
      border(cell);
      if (valueIndex === 4) cell.fill = fill("FFDCFCE7");
      if (valueIndex === 5) {
        cell.fill = fill(palette.bg);
        cell.font = { bold: plan.failures > 0, color: { argb: palette.fg } };
      }
    });
    worksheet.getRow(row).height = 20;
    row += 1;
  });
  const lastStageRow = row - 1;

  const chartAnchorRow = Math.max(18, lastStageRow + 2);
  const endpointHeader = Math.max(40, chartAnchorRow + 18);
  sectionCell(worksheet, endpointHeader - 1, "ENDPOINT COMPARISON ACROSS STAGES", 18);
  headerCells(worksheet, endpointHeader, [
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
  ]);
  row = endpointHeader + 1;

  let endpointRowsWritten = 0;
  plans.forEach((plan) => {
    for (const endpoint of plan.endpoints) {
      const summary = endpoint.summary;
      const share = plan.failures > 0 ? summary.failures / plan.failures : 0;
      const palette = severity(summary.failures, endpoint.failureRate);
      const rowFill = endpointRowsWritten % 2 === 1 ? ZEBRA : WHITE;
      const values: Array<[Scalar, string | undefined, "left" | "right" | "center"]> = [
        [targetVus(plan.run, plan.overall), INT, "right"],
        [formatDuration(summary.durationSeconds), undefined, "left"],
        [targetRpsLabel(plan.run), "#,##0.##", "right"],
        [endpoint.meta?.method ?? "—", undefined, "left"],
        [redactSecrets(endpoint.meta?.path ?? endpoint.stepId), undefined, "left"],
        [redactSecrets(endpoint.meta?.name ?? ""), undefined, "left"],
        [summary.requests, INT, "right"],
        [endpoint.successes, INT, "right"],
        [summary.failures, INT, "right"],
        [endpoint.failureRate, PCT, "right"],
        [share, PCT, "right"],
        [summary.rps, DEC, "right"],
        [summary.p50, MS, "right"],
        [summary.p95, MS, "right"],
        [summary.p99, MS, "right"],
        [statusJson(summary), undefined, "left"],
        [summary.timeouts, INT, "right"],
        [plan.dropped, INT, "right"],
      ];
      values.forEach(([value, numFmt, align], valueIndex) => {
        const cell = put(worksheet, row, valueIndex + 1, value, numFmt, { fill: rowFill, align });
        border(cell);
        if (valueIndex === 7) cell.fill = fill("FFDCFCE7");
        if (valueIndex === 8 || valueIndex === 9) {
          cell.fill = fill(palette.bg);
          cell.font = { bold: summary.failures > 0, color: { argb: palette.fg } };
        }
      });
      const statusLines = statusText(summary).split("\n").length;
    const breakdownLines = Math.max(1, endpoint.failureBuckets.length);
    worksheet.getRow(row).height = Math.max(34, Math.max(statusLines, breakdownLines) * 16 + 10);
      row += 1;
      endpointRowsWritten += 1;
    }
  });

  if (endpointRowsWritten === 0) {
    put(worksheet, row, 1, "No endpoint data recorded");
    worksheet.mergeCells(row, 1, row, 18);
    row += 1;
  } else {
    worksheet.autoFilter = `A${endpointHeader}:R${row - 1}`;
  }

  setWidths(worksheet, [15, 12, 13, 12, 39, 48, 12, 21, 27, 24, 24, 21, 21, 21, 21, 38, 12, 21]);

  const charts: ChartSpec[] =
    plans.length === 0
      ? []
      : [
          {
            sheetIndex: 1,
            sheetName: "Plan comparison",
            title: "Stage Outcomes (Successes, Failures, Timeouts)",
            series: [
              stageSeries(plans, stageHeader, firstStageRow, lastStageRow, "E", "Successes", (plan) => plan.successes),
              stageSeries(plans, stageHeader, firstStageRow, lastStageRow, "F", "Failures", (plan) => plan.failures),
              stageSeries(plans, stageHeader, firstStageRow, lastStageRow, "G", "Timeouts", (plan) => plan.timeouts),
            ],
            anchorCol: 0,
            anchorRow: chartAnchorRow,
            xTitle: "Stage",
            yTitle: "Count",
          },
          {
            sheetIndex: 1,
            sheetName: "Plan comparison",
            title: "Latency Scaling by Stage (Peak p95 & p99 ms)",
            series: [
              stageSeries(plans, stageHeader, firstStageRow, lastStageRow, "J", "Peak p95 ms", (plan) => plan.peakP95),
              stageSeries(plans, stageHeader, firstStageRow, lastStageRow, "K", "Peak p99 ms", (plan) => plan.peakP99),
            ],
            anchorCol: 8,
            anchorRow: chartAnchorRow,
            xTitle: "Stage",
            yTitle: "Latency (ms)",
          },
        ];
  return { worksheet, charts };
}

interface RecommendationRow {
  priority: "HIGH" | "MEDIUM" | "INFO";
  area: string;
  stage: string;
  finding: string;
  action: string;
}

function sloDeltaText(metric: string, target: number, actual: number | null): string {
  if (actual === null || !Number.isFinite(actual)) return "n/a";
  const diff = actual - target;
  const sign = diff >= 0 ? "+" : "";
  if (metric === "errorRate" || metric === "timeoutRate") {
    return `${sign}${(diff * 100).toFixed(2)}%`;
  }
  if (metric === "rps") return `${sign}${diff.toFixed(2)} req/s`;
  if (metric === "droppedIterations") return `${sign}${Math.round(diff)}`;
  return `${sign}${diff.toFixed(2)} ms`;
}

function buildRecommendations(plans: PlanTotals[]): RecommendationRow[] {
  const recs: RecommendationRow[] = [];

  for (const plan of plans) {
    const label = plan.label;
    const dropped = plan.dropped;
    if (plan.run.run.generatorLimited || dropped > 0) {
      const evidence = plan.run.summary.generatorEvidence.join("; ") || `${dropped} dropped iterations`;
      recs.push({
        priority: "HIGH",
        area: "Load Generator",
        stage: label,
        finding: `Generator saturation detected (${evidence}).`,
        action: "Increase max VUs / pre-allocated VUs or distribute load across multiple agents before trusting latency numbers.",
      });
    }

    const target = targetRps(plan.run);
    if (target !== null && target > 0 && plan.observedRps < target * 0.9) {
      const pctShort = (((target - plan.observedRps) / target) * 100).toFixed(1);
      recs.push({
        priority: "HIGH",
        area: "Throughput",
        stage: label,
        finding: `Observed ${plan.observedRps.toFixed(2)} req/s is ${pctShort}% below target ${target} req/s.`,
        action: plan.run.run.generatorLimited
          ? "Resolve generator saturation so target arrival rate can be sustained."
          : "Server backpressure or slow responses are throttling throughput; inspect slowest endpoints and connection pools.",
      });
    }

    const failedSlos = plan.run.summary.verdict.slos.filter((slo) => !slo.passed);
    if (failedSlos.length > 0) {
      const worst = failedSlos[0];
      recs.push({
        priority: "HIGH",
        area: "SLO Compliance",
        stage: label,
        finding: `${failedSlos.length} SLO(s) failed (e.g., ${worst.id} [${worst.scope}]: ${worst.metric} ${worst.op} ${formatThresholdValue(worst.metric, worst.target)}, actual ${worst.actual !== null ? formatThresholdValue(worst.metric, worst.actual) : "n/a"}).`,
        action: "Prioritize optimizing the failing scope/metric to bring actual values within SLO budget.",
      });
    }

    const worstFailure = [...plan.endpoints]
      .filter((ep) => ep.summary.failures > 0)
      .sort((a, b) => b.failureRate - a.failureRate || b.summary.failures - a.summary.failures)[0];
    if (worstFailure && (worstFailure.failureRate > 0.01 || worstFailure.summary.timeouts > 0)) {
      const path = redactSecrets(worstFailure.meta?.path ?? worstFailure.stepId);
      recs.push({
        priority: "HIGH",
        area: "Reliability",
        stage: label,
        finding: `${worstFailure.meta?.method ?? ""} ${path} failed ${(worstFailure.failureRate * 100).toFixed(2)}% (${worstFailure.summary.failures} failures, ${worstFailure.summary.timeouts} timeouts).`.trim(),
        action: "Inspect the Errors sheet for top Error Signatures and check server logs / upstream dependencies for this endpoint.",
      });
    }

    const timing = classifyTimingBottleneck(plan.overall.timing);
    if (timing.phase === "waiting" && (plan.overall.timing.waiting ?? 0) > 100) {
      recs.push({
        priority: "MEDIUM",
        area: "Latency (TTFB)",
        stage: label,
        finding: `Server waiting time dominates (${timing.detail}).`,
        action: "Profile database queries, N+1 calls, downstream RPCs, and add caching or async processing on slow endpoints.",
      });
    } else if (timing.phase === "handshake") {
      recs.push({
        priority: "MEDIUM",
        area: "Network / TLS",
        stage: label,
        finding: `TCP/TLS handshake overhead is elevated (${timing.detail}).`,
        action: "Verify HTTP keep-alive, connection pooling, and TLS session resumption on load balancers/upstream servers.",
      });
    } else if (timing.phase === "receiving") {
      recs.push({
        priority: "MEDIUM",
        area: "Payload Size",
        stage: label,
        finding: `Response transfer time dominates (${timing.detail}).`,
        action: "Enable gzip/brotli compression, trim unused JSON fields, or paginate large responses.",
      });
    }
  }

  if (recs.length === 0) {
    recs.push({
      priority: "INFO",
      area: "Overall Health",
      stage: "All stages",
      finding: "All SLOs passed with 0% generator saturation and no high-failure endpoints.",
      action: "Consider increasing target RPS/VUs in a follow-up stage to identify the service's saturation point.",
    });
  }
  return recs;
}

function buildDiagnosticsSheet(workbook: ExcelJS.Workbook, runs: ExportRunData[], labels: string[]): void {
  const worksheet = workbook.addWorksheet("Diagnostics");
  const plans = runs.map((run, index) => planTotals(run, labels[index]));
  const span = 9;

  bannerCell(worksheet, 1, "API Benchmark — Actionable Diagnostics & Recommendations", span);
  subtitleCell(worksheet, 2, `Stages analyzed: ${plans.length}  |  Generated from SLO verdicts, generator telemetry, endpoint tails & timing phases`, span);
  worksheet.getRow(3).height = 8;

  // 1. Actionable Recommendations
  let row = 4;
  sectionCell(worksheet, row, "ACTIONABLE RECOMMENDATIONS (WHAT TO IMPROVE)", span);
  row += 1;
  headerCells(worksheet, row, ["Priority", "Area", "Stage", "Finding", "Recommended Action"]);
  worksheet.mergeCells(row, 4, row, 5);
  worksheet.mergeCells(row, 6, row, 9);
  row += 1;
  const recs = buildRecommendations(plans);
  recs.forEach((rec, index) => {
    const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
    const prioPalette =
      rec.priority === "HIGH"
        ? { bg: "FFFEE2E2", fg: "FF991B1B" }
        : rec.priority === "MEDIUM"
          ? { bg: "FFFEF3C7", fg: "FF92400E" }
          : { bg: "FFDCFCE7", fg: "FF166534" };
    put(worksheet, row, 1, rec.priority, undefined, { fill: prioPalette.bg, color: prioPalette.fg, bold: true, align: "center" });
    put(worksheet, row, 2, rec.area, undefined, { fill: rowFill, bold: true });
    put(worksheet, row, 3, rec.stage, undefined, { fill: rowFill });
    worksheet.mergeCells(row, 4, row, 5);
    put(worksheet, row, 4, rec.finding, undefined, { fill: rowFill, wrap: true });
    worksheet.mergeCells(row, 6, row, 9);
    put(worksheet, row, 6, rec.action, undefined, { fill: rowFill, wrap: true });
    for (let c = 1; c <= span; c += 1) border(worksheet.getCell(row, c));
    worksheet.getRow(row).height = 30;
    row += 1;
  });

  row += 1;
  // 2. Generator Health & Overall Verdict
  sectionCell(worksheet, row, "OVERALL VERDICT & GENERATOR HEALTH", span);
  row += 1;
  headerCells(worksheet, row, [
    "Stage",
    "Verdict",
    "Generator Limited",
    "Dropped Iterations",
    "Target RPS",
    "Observed req/s",
    "RPS Gap",
    "Timing Bottleneck",
    "Generator Evidence",
  ]);
  row += 1;
  plans.forEach((plan, index) => {
    const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
    const verdict = runVerdict(plan.run);
    const vPalette = verdict === "PASS" ? { bg: "FFDCFCE7", fg: "FF166534" } : verdict === "FAIL" ? { bg: "FFFEE2E2", fg: "FF991B1B" } : { bg: "FFFEF3C7", fg: "FF92400E" };
    const target = targetRps(plan.run);
    const gap = target !== null ? plan.observedRps - target : null;
    const timing = classifyTimingBottleneck(plan.overall.timing);
    const evidence = plan.run.summary.generatorEvidence.join("; ") || "None";

    put(worksheet, row, 1, plan.label, undefined, { fill: rowFill, bold: true });
    put(worksheet, row, 2, verdict, undefined, { fill: vPalette.bg, color: vPalette.fg, bold: true, align: "center" });
    put(worksheet, row, 3, plan.run.run.generatorLimited ? "YES" : "NO", undefined, {
      fill: plan.run.run.generatorLimited ? "FFFEE2E2" : "FFDCFCE7",
      color: plan.run.run.generatorLimited ? "FF991B1B" : "FF166534",
      bold: true,
      align: "center",
    });
    put(worksheet, row, 4, plan.dropped, INT, { fill: rowFill, align: "right" });
    put(worksheet, row, 5, targetRpsLabel(plan.run), "#,##0.##", { fill: rowFill, align: "right" });
    put(worksheet, row, 6, plan.observedRps, DEC, { fill: rowFill, align: "right" });
    put(worksheet, row, 7, gap, DEC, { fill: rowFill, align: "right" });
    put(worksheet, row, 8, `${timing.label} (${timing.detail})`, undefined, { fill: rowFill, wrap: true });
    put(worksheet, row, 9, evidence, undefined, { fill: rowFill, wrap: true });
    for (let c = 1; c <= span; c += 1) border(worksheet.getCell(row, c));
    worksheet.getRow(row).height = 24;
    row += 1;
  });

  row += 1;
  // 3. Failed SLOs
  sectionCell(worksheet, row, "FAILED SLOS (TARGET VS. ACTUAL DELTA)", span);
  row += 1;
  headerCells(worksheet, row, [
    "Stage",
    "SLO ID",
    "Scope",
    "Metric",
    "Op",
    "Target",
    "Actual",
    "Delta",
    "Note / Description",
  ]);
  row += 1;
  const failedSlos = plans.flatMap((plan) =>
    plan.run.summary.verdict.slos
      .filter((slo) => !slo.passed)
      .map((slo) => ({ stage: plan.label, slo })),
  );
  if (failedSlos.length === 0) {
    put(worksheet, row, 1, "All SLOs passed", undefined, { fill: "FFDCFCE7", color: "FF166534", bold: true });
    worksheet.mergeCells(row, 1, row, span);
    for (let c = 1; c <= span; c += 1) border(worksheet.getCell(row, c));
    row += 1;
  } else {
    failedSlos.forEach(({ stage, slo }, index) => {
      const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
      put(worksheet, row, 1, stage, undefined, { fill: rowFill });
      put(worksheet, row, 2, slo.id, undefined, { fill: rowFill, bold: true });
      put(worksheet, row, 3, slo.scope, undefined, { fill: rowFill });
      put(worksheet, row, 4, slo.metric, undefined, { fill: rowFill });
      put(worksheet, row, 5, slo.op, undefined, { fill: rowFill, align: "center" });
      put(worksheet, row, 6, formatThresholdValue(slo.metric, slo.target), undefined, { fill: rowFill, align: "right" });
      put(worksheet, row, 7, slo.actual !== null ? formatThresholdValue(slo.metric, slo.actual) : "n/a", undefined, {
        fill: "FFFEE2E2",
        color: "FF991B1B",
        bold: true,
        align: "right",
      });
      put(worksheet, row, 8, sloDeltaText(slo.metric, slo.target, slo.actual), undefined, { fill: rowFill, align: "right" });
      put(worksheet, row, 9, slo.note ?? slo.description ?? "", undefined, { fill: rowFill, wrap: true });
      for (let c = 1; c <= span; c += 1) border(worksheet.getCell(row, c));
      worksheet.getRow(row).height = 22;
      row += 1;
    });
  }

  row += 1;
  // 4. Top Slowest Endpoints
  sectionCell(worksheet, row, "TOP SLOWEST ENDPOINTS (BY P95 / P99)", span);
  row += 1;
  headerCells(worksheet, row, [
    "Stage",
    "Method",
    "Endpoint",
    "Requests",
    "p95 ms",
    "p99 ms",
    "Avg ms",
    "Step Verdict",
    "Dominant Timing Phase",
  ]);
  row += 1;
  const slowest = plans
    .flatMap((plan) => plan.endpoints.map((ep) => ({ stage: plan.label, run: plan.run, ep })))
    .sort((a, b) => (b.ep.summary.p95 ?? b.ep.summary.p99 ?? 0) - (a.ep.summary.p95 ?? a.ep.summary.p99 ?? 0))
    .slice(0, 5);
  if (slowest.length === 0) {
    put(worksheet, row, 1, "No endpoint data recorded");
    worksheet.mergeCells(row, 1, row, span);
    row += 1;
  } else {
    slowest.forEach(({ stage, run, ep }, index) => {
      const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
      const timing = classifyTimingBottleneck(ep.summary.timing);
      put(worksheet, row, 1, stage, undefined, { fill: rowFill });
      put(worksheet, row, 2, ep.meta?.method ?? "—", undefined, { fill: rowFill });
      put(worksheet, row, 3, redactSecrets(ep.meta?.path ?? ep.stepId), undefined, { fill: rowFill });
      put(worksheet, row, 4, ep.summary.requests, INT, { fill: rowFill, align: "right" });
      put(worksheet, row, 5, ep.summary.p95, MS, { fill: rowFill, align: "right", bold: true });
      put(worksheet, row, 6, ep.summary.p99, MS, { fill: rowFill, align: "right" });
      put(worksheet, row, 7, ep.summary.avg, MS, { fill: rowFill, align: "right" });
      put(worksheet, row, 8, stepVerdict(run, ep.stepId), undefined, { fill: rowFill, align: "center" });
      put(worksheet, row, 9, `${timing.label} (${timing.detail})`, undefined, { fill: rowFill, wrap: true });
      for (let c = 1; c <= span; c += 1) border(worksheet.getCell(row, c));
      worksheet.getRow(row).height = 22;
      row += 1;
    });
  }

  row += 1;
  // 5. Top Highest-Failure Endpoints
  sectionCell(worksheet, row, "TOP HIGHEST-FAILURE ENDPOINTS", span);
  row += 1;
  headerCells(worksheet, row, [
    "Stage",
    "Method",
    "Endpoint",
    "Requests",
    "Failures",
    "Failure %",
    "Timeouts",
    "Step Verdict",
    "Failure Breakdown",
  ]);
  row += 1;
  const failing = plans
    .flatMap((plan) => plan.endpoints.filter((ep) => ep.summary.failures > 0).map((ep) => ({ stage: plan.label, run: plan.run, ep })))
    .sort((a, b) => b.ep.failureRate - a.ep.failureRate || b.ep.summary.failures - a.ep.summary.failures)
    .slice(0, 5);
  if (failing.length === 0) {
    put(worksheet, row, 1, "No endpoint failures recorded", undefined, { fill: "FFDCFCE7", color: "FF166534", bold: true });
    worksheet.mergeCells(row, 1, row, span);
    for (let c = 1; c <= span; c += 1) border(worksheet.getCell(row, c));
    row += 1;
  } else {
    failing.forEach(({ stage, run, ep }, index) => {
      const rowFill = index % 2 === 1 ? ZEBRA : WHITE;
      const palette = severity(ep.summary.failures, ep.failureRate);
      put(worksheet, row, 1, stage, undefined, { fill: rowFill });
      put(worksheet, row, 2, ep.meta?.method ?? "—", undefined, { fill: rowFill });
      put(worksheet, row, 3, redactSecrets(ep.meta?.path ?? ep.stepId), undefined, { fill: rowFill });
      put(worksheet, row, 4, ep.summary.requests, INT, { fill: rowFill, align: "right" });
      put(worksheet, row, 5, ep.summary.failures, INT, { fill: palette.bg, color: palette.fg, bold: true, align: "right" });
      put(worksheet, row, 6, ep.failureRate, PCT, { fill: palette.bg, color: palette.fg, bold: true, align: "right" });
      put(worksheet, row, 7, ep.summary.timeouts, INT, { fill: rowFill, align: "right" });
      put(worksheet, row, 8, stepVerdict(run, ep.stepId), undefined, { fill: rowFill, align: "center" });
      put(worksheet, row, 9, failureBreakdown(ep.failureBuckets), undefined, { fill: rowFill, wrap: true });
      for (let c = 1; c <= span; c += 1) border(worksheet.getCell(row, c));
      worksheet.getRow(row).height = Math.max(26, ep.failureBuckets.length * 16 + 10);
      row += 1;
    });
  }

  setWidths(worksheet, [16, 18, 30, 16, 14, 16, 16, 18, 46]);
  worksheet.views = [{ state: "frozen", ySplit: 2 }];
}

function buildTimingPayloadSheet(workbook: ExcelJS.Workbook, runs: ExportRunData[], labels: string[]): void {
  const worksheet = workbook.addWorksheet("Timing & Payload");
  const span = 19;
  bannerCell(worksheet, 1, "API Benchmark — Endpoint Timing Breakdowns & Payload Sizes", span);
  subtitleCell(worksheet, 2, "Average k6 timing phases (blocked, connecting, TLS, sending, waiting/TTFB, receiving), tail stats, and payload sizes", span);
  worksheet.getRow(3).height = 8;

  const headerRow = 4;
  headerCells(worksheet, headerRow, [
    "Stage",
    "Method",
    "Endpoint",
    "Step Verdict",
    "Requests",
    "Timeouts",
    "Avg ms",
    "p90 ms",
    "p95 ms",
    "Max ms",
    "Blocked ms",
    "Connect ms",
    "TLS ms",
    "Send ms",
    "Wait (TTFB) ms",
    "Receive ms",
    "Avg Req Size",
    "Avg Resp Size",
    "Timing Bottleneck",
  ]);

  let row = headerRow + 1;
  let written = 0;
  runs.forEach((run, index) => {
    const label = labels[index];
    for (const ep of endpointRows(run)) {
      const s = ep.summary;
      const t = s.timing;
      const timing = classifyTimingBottleneck(t);
      const rowFill = written % 2 === 1 ? ZEBRA : WHITE;
      const verdict = stepVerdict(run, ep.stepId);
      const values: Array<[Scalar, string | undefined, "left" | "right" | "center"]> = [
        [label, undefined, "left"],
        [ep.meta?.method ?? "—", undefined, "left"],
        [redactSecrets(ep.meta?.path ?? ep.stepId), undefined, "left"],
        [verdict, undefined, "center"],
        [s.requests, INT, "right"],
        [s.timeouts, INT, "right"],
        [s.avg, MS, "right"],
        [s.p90, MS, "right"],
        [s.p95, MS, "right"],
        [s.max, MS, "right"],
        [t.blocked ?? null, MS, "right"],
        [t.connecting ?? null, MS, "right"],
        [t.tls ?? null, MS, "right"],
        [t.sending ?? null, MS, "right"],
        [t.waiting ?? null, MS, "right"],
        [t.receiving ?? null, MS, "right"],
        [s.requestSizeAvg, BYTES, "right"],
        [s.responseSizeAvg, BYTES, "right"],
        [`${timing.label} (${timing.detail})`, undefined, "left"],
      ];
      values.forEach(([value, numFmt, align], valueIndex) => {
        const cell = put(worksheet, row, valueIndex + 1, value, numFmt, { fill: rowFill, align });
        border(cell);
        if (valueIndex === 3 && (verdict === "PASS" || verdict === "FAIL")) {
          cell.fill = fill(verdict === "PASS" ? "FFDCFCE7" : "FFFEE2E2");
          cell.font = { bold: true, color: { argb: verdict === "PASS" ? "FF166534" : "FF991B1B" } };
        }
      });
      worksheet.getRow(row).height = 22;
      row += 1;
      written += 1;
    }
  });

  if (written > 0) {
    worksheet.autoFilter = `A${headerRow}:S${row - 1}`;
  }
  setWidths(worksheet, [16, 10, 34, 13, 12, 11, 13, 13, 13, 13, 13, 13, 13, 13, 15, 13, 14, 14, 38]);
  worksheet.views = [{ state: "frozen", ySplit: headerRow }];
}

/**
 * Builds the detailed benchmark workbook: a plan comparison sheet, one
 * report-style sheet per run with native charts, plus Diagnostics,
 * Timing & Payload, SLO verdict, Errors, Timeline, and optional Raw.
 */
export async function buildDetailedWorkbook(
  runs: ExportRunData[],
  options: ExportOptions = {},
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "kaiju";
  workbook.title = "kaiju benchmark export";
  workbook.created = new Date();

  const used = new Set<string>([
    "plan comparison",
    "diagnostics",
    "timing & payload",
    "slo verdict",
    "errors",
    "error reference",
    "timeline",
  ]);
  if (options.includeRaw) used.add("raw");

  const refRows = errorReferenceRowMap();
  const labels = runs.map((run, index) => stageLabel(run, index));
  const comparison = buildDetailedComparisonSheet(workbook, runs, labels);
  const charts = [...comparison.charts];

  for (let index = 0; index < runs.length; index += 1) {
    const sheetName = safeSheetName(labels[index], used);
    const chart = buildDetailedStageSheet(workbook, runs[index], labels[index], sheetName, refRows);
    if (chart) charts.push(chart);
  }

  buildDiagnosticsSheet(workbook, runs, labels);
  buildTimingPayloadSheet(workbook, runs, labels);
  buildSloSheet(workbook, runs, labels);
  buildErrorsSheet(workbook, runs, labels, { includeSignatures: true, refRows });
  buildErrorReferenceSheet(workbook);
  buildTimelineSheet(workbook, runs, labels);

  if (options.includeRaw) {
    const limit = Math.max(0, Math.floor(options.rawLimit ?? 5000));
    buildRawSheet(workbook, runs, labels, limit);
  }

  const raw = await workbook.xlsx.writeBuffer();
  const buffer = Buffer.from(raw as ArrayBuffer);
  return injectCharts(buffer, charts);
}
