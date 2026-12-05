import { z } from "zod";

const nullableString = z.string().nullable();

const statusCountSchema = z.object({
  key: z.string(),
  category: z.string(),
  count: z.number().int().min(0),
});

const timingSchema = z.object({
  blocked: z.number(),
  connecting: z.number(),
  tls: z.number(),
  sending: z.number(),
  waiting: z.number(),
  receiving: z.number(),
});

const scopeStatsSchema = z.object({
  scope: z.enum(["run", "group", "step"]),
  phase: z.enum(["test", "warmup"]),
  groupId: nullableString,
  stepId: nullableString,
  requests: z.number().int().min(0),
  failures: z.number().int().min(0),
  timeouts: z.number().int().min(0),
  dropped: z.number().int().min(0),
  iterations: z.number().int().min(0),
  vus: z.number().int().min(0),
  histogram: z.array(z.number().min(0)).max(1024),
  durationSum: z.number(),
  durationMin: z.number(),
  durationMax: z.number(),
  p50: z.number().nullable(),
  p95: z.number().nullable(),
  p99: z.number().nullable(),
  timing: timingSchema,
  timingCount: z.number().int().min(0),
  requestBytes: z.number().min(0).default(0),
  responseBytes: z.number(),
  responseCount: z.number().int().min(0),
  status: z.array(statusCountSchema),
});

const errorSampleSchema = z.object({
  ts: z.string(),
  phase: z.enum(["test", "warmup"]),
  groupId: nullableString,
  stepId: nullableString,
  status: z.number(),
  category: z.string(),
  errorCode: z.string().nullable().optional(),
  method: z.string().nullable().optional(),
  endpoint: z.string().nullable().optional(),
  snippet: z.string().max(2000),
});

const windowSchema = z.object({
  runId: z.string().uuid(),
  windowStart: z.string(),
  windowEnd: z.string(),
  windowSeconds: z.number().positive(),
  phase: z.enum(["test", "warmup"]),
  overall: scopeStatsSchema,
  groups: z.array(scopeStatsSchema),
  steps: z.array(scopeStatsSchema),
  errorSamples: z.array(errorSampleSchema).max(1000).default([]),
});

export const metricBatchSchema = z.object({
  runId: z.string().uuid(),
  agentId: z.string().uuid().nullable().optional(),
  sentAt: z.string().optional(),
  windows: z.array(windowSchema).max(200),
});

export const agentSampleSchema = z.object({
  ts: z.string(),
  cpuPercent: z.number().min(0).max(100).nullable().optional(),
  memoryBytes: z.number().min(0).nullable().optional(),
  netRxBytes: z.number().min(0).nullable().optional(),
  netTxBytes: z.number().min(0).nullable().optional(),
});

export const agentSamplesSchema = z.object({
  samples: z.array(agentSampleSchema).max(500),
});
