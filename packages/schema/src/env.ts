import { z } from "zod";
import { ExtractSchema, StepSchema } from "./http.js";
import { DurationSchema } from "./plan.js";

/**
 * Reusable auth profile: a login request plus token extraction and application rules.
 * Stored separately from plans; referenced by name. Secrets are encrypted at rest.
 */
export const AuthProfileConfigSchema = z
  .object({
    login: z
      .object({
        method: StepSchema.shape.method,
        path: z.string().min(1),
        headers: z.record(z.string()).optional(),
        body: z.unknown().optional(),
        bodyType: z.enum(["json", "text", "form", "none"]).optional(),
      })
      .strict(),
    extract: z.array(ExtractSchema).min(1),
    apply: z
      .object({
        type: z.enum(["bearer", "header", "query"]).default("bearer"),
        header: z.string().default("Authorization"),
        prefix: z.string().default("Bearer "),
        queryParam: z.string().default("access_token"),
      })
      .strict()
      .default({}),
    /** Re-login every N iterations (0 = only once per VU). */
    refreshEveryIterations: z.number().int().min(0).default(0),
    /** Refresh when the extracted token has an `exp` claim within this many seconds. */
    refreshSkewSeconds: z.number().int().min(0).default(30),
    /** Static variables injected into the login request (e.g. username/password from environment secrets). */
    variables: z.record(z.string()).optional(),
  })
  .strict();
export type AuthProfileConfig = z.infer<typeof AuthProfileConfigSchema>;

export const EnvironmentSchema = z
  .object({
    name: z.string().min(1).max(200),
    baseUrl: z.string().url(),
    /** Non-secret variables exposed to plans and the runner. */
    variables: z.record(z.string()).default({}),
    /** Secret values; encrypted at rest, never returned by the API in plaintext. */
    secrets: z.record(z.string()).default({}),
    authProfileId: z.string().uuid().nullable().optional(),
    datasets: z
      .array(
        z
          .object({
            name: z.string().min(1),
            /** Original filename, used only for display. */
            filename: z.string().min(1),
            /** CSV content; encrypted at rest because datasets may contain credentials. */
            content: z.string().optional(),
          })
          .strict(),
      )
      .default([]),
    /** Target allowlist for guardrails: exact hostnames or *.suffix patterns. */
    allowedHosts: z.array(z.string().min(1)).default([]),
    timeout: DurationSchema.optional(),
  })
  .strict();
export type EnvironmentInput = z.infer<typeof EnvironmentSchema>;

export const SuiteSchema = z
  .object({
    name: z.string().min(1).max(200),
    mode: z.enum(["sequential", "parallel"]).default("sequential"),
    /** Auth profile applied to every item unless the item overrides it. */
    authProfile: z.string().min(1).optional(),
    items: z
      .array(
        z
          .object({
            planVersionId: z.string().uuid(),
            environmentId: z.string().uuid().nullable().optional(),
            /** Optional label, e.g. "smoke" or "load". */
            label: z.string().optional(),
            /** Auth profile for this item; overrides the suite-level profile. */
            authProfile: z.string().min(1).optional(),
          })
          .strict(),
      )
      .min(1),
    /** Continue running remaining items if one fails. */
    continueOnFailure: z.boolean().default(true),
  })
  .strict();
export type SuiteInput = z.infer<typeof SuiteSchema>;

export const CampaignCellSchema = z
  .object({
    vus: z.number().int().min(1).nullable().default(null),
    rps: z.number().int().min(1).nullable().default(null),
    repeat: z.number().int().min(1).default(1),
  })
  .strict();
export type CampaignCell = z.infer<typeof CampaignCellSchema>;

export const CampaignSchema = z
  .object({
    name: z.string().min(1).max(200),
    planVersionId: z.string().uuid(),
    environmentId: z.string().uuid().nullable().optional(),
    vuLevels: z.array(z.number().int().min(1)).default([]),
    rpsLevels: z.array(z.number().int().min(1)).default([]),
    repeats: z.number().int().min(1).max(100).default(1),
    /** Randomize execution order of cells and repeats. */
    randomize: z.boolean().default(false),
    /** Run a low-rate probe before and after each cell. */
    baselineProbe: z
      .object({
        rps: z.number().int().min(1).default(1),
        duration: DurationSchema.default("30s"),
      })
      .strict()
      .optional(),
    /** Breakpoint mode: ramp arrival rate until the SLO breaks. */
    breakpoint: z
      .object({
        startRps: z.number().int().min(1),
        stepRps: z.number().int().min(1),
        maxRps: z.number().int().min(1),
        stepDuration: DurationSchema.default("1m"),
        maxVus: z.number().int().min(1),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((campaign, ctx) => {
    if (campaign.vuLevels.length === 0 && campaign.rpsLevels.length === 0 && !campaign.breakpoint) {
      ctx.addIssue({ code: "custom", message: "Provide at least one VU level, RPS level or breakpoint config", path: ["vuLevels"] });
    }
    if (campaign.breakpoint) {
      if (campaign.breakpoint.maxRps < campaign.breakpoint.startRps) {
        ctx.addIssue({ code: "custom", message: "maxRps must be >= startRps", path: ["breakpoint", "maxRps"] });
      }
    }
  });
export type CampaignInput = z.infer<typeof CampaignSchema>;

export const RunOverridesSchema = z
  .object({
    /** Applied to groups with matrix=true. */
    vus: z.number().int().min(1).optional(),
    rps: z.number().int().min(1).optional(),
    /** Target a single group; default all matrix groups (or all groups when none are marked). */
    groupId: z.string().optional(),
    baseUrl: z.string().url().optional(),
    timeout: DurationSchema.optional(),
    warmup: DurationSchema.optional(),
    /** Override duration of time-based scenarios (used by baseline probes). */
    duration: DurationSchema.optional(),
  })
  .strict();
export type RunOverrides = z.infer<typeof RunOverridesSchema>;
