import { z } from "zod";
import { StepBlockSchema, StepRefSchema } from "./http.js";

export const DurationSchema = z
  .string()
  .regex(/^\d+(?:\.\d+)?(ms|s|m|h)$/, "Duration must look like 500ms, 30s, 5m or 1h");

export const ExecutorSchema = z.enum([
  "constant-vus",
  "ramping-vus",
  "constant-arrival-rate",
  "ramping-arrival-rate",
  "per-vu-iterations",
  "shared-iterations",
]);
export type Executor = z.infer<typeof ExecutorSchema>;

const StageSchema = z
  .object({
    target: z.number().int().min(0),
    duration: DurationSchema,
  })
  .strict();

const groupBase = {
  id: z.string().min(1),
  name: z.string().min(1),
  startTime: DurationSchema.optional(),
  gracefulStop: DurationSchema.optional(),
  tags: z.record(z.string()).optional(),
  steps: z.array(StepRefSchema).min(1),
  /** sequential = every iteration runs every step; weighted = one step per iteration, chosen by weight. */
  selection: z.enum(["sequential", "weighted"]).default("sequential"),
  /** Default think time after each iteration (or step in sequential mode when step has none). */
  thinkTime: DurationSchema.optional(),
  dataset: z.string().optional(),
  /** Participates in campaign VU/RPS matrix overrides. */
  matrix: z.boolean().default(false),
};

const ConstantVusGroup = z
  .object({ ...groupBase, executor: z.literal("constant-vus"), vus: z.number().int().min(1), duration: DurationSchema })
  .strict();

const RampingVusStage = StageSchema;
const RampingVusGroup = z
  .object({
    ...groupBase,
    executor: z.literal("ramping-vus"),
    startVUs: z.number().int().min(0).default(0),
    stages: z.array(RampingVusStage).min(1),
    gracefulRampDown: DurationSchema.optional(),
  })
  .strict();

const ConstantArrivalGroup = z
  .object({
    ...groupBase,
    executor: z.literal("constant-arrival-rate"),
    rate: z.number().int().min(1),
    timeUnit: DurationSchema.default("1s"),
    duration: DurationSchema,
    preAllocatedVUs: z.number().int().min(1),
    maxVUs: z.number().int().min(1),
  })
  .strict();

const RampingArrivalGroup = z
  .object({
    ...groupBase,
    executor: z.literal("ramping-arrival-rate"),
    startRate: z.number().int().min(0).default(0),
    timeUnit: DurationSchema.default("1s"),
    stages: z.array(StageSchema).min(1),
    preAllocatedVUs: z.number().int().min(1),
    maxVUs: z.number().int().min(1),
  })
  .strict();

const PerVuIterationsGroup = z
  .object({
    ...groupBase,
    executor: z.literal("per-vu-iterations"),
    vus: z.number().int().min(1),
    iterations: z.number().int().min(1),
    maxDuration: DurationSchema.optional(),
  })
  .strict();

const SharedIterationsGroup = z
  .object({
    ...groupBase,
    executor: z.literal("shared-iterations"),
    vus: z.number().int().min(1),
    iterations: z.number().int().min(1),
    maxDuration: DurationSchema.optional(),
  })
  .strict();

export const GroupSchema = z.discriminatedUnion("executor", [
  ConstantVusGroup,
  RampingVusGroup,
  ConstantArrivalGroup,
  RampingArrivalGroup,
  PerVuIterationsGroup,
  SharedIterationsGroup,
]);
export type Group = z.infer<typeof GroupSchema>;

export const SloSchema = z
  .object({
    id: z.string().min(1),
    /** Metric to evaluate. Percentiles are over request duration (ms). */
    metric: z.enum(["p50", "p90", "p95", "p99", "avg", "errorRate", "timeoutRate", "droppedIterations", "rps"]),
    op: z.enum(["<", "<=", ">", ">=", "=="]),
    value: z.number(),
    /** Optional scope. Both default to the whole run. */
    group: z.string().optional(),
    step: z.string().optional(),
    description: z.string().optional(),
  })
  .strict();
export type Slo = z.infer<typeof SloSchema>;

export const AbortSchema = z
  .object({
    errorRate: z.number().min(0).max(1).optional(),
    timeoutRate: z.number().min(0).max(1).optional(),
    /** Do not abort before this many requests have been observed. */
    minRequests: z.number().int().min(1).default(50),
    /** Consecutive evaluation window; agents check every 1s. */
    window: DurationSchema.default("10s"),
  })
  .strict();
export type AbortConfig = z.infer<typeof AbortSchema>;

export const DatasetSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    /** Expected columns after the header row; used by the UI/importer for hints. */
    columns: z.array(z.string()).optional(),
    delimiter: z.string().min(1).max(1).default(","),
  })
  .strict();
export type DatasetDef = z.infer<typeof DatasetSchema>;

export const PlanSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().min(1).max(200),
    description: z.string().optional(),
    /** Hard wall-clock limit for the run. Agent kills k6 at this point. */
    timeout: DurationSchema.default("10m"),
    /** Per-request timeout; k6 clips request durations at this value. */
    requestTimeout: DurationSchema.default("60s"),
    /** Warm-up requests are tagged phase=warmup and excluded from summaries. */
    warmup: DurationSchema.default("0s"),
    baseUrl: z.string().url().optional(),
    variables: z.record(z.string()).default({}),
    defaults: z
      .object({
        headers: z.record(z.string()).optional(),
        tags: z.record(z.string()).optional(),
        thinkTime: DurationSchema.default("0s"),
      })
      .strict()
      .default({ thinkTime: "0s" }),
    /** Auth profile name from the environment; can be overridden per step. */
    authProfile: z.string().optional(),
    groups: z.array(GroupSchema).min(1),
    blocks: z.array(StepBlockSchema).default([]),
    datasets: z.array(DatasetSchema).default([]),
    slos: z.array(SloSchema).default([]),
    abort: AbortSchema.optional(),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const groupIds = new Set<string>();
    if (plan.groups.length > 32) {
      ctx.addIssue({ code: "custom", message: "A plan may contain at most 32 groups", path: ["groups"] });
    }
    plan.groups.forEach((group, index) => {
      if (groupIds.has(group.id)) {
        ctx.addIssue({ code: "custom", message: `Duplicate group id "${group.id}"`, path: ["groups", index, "id"] });
      }
      groupIds.add(group.id);
      if (group.executor === "constant-arrival-rate" && group.maxVUs < group.preAllocatedVUs) {
        ctx.addIssue({
          code: "custom",
          message: `Group "${group.id}": maxVUs must be >= preAllocatedVUs`,
          path: ["groups", index, "maxVUs"],
        });
      }
      if (group.executor === "ramping-arrival-rate" && group.maxVUs < group.preAllocatedVUs) {
        ctx.addIssue({
          code: "custom",
          message: `Group "${group.id}": maxVUs must be >= preAllocatedVUs`,
          path: ["groups", index, "maxVUs"],
        });
      }
    });

    const blockIds = new Set<string>();
    plan.blocks.forEach((block, index) => {
      if (blockIds.has(block.id)) {
        ctx.addIssue({ code: "custom", message: `Duplicate block id "${block.id}"`, path: ["blocks", index, "id"] });
      }
      blockIds.add(block.id);
    });

    const stepIds = new Set<string>();
    const checkStep = (stepId: string, path: (string | number)[]) => {
      if (stepIds.has(stepId)) {
        ctx.addIssue({ code: "custom", message: `Duplicate step id "${stepId}"`, path });
      }
      stepIds.add(stepId);
    };
    plan.blocks.forEach((block, bi) => block.steps.forEach((step, si) => checkStep(step.id, ["blocks", bi, "steps", si, "id"])));
    plan.groups.forEach((group, gi) =>
      group.steps.forEach((ref, si) => {
        if ("block" in ref) {
          if (!blockIds.has(ref.block)) {
            ctx.addIssue({
              code: "custom",
              message: `Group "${group.id}" references unknown block "${ref.block}"`,
              path: ["groups", gi, "steps", si, "block"],
            });
          }
        } else {
          checkStep(ref.id, ["groups", gi, "steps", si, "id"]);
        }
      }),
    );

    const groupIdList = new Set(plan.groups.map((g) => g.id));
    plan.slos.forEach((slo, index) => {
      if (slo.group && !groupIdList.has(slo.group)) {
        ctx.addIssue({
          code: "custom",
          message: `SLO "${slo.id}" references unknown group "${slo.group}"`,
          path: ["slos", index, "group"],
        });
      }
      if (slo.step && !stepIds.has(slo.step)) {
        ctx.addIssue({
          code: "custom",
          message: `SLO "${slo.id}" references unknown step "${slo.step}"`,
          path: ["slos", index, "step"],
        });
      }
      if ((slo.metric === "errorRate" || slo.metric === "timeoutRate") && (slo.value < 0 || slo.value > 1)) {
        ctx.addIssue({
          code: "custom",
          message: `SLO "${slo.id}": ${slo.metric} must be between 0 and 1`,
          path: ["slos", index, "value"],
        });
      }
    });

    const datasetNames = new Set(plan.datasets.map((d) => d.name));
    plan.groups.forEach((group, gi) => {
      if (group.dataset && !datasetNames.has(group.dataset)) {
        ctx.addIssue({
          code: "custom",
          message: `Group "${group.id}" references undeclared dataset "${group.dataset}"`,
          path: ["groups", gi, "dataset"],
        });
      }
      group.steps.forEach((ref, si) => {
        if (!("block" in ref) && ref.dataset && !datasetNames.has(ref.dataset)) {
          ctx.addIssue({
            code: "custom",
            message: `Step "${ref.id}" references undeclared dataset "${ref.dataset}"`,
            path: ["groups", gi, "steps", si, "dataset"],
          });
        }
      });
    });
  });

export type Plan = z.infer<typeof PlanSchema>;
