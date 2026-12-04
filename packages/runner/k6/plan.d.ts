import type { Plan } from "@kaiju/schema";

export interface K6Scenario {
  executor: string;
  exec: string;
  tags?: Record<string, string>;
  startTime?: string;
  [key: string]: unknown;
}

export interface K6Options {
  scenarios: Record<string, K6Scenario>;
  thresholds: Record<string, string | string[] | { threshold: string | string[]; abortOnFail?: boolean }>;
  [key: string]: unknown;
}

export interface ManifestStep {
  id: string;
  name?: string;
  method: string;
  path: string;
  weight: number;
  dataset?: string;
  thinkTime?: string;
  bodyType?: string;
  expect?: { status?: number[]; maxDuration?: string; bodyContains?: string };
  [key: string]: unknown;
}

export interface ManifestGroup {
  index: number;
  id: string;
  name: string;
  executor: string;
  scenario: string;
  selection: "sequential" | "weighted";
  thinkTime: string;
  dataset: string | null;
  matrix: boolean;
  steps: ManifestStep[];
  warmup?: boolean;
}

export interface BuiltPlan {
  options: K6Options;
  plan: Plan;
  groups: ManifestGroup[];
  warmupMs: number;
  requestTimeoutMs: number;
  runTimeoutMs: number;
}

export function buildOptions(plan: Plan | Record<string, unknown>): BuiltPlan;
export function applyOverrides(plan: Plan, overrides: Record<string, unknown> | null): Plan;
export function normalizePlan(plan: Record<string, unknown>): Plan;
export function resolveSteps(plan: Plan, group: Plan["groups"][number]): ManifestStep[];
export function buildThresholds(plan: Plan): K6Options["thresholds"];
export function buildUrl(path: string, vars: Record<string, unknown>, query?: Record<string, unknown> | null): string;
export function substitute(value: string, vars: Record<string, unknown>): string;
export function getByPath(object: unknown, path: string): unknown;
export function durationToMs(value: string | number): number;
export function msToDuration(ms: number): string;
export function sloExpression(slo: { metric: string; op: string; value: number }): string;
export function metricForSlo(slo: { metric: string; group?: string; step?: string }): string;

declare const planLib: {
  buildOptions: typeof buildOptions;
  applyOverrides: typeof applyOverrides;
  normalizePlan: typeof normalizePlan;
  resolveSteps: typeof resolveSteps;
  buildThresholds: typeof buildThresholds;
  buildUrl: typeof buildUrl;
  substitute: typeof substitute;
  getByPath: typeof getByPath;
  durationToMs: typeof durationToMs;
  msToDuration: typeof msToDuration;
  sloExpression: typeof sloExpression;
  metricForSlo: typeof metricForSlo;
};

export default planLib;
