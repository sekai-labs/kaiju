import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  AUTH_PROFILE_JSON_SCHEMA,
  CAMPAIGN_JSON_SCHEMA,
  ENVIRONMENT_JSON_SCHEMA,
  EXAMPLE_PLAN,
  PLAN_JSON_SCHEMA,
  SUITE_JSON_SCHEMA,
  type Plan,
} from "@kaiju/schema";
import { KaijuApiError, KaijuClient } from "./client.js";
import { applyJsonPatch, type JsonPatchOperation } from "./json-patch.js";

export interface KaijuMcpConfig {
  /** kaiju API base URL reachable from the MCP process. */
  baseUrl: string;
  /** User API token or JWT. Tokens are never logged. */
  token: string;
}

interface PlanSummary {
  id: string;
  name: string;
  currentVersionId: string;
  plan: Plan;
  pinnedBaselineRunId: string | null;
}

interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function text(value: unknown): ToolResult {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  };
}

function formatError(error: unknown): ToolResult {
  if (error instanceof KaijuApiError) {
    const parts = [`kaiju API error ${error.status} (${error.code}): ${error.message}`];
    if (error.details !== undefined) {
      parts.push(typeof error.details === "string" ? error.details : JSON.stringify(error.details, null, 2));
    }
    return { isError: true, content: [{ type: "text", text: parts.join("\n") }] };
  }
  return {
    isError: true,
    content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
  };
}

async function guarded(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return text(await fn());
  } catch (error) {
    return formatError(error);
  }
}

const patchOperationSchema = z.object({
  op: z.enum(["add", "replace", "remove", "test"]),
  path: z.string().max(2000),
  value: z.unknown().optional(),
});

export function createKaijuMcpServer(config: KaijuMcpConfig): McpServer {
  const client = new KaijuClient({ baseUrl: config.baseUrl, token: config.token });
  const server = new McpServer(
    { name: "kaiju", version: "0.1.0" },
    {
      instructions:
        "kaiju is a load-testing platform. Plans are JSON data validated by the schema resource. " +
        "Use validate_plan before saving, and run_plan only against authorized targets. " +
        "Percentiles are merged histograms, never averaged. Plans are immutable versions; edits create a new version.",
    },
  );

  server.registerTool(
    "list_plans",
    {
      title: "List plans",
      description: "List plans in the current project with their current version id.",
      inputSchema: {},
    },
    async () => guarded(() => client.get("/api/plans")),
  );

  server.registerTool(
    "get_plan",
    {
      title: "Get plan",
      description: "Fetch a plan and its current plan JSON.",
      inputSchema: { planId: z.string().uuid() },
    },
    async ({ planId }) => guarded(() => client.get(`/api/plans/${planId}`)),
  );

  server.registerTool(
    "create_plan",
    {
      title: "Create plan",
      description:
        "Create a plan and its first immutable version. The plan is validated against the JSON Schema. " +
        "Read the kaiju://schemas/plan and kaiju://examples/plan resources first.",
      inputSchema: {
        name: z.string().min(1).max(200),
        description: z.string().max(5000).optional(),
        plan: z.record(z.unknown()),
      },
    },
    async ({ name, description, plan }) => guarded(() => client.post("/api/plans", { name, description, plan })),
  );

  server.registerTool(
    "update_plan",
    {
      title: "Update plan (JSON Patch)",
      description:
        "Apply RFC 6902 add/replace/remove/test operations to the current plan JSON and save a new immutable version. " +
        "Example: [{op:'replace',path:'/groups/0/vus',value:20}].",
      inputSchema: {
        planId: z.string().uuid(),
        patch: z.array(patchOperationSchema).min(1).max(100),
      },
    },
    async ({ planId, patch }) =>
      guarded(async () => {
        const current = await client.get<PlanSummary>(`/api/plans/${planId}`);
        const updated = applyJsonPatch(current.plan, patch as JsonPatchOperation[]);
        const saved = await client.patch(`/api/plans/${planId}`, { plan: updated });
        return { plan: saved, appliedOperations: patch.length };
      }),
  );

  server.registerTool(
    "validate_plan",
    {
      title: "Validate plan",
      description: "Validate plan JSON against the schema and return field-level issues.",
      inputSchema: { plan: z.record(z.unknown()) },
    },
    async ({ plan }) =>
      guarded(async () => {
        const result = await client.post<{ valid: boolean; issues: unknown[] }>("/api/plans/validate", { plan });
        return result.valid
          ? { valid: true, issues: [], message: "Plan is valid." }
          : {
              valid: false,
              issues: result.issues,
              hint: "Fix every issue before create_plan/update_plan. Durations look like 500ms, 30s, 5m.",
            };
      }),
  );

  server.registerTool(
    "add_group",
    {
      title: "Add scenario group",
      description:
        "Append a k6 scenario group to a plan. Each group has an id, executor (constant-vus, ramping-vus, " +
        "constant-arrival-rate, ramping-arrival-rate, per-vu-iterations, shared-iterations), executor params and steps.",
      inputSchema: {
        planId: z.string().uuid(),
        group: z.record(z.unknown()),
        position: z.number().int().min(0).max(31).optional(),
      },
    },
    async ({ planId, group, position }) =>
      guarded(async () => {
        const current = await client.get<PlanSummary>(`/api/plans/${planId}`);
        const groups = [...current.plan.groups];
        if (position === undefined || position >= groups.length) groups.push(group as never);
        else groups.splice(position, 0, group as never);
        const saved = await client.patch(`/api/plans/${planId}`, { plan: { ...current.plan, groups } });
        return { plan: saved, groupId: (group as { id?: string }).id };
      }),
  );

  server.registerTool(
    "add_step",
    {
      title: "Add request step",
      description:
        "Append a step to a group or reusable block. Steps are identified by step_id; the same method+path may appear " +
        "twice with different params. Supports weights, think time, JSONPath extraction and expectations.",
      inputSchema: {
        planId: z.string().uuid(),
        groupId: z.string().min(1).optional(),
        blockId: z.string().min(1).optional(),
        step: z.record(z.unknown()),
        position: z.number().int().min(0).optional(),
      },
    },
    async ({ planId, groupId, blockId, step, position }) =>
      guarded(async () => {
        if ((groupId ? 1 : 0) + (blockId ? 1 : 0) !== 1) throw new Error("Provide exactly one of groupId or blockId");
        const current = await client.get<PlanSummary>(`/api/plans/${planId}`);
        const plan = structuredClone(current.plan);
        if (groupId) {
          const group = plan.groups.find((candidate) => candidate.id === groupId);
          if (!group) throw new Error(`Group "${groupId}" not found. Groups: ${plan.groups.map((g) => g.id).join(", ")}`);
          if (position === undefined || position >= group.steps.length) group.steps.push(step as never);
          else group.steps.splice(position, 0, step as never);
        } else {
          const block = plan.blocks?.find((candidate) => candidate.id === blockId);
          if (!block) throw new Error(`Block "${blockId}" not found`);
          if (position === undefined || position >= block.steps.length) block.steps.push(step as never);
          else block.steps.splice(position, 0, step as never);
        }
        const saved = await client.patch(`/api/plans/${planId}`, { plan });
        return { plan: saved, stepId: (step as { id?: string }).id };
      }),
  );

  server.registerTool(
    "set_auth",
    {
      title: "Set authentication",
      description:
        "Create or update a reusable auth profile (login request, token extraction, header/query application). " +
        "Optionally attach it to an environment. Secrets are encrypted at rest and never returned.",
      inputSchema: {
        name: z.string().min(1).max(200),
        config: z.record(z.unknown()),
        profileId: z.string().uuid().optional(),
        environmentId: z.string().uuid().optional(),
      },
    },
    async ({ name, config, profileId, environmentId }) =>
      guarded(async () => {
        let profile: { id: string };
        if (profileId) {
          profile = await client.patch(`/api/auth-profiles/${profileId}`, { name, config });
        } else {
          profile = await client.post("/api/auth-profiles", { name, config });
        }
        if (environmentId) {
          await client.patch(`/api/environments/${environmentId}`, { authProfileId: profile.id });
        }
        return { profile, attachedToEnvironment: environmentId ?? null };
      }),
  );

  server.registerTool(
    "import_openapi",
    {
      title: "Import OpenAPI",
      description: "Fetch an OpenAPI 3/Swagger 2 document server-side (SSRF-protected), store its endpoint catalog.",
      inputSchema: { url: z.string().url() },
    },
    async ({ url }) => guarded(() => client.post("/api/openapi/import", { url })),
  );

  server.registerTool(
    "list_openapi_sources",
    { title: "List OpenAPI sources", description: "List imported OpenAPI catalogs.", inputSchema: {} },
    async () => guarded(() => client.get("/api/openapi")),
  );

  server.registerTool(
    "list_endpoints",
    {
      title: "List endpoints",
      description: "List endpoints from an imported OpenAPI catalog, optionally filtered by text, tag or method.",
      inputSchema: {
        sourceId: z.string().uuid(),
        search: z.string().max(200).optional(),
        tag: z.string().max(100).optional(),
        method: z.string().max(10).optional(),
      },
    },
    async ({ sourceId, search, tag, method }) =>
      guarded(() => {
        const params = new URLSearchParams();
        if (search) params.set("search", search);
        if (tag) params.set("tag", tag);
        if (method) params.set("method", method);
        const query = params.toString();
        return client.get(`/api/openapi/${sourceId}/endpoints${query ? `?${query}` : ""}`);
      }),
  );

  server.registerTool(
    "create_suite",
    {
      title: "Create suite",
      description: "Create an ordered (sequential) or parallel suite of plan versions.",
      inputSchema: {
        name: z.string().min(1).max(200),
        mode: z.enum(["sequential", "parallel"]).default("sequential"),
        items: z
          .array(
            z.object({
              planVersionId: z.string().uuid(),
              environmentId: z.string().uuid().nullable().optional(),
              label: z.string().max(200).optional(),
            }),
          )
          .min(1)
          .max(50),
        continueOnFailure: z.boolean().default(true),
      },
    },
    async (input) => guarded(() => client.post("/api/suites", input)),
  );

  server.registerTool(
    "run_plan",
    {
      title: "Run plan",
      description:
        "Create a run for a plan (latest version unless planVersionId is given). Runs above the project's VU approval " +
        "threshold wait for UI approval. Load is executed by agents, never by this process.",
      inputSchema: {
        planId: z.string().uuid().optional(),
        planVersionId: z.string().uuid().optional(),
        environmentId: z.string().uuid().nullable().optional(),
        buildSha: z.string().max(200).optional(),
        labels: z.record(z.string()).optional(),
        vus: z.number().int().min(1).max(100_000).optional(),
        rps: z.number().int().min(1).max(1_000_000).optional(),
      },
    },
    async (input) =>
      guarded(async () => {
        if (!input.planId && !input.planVersionId) throw new Error("Provide planId or planVersionId");
        let versionId = input.planVersionId;
        if (!versionId && input.planId) {
          const plan = await client.get<PlanSummary>(`/api/plans/${input.planId}`);
          versionId = plan.currentVersionId;
        }
        const overrides: Record<string, unknown> = {};
        if (input.vus) overrides.vus = input.vus;
        if (input.rps) overrides.rps = input.rps;
        return client.post("/api/runs", {
          planVersionId: versionId,
          environmentId: input.environmentId ?? null,
          buildSha: input.buildSha,
          labels: input.labels,
          overrides: Object.keys(overrides).length > 0 ? overrides : undefined,
        });
      }),
  );

  server.registerTool(
    "get_run_status",
    { title: "Get run status", description: "Get run status and verdict.", inputSchema: { runId: z.string().uuid() } },
    async ({ runId }) =>
      guarded(async () => {
        const detail = await client.get<{ run: unknown }>(`/api/runs/${runId}`);
        return detail.run;
      }),
  );

  server.registerTool(
    "stop_run",
    { title: "Stop run", description: "Request cancellation of a run.", inputSchema: { runId: z.string().uuid() } },
    async ({ runId }) => guarded(() => client.post(`/api/runs/${runId}/stop`, {})),
  );

  server.registerTool(
    "get_run_status_full",
    {
      title: "Get run detail",
      description: "Full run detail: run, merged summary, baseline comparison, annotations.",
      inputSchema: { runId: z.string().uuid() },
    },
    async ({ runId }) => guarded(() => client.get(`/api/runs/${runId}`)),
  );

  server.registerTool(
    "get_results",
    {
      title: "Get results",
      description: "Merged run summary (per run/group/step, SLO verdict, generator-limited evidence).",
      inputSchema: { runId: z.string().uuid() },
    },
    async ({ runId }) => guarded(() => client.get(`/api/runs/${runId}/summary`)),
  );

  server.registerTool(
    "compare_runs",
    {
      title: "Compare runs",
      description: "Compare a run against a baseline (pinned baseline when baselineRunId is omitted).",
      inputSchema: { runId: z.string().uuid(), baselineRunId: z.string().uuid().optional() },
    },
    async ({ runId, baselineRunId }) =>
      guarded(() => {
        const query = baselineRunId ? `?baselineId=${baselineRunId}` : "";
        return client.get(`/api/runs/${runId}/compare${query}`);
      }),
  );

  server.registerTool(
    "export_run",
    {
      title: "Export run",
      description: "Queue an Excel/CSV/JSON export from stored aggregates and return the job with a download URL.",
      inputSchema: {
        runIds: z.array(z.string().uuid()).min(1).max(50),
        format: z.enum(["xlsx", "csv", "json"]).default("xlsx"),
        includeRaw: z.boolean().optional(),
      },
    },
    async ({ runIds, format, includeRaw }) =>
      guarded(() =>
        client.post("/api/exports", {
          scope: { type: runIds.length === 1 ? "run" : "runs", runIds },
          format,
          includeRaw,
        }),
      ),
  );

  server.registerTool(
    "list_runs",
    {
      title: "List runs",
      description: "List recent runs with status and verdict.",
      inputSchema: {
        planId: z.string().uuid().optional(),
        status: z.enum(["pending", "queued", "running", "completed", "failed", "cancelled"]).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ planId, status, limit }) =>
      guarded(() => {
        const params = new URLSearchParams();
        if (planId) params.set("planId", planId);
        if (status) params.set("status", status);
        if (limit) params.set("limit", String(limit));
        const query = params.toString();
        return client.get(`/api/runs${query ? `?${query}` : ""}`);
      }),
  );

  server.registerTool(
    "list_environments",
    { title: "List environments", description: "List environments (secret values are never returned).", inputSchema: {} },
    async () => guarded(() => client.get("/api/environments")),
  );

  server.registerTool(
    "list_schedules",
    {
      title: "List schedules",
      description: "List cron schedules and CI webhooks in the current project.",
      inputSchema: {},
    },
    async () => guarded(() => client.get("/api/schedules")),
  );

  server.registerTool(
    "create_schedule",
    {
      title: "Create schedule",
      description:
        "Create a cron schedule (UTC, 5 fields) for a plan or suite. Set webhookSecret to enable a CI webhook; " +
        "the secret is write-only. Runs created by schedules are attributed to the admin role.",
      inputSchema: {
        name: z.string().min(1).max(200),
        targetType: z.enum(["plan", "suite"]),
        targetId: z.string().uuid(),
        cron: z.string().min(1).max(100),
        enabled: z.boolean().optional(),
        environmentId: z.string().uuid().nullable().optional(),
        overrides: z.record(z.unknown()).optional(),
        webhookSecret: z.string().min(8).max(200).optional(),
      },
    },
    async (input) => guarded(() => client.post("/api/schedules", input)),
  );

  server.registerTool(
    "trigger_schedule",
    {
      title: "Trigger schedule now",
      description: "Create a run for a schedule immediately without waiting for the next cron occurrence.",
      inputSchema: { scheduleId: z.string().uuid() },
    },
    async ({ scheduleId }) => guarded(() => client.post(`/api/schedules/${scheduleId}/trigger`, {})),
  );

  server.registerTool(
    "delete_schedule",
    {
      title: "Delete schedule",
      description: "Delete a schedule. Requires an admin token.",
      inputSchema: { scheduleId: z.string().uuid() },
    },
    async ({ scheduleId }) => guarded(() => client.delete(`/api/schedules/${scheduleId}`)),
  );

  for (const resource of [
    { name: "plan-schema", uri: "kaiju://schemas/plan", title: "Plan JSON Schema", schema: PLAN_JSON_SCHEMA },
    { name: "environment-schema", uri: "kaiju://schemas/environment", title: "Environment JSON Schema", schema: ENVIRONMENT_JSON_SCHEMA },
    { name: "auth-profile-schema", uri: "kaiju://schemas/auth-profile", title: "Auth profile JSON Schema", schema: AUTH_PROFILE_JSON_SCHEMA },
    { name: "suite-schema", uri: "kaiju://schemas/suite", title: "Suite JSON Schema", schema: SUITE_JSON_SCHEMA },
    { name: "campaign-schema", uri: "kaiju://schemas/campaign", title: "Campaign JSON Schema", schema: CAMPAIGN_JSON_SCHEMA },
    { name: "example-plan", uri: "kaiju://examples/plan", title: "Example plan", schema: EXAMPLE_PLAN },
  ]) {
    server.registerResource(
      resource.name,
      resource.uri,
      { title: resource.title, description: `${resource.title} for kaiju plans and configurations.`, mimeType: "application/json" },
      async (uri) => ({
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(resource.schema, null, 2) }],
      }),
    );
  }

  return server;
}
