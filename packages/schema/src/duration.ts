export type Duration = string;

const DURATION_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/;

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

export function isDuration(value: unknown): value is Duration {
  return typeof value === "string" && DURATION_RE.test(value);
}

/** Convert a kaiju/k6 duration string ("30s", "1.5m", "250ms") to milliseconds. */
export function durationToMs(value: Duration): number {
  const match = DURATION_RE.exec(value);
  if (!match) throw new Error(`Invalid duration: ${value}`);
  return Number(match[1]) * UNIT_MS[match[2]];
}

export function durationToSeconds(value: Duration): number {
  return durationToMs(value) / 1000;
}

export function msToDuration(ms: number): Duration {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

/** Add two k6 durations, returning a k6-compatible duration string. */
export function addDurations(a: Duration, b: Duration): Duration {
  return msToDuration(durationToMs(a) + durationToMs(b));
}

export function maxDuration(...values: Array<Duration | undefined>): Duration | undefined {
  let best = -1;
  for (const value of values) {
    if (value === undefined) continue;
    best = Math.max(best, durationToMs(value));
  }
  return best < 0 ? undefined : msToDuration(best);
}
