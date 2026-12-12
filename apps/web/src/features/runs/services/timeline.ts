import type { ErrorSample, StepRow, TimelinePoint } from "../../../shared/api/types";

export interface TimelineRange {
  startIndex: number;
  endIndex: number;
  startPercent: number;
  endPercent: number;
  from: string | null;
  to: string | null;
  points: TimelinePoint[];
  full: boolean;
}

/**
 * Convert an ECharts dataZoom percentage window into concrete timeline points.
 * Percentages are clamped, swapped when reversed, and the index range is inclusive.
 */
export function selectTimelineRange(items: TimelinePoint[], startPercent: number, endPercent: number): TimelineRange {
  const count = items.length;
  if (count === 0) {
    return { startIndex: 0, endIndex: -1, startPercent: 0, endPercent: 100, from: null, to: null, points: [], full: true };
  }
  const clamp = (value: number) => Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
  const low = Math.min(clamp(startPercent), clamp(endPercent));
  const high = Math.max(clamp(startPercent), clamp(endPercent));
  const startIndex = Math.min(count - 1, Math.max(0, Math.round((low / 100) * (count - 1))));
  const endIndex = Math.min(count - 1, Math.max(startIndex, Math.round((high / 100) * (count - 1))));
  const points = items.slice(startIndex, endIndex + 1);
  const full = startIndex === 0 && endIndex === count - 1;
  return {
    startIndex,
    endIndex,
    startPercent: low,
    endPercent: high,
    from: points[0]?.ts ?? null,
    to: points[points.length - 1]?.ts ?? null,
    points,
    full,
  };
}

export function fullTimelineRange(items: TimelinePoint[]): TimelineRange {
  return selectTimelineRange(items, 0, 100);
}

/**
 * Filter the endpoint table to steps with at least one error sample inside the
 * selected time window. The API exposes step summaries for the whole run, so
 * error samples are the only per-step, time-stamped data available to filter on.
 */
export function filterStepsByRange(steps: StepRow[], errors: ErrorSample[], range: TimelineRange): StepRow[] {
  if (range.full || steps.length === 0) return steps;
  const from = range.from ? new Date(range.from).getTime() : Number.NEGATIVE_INFINITY;
  const to = range.to ? new Date(range.to).getTime() : Number.POSITIVE_INFINITY;
  const ids = new Set(
    errors
      .filter((error) => {
        const ts = new Date(error.ts).getTime();
        return Number.isFinite(ts) && ts >= from && ts <= to && error.stepId;
      })
      .map((error) => error.stepId as string),
  );
  return steps.filter((step) => ids.has(step.stepId));
}

export function countRangeErrors(errors: ErrorSample[], range: TimelineRange): number {
  if (!range.from || !range.to) return errors.length;
  const from = new Date(range.from).getTime();
  const to = new Date(range.to).getTime();
  return errors.filter((error) => {
    const ts = new Date(error.ts).getTime();
    return Number.isFinite(ts) && ts >= from && ts <= to;
  }).length;
}
