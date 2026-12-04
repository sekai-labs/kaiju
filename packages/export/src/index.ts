import type { ExportOptions, ExportRunData } from "./types.js";
import { buildClassicWorkbook } from "./workbook.js";
import { buildDetailedWorkbook } from "./detailed.js";

export type {
  ExportError,
  ExportOptions,
  ExportRunData,
  PlanStepMeta,
  TimelinePoint,
} from "./types.js";
export { buildClassicWorkbook } from "./workbook.js";
export { buildDetailedWorkbook } from "./detailed.js";
export { buildCsv } from "./csv.js";
export { buildJson } from "./json.js";
export { observedRpm, targetRpsLabel } from "./helpers.js";

/** Builds the report-style workbook by default; pass `template: "classic"` for the legacy layout. */
export async function buildWorkbook(
  runs: ExportRunData[],
  options: ExportOptions = {},
): Promise<Buffer> {
  if (options.template === "classic") return buildClassicWorkbook(runs, options);
  return buildDetailedWorkbook(runs, options);
}
