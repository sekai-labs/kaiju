import type { ZodIssue } from "zod";
import { PlanSchema, type Plan } from "./plan.js";
import {
  AuthProfileConfigSchema,
  type AuthProfileConfig,
  CampaignSchema,
  type CampaignInput,
  EnvironmentSchema,
  type EnvironmentInput,
  SuiteSchema,
  type SuiteInput,
} from "./env.js";

export interface ValidationIssue {
  path: string;
  message: string;
  code: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; issues: ValidationIssue[] };

function formatPath(path: (string | number)[]): string {
  if (path.length === 0) return "(root)";
  return path
    .map((segment, index) =>
      typeof segment === "number" ? `[${segment}]` : index === 0 ? String(segment) : `.${String(segment)}`,
    )
    .join("");
}

function fromZodIssues(issues: ZodIssue[]): ValidationIssue[] {
  return issues.map((issue) => ({
    path: formatPath(issue.path),
    message: issue.message,
    code: issue.code,
  }));
}

export function validatePlan(input: unknown): ValidationResult<Plan> {
  const result = PlanSchema.safeParse(input);
  if (result.success) return { ok: true, value: result.data };
  return { ok: false, issues: fromZodIssues(result.error.issues) };
}

export function parsePlan(input: unknown): Plan {
  return PlanSchema.parse(input);
}

export function validateEnvironment(input: unknown): ValidationResult<EnvironmentInput> {
  const result = EnvironmentSchema.safeParse(input);
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, issues: fromZodIssues(result.error.issues) };
}

export function validateAuthProfile(input: unknown): ValidationResult<AuthProfileConfig> {
  const result = AuthProfileConfigSchema.safeParse(input);
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, issues: fromZodIssues(result.error.issues) };
}

export function validateSuite(input: unknown): ValidationResult<SuiteInput> {
  const result = SuiteSchema.safeParse(input);
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, issues: fromZodIssues(result.error.issues) };
}

export function validateCampaign(input: unknown): ValidationResult<CampaignInput> {
  const result = CampaignSchema.safeParse(input);
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, issues: fromZodIssues(result.error.issues) };
}

/** Human-friendly one-line-per-issue summary for CLI/MCP error messages. */
export function formatIssues(issues: ValidationIssue[]): string {
  return issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n");
}
