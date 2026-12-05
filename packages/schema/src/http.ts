import { z } from "zod";

export const HttpMethodSchema = z.enum([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;

export const JSON_PATH_RE = /^\$[.\[].*$/;

export const ExtractSchema = z
  .object({
    /** Variable name available as {{var}} in later steps and headers. */
    var: z.string().min(1).regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/, "Variable name must be a simple identifier"),
    from: z.enum(["body", "header", "status", "text"]).default("body"),
    /** JSONPath, e.g. $.data.token. Only for from=body. */
    jsonPath: z.string().optional(),
    /** Regular expression applied to body text; first capture group or full match. */
    regex: z.string().optional(),
    /** Response header name; only for from=header. */
    header: z.string().optional(),
    /** Optional default if extraction fails. */
    default: z.string().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.from === "body" && !value.jsonPath && !value.regex) {
      ctx.addIssue({ code: "custom", message: "from=body requires jsonPath or regex", path: ["jsonPath"] });
    }
    if (value.from === "header" && !value.header) {
      ctx.addIssue({ code: "custom", message: "from=header requires header", path: ["header"] });
    }
  });
export type Extract = z.infer<typeof ExtractSchema>;

export const ExpectSchema = z
  .object({
    /** Accepted HTTP status codes. Defaults to 200-399. */
    status: z.array(z.number().int().min(100).max(599)).min(1).optional(),
    /** Fail the check if the request took longer than this. */
    maxDuration: z.string().regex(/^\d+(?:\.\d+)?(ms|s|m|h)$/).optional(),
    /** Fail when the response body does not contain this text. */
    bodyContains: z.string().optional(),
  })
  .strict();
export type Expect = z.infer<typeof ExpectSchema>;

export const QueryValueSchema = z.union([z.string(), z.number(), z.boolean()]);

export const StepSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    method: HttpMethodSchema,
    /** Request path. Supports {{baseUrl}} variables and extracted variables. */
    path: z.string().min(1),
    headers: z.record(z.string()).optional(),
    query: z.record(QueryValueSchema).optional(),
    body: z.unknown().optional(),
    bodyType: z.enum(["json", "text", "form", "none"]).optional(),
    /** Relative selection weight in weighted mode and for reporting. */
    weight: z.number().positive().default(1),
    /** Requests per timeUnit for per-endpoint-rate groups. */
    rate: z.number().int().min(1).optional(),
    thinkTime: z.string().regex(/^\d+(?:\.\d+)?(ms|s|m|h)$/).optional(),
    extract: z.array(ExtractSchema).default([]),
    expect: ExpectSchema.optional(),
    tags: z.record(z.string()).optional(),
    /** Apply the environment auth profile to this step. Default true. */
    auth: z.boolean().default(true),
    /** Named auth profile for this step; overrides the plan and environment default. */
    authProfile: z.string().min(1).optional(),
    /** Named dataset (defined in the environment) whose row is exposed as {{col}}. */
    dataset: z.string().optional(),
  })
  .strict();
export type Step = z.infer<typeof StepSchema>;

export const StepRefSchema = z.union([
  StepSchema,
  z.object({ block: z.string().min(1) }).strict(),
]);
export type StepRef = z.infer<typeof StepRefSchema>;

export const StepBlockSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    steps: z.array(StepSchema).min(1),
  })
  .strict();
export type StepBlock = z.infer<typeof StepBlockSchema>;
