export interface McpToolInfo {
  name: string;
  title: string;
  description: string;
}

export interface McpToolGroup {
  id: string;
  label: string;
  description: string;
  tools: McpToolInfo[];
}

export interface McpResourceInfo {
  uri: string;
  title: string;
  description: string;
}

/**
 * Human-readable MCP capability catalog used by `GET /api/mcp/info`.
 * Keep in sync with `server.ts`; the server is the executable source of truth.
 */
export const MCP_TOOL_GROUPS: McpToolGroup[] = [
  {
    id: "plans",
    label: "Plans & versions",
    description: "Create, inspect and version validated load-test plans.",
    tools: [
      { name: "list_plans", title: "List plans", description: "List plans with their current version id and pinned baseline." },
      { name: "get_plan", title: "Get plan", description: "Fetch a plan and its current plan JSON." },
      { name: "create_plan", title: "Create plan", description: "Create a plan and its first immutable version." },
      { name: "update_plan", title: "Update plan", description: "Apply RFC 6902 JSON Patch operations and save a new version." },
      { name: "validate_plan", title: "Validate plan", description: "Validate plan JSON and return field-level issues." },
      { name: "add_group", title: "Add group", description: "Append a k6 scenario group to a plan." },
      { name: "add_step", title: "Add step", description: "Append a request step to a group or shared block." },
      { name: "list_plan_versions", title: "List versions", description: "List immutable versions of a plan." },
      { name: "pin_baseline", title: "Pin baseline", description: "Pin a completed run as the plan comparison baseline." },
      { name: "delete_plan", title: "Delete plan", description: "Delete a plan and its versions (admin)." },
    ],
  },
  {
    id: "runs",
    label: "Runs & results",
    description: "Start runs, follow progress, inspect merged metrics and export.",
    tools: [
      { name: "run_plan", title: "Run plan", description: "Create a run for a plan or plan version." },
      { name: "list_runs", title: "List runs", description: "List recent runs with status and verdict." },
      { name: "get_run_status", title: "Get status", description: "Get run status, verdict and shard state." },
      { name: "get_run_status_full", title: "Get run detail", description: "Full run detail with summary, comparison and annotations." },
      { name: "get_results", title: "Get results", description: "Merged summary, SLO verdict and generator-health evidence." },
      { name: "get_timeline", title: "Get timeline", description: "Time buckets for requests, latency, errors and VUs." },
      { name: "get_steps", title: "Get steps", description: "Step-level aggregates from the computed summary." },
      { name: "get_histogram", title: "Get histogram", description: "Merged latency histogram for a run, step or group." },
      { name: "get_errors", title: "Get errors", description: "Sampled error responses with status, code and snippet." },
      { name: "get_run_logs", title: "Get logs", description: "Runner and agent logs for a run." },
      { name: "list_annotations", title: "List annotations", description: "List run annotations." },
      { name: "annotate_run", title: "Annotate run", description: "Attach a timestamped note to a run." },
      { name: "stop_run", title: "Stop run", description: "Request cancellation of a run." },
      { name: "delete_run", title: "Delete run", description: "Delete a non-running run and its metrics/logs (admin)." },
      { name: "compare_runs", title: "Compare runs", description: "Compare a run against a baseline." },
      { name: "export_run", title: "Export run", description: "Queue an Excel, CSV or JSON export." },
      { name: "list_exports", title: "List exports", description: "List export jobs and download URLs." },
      { name: "get_export", title: "Get export", description: "Inspect one export job." },
    ],
  },
  {
    id: "approvals",
    label: "Approvals",
    description: "Review and release runs above the project threshold.",
    tools: [
      { name: "list_approvals", title: "List approvals", description: "List pending runs awaiting admin approval." },
      { name: "approve_run", title: "Approve run", description: "Approve a pending run and queue it." },
      { name: "reject_run", title: "Reject run", description: "Reject and cancel a pending run." },
    ],
  },
  {
    id: "suites",
    label: "Suites",
    description: "Run ordered or parallel collections of plan versions.",
    tools: [
      { name: "list_suites", title: "List suites", description: "List suites in the project." },
      { name: "get_suite", title: "Get suite", description: "Fetch a suite and its items." },
      { name: "create_suite", title: "Create suite", description: "Create an ordered or parallel suite." },
      { name: "run_suite", title: "Run suite", description: "Start a suite run." },
      { name: "list_suite_runs", title: "List suite runs", description: "List runs for a suite." },
      { name: "get_suite_run", title: "Get suite run", description: "Fetch suite-run progress and child runs." },
      { name: "stop_suite_run", title: "Stop suite run", description: "Stop a suite run." },
    ],
  },
  {
    id: "campaigns",
    label: "Campaigns",
    description: "Matrix campaigns across load levels and test types.",
    tools: [
      { name: "list_campaigns", title: "List campaigns", description: "List campaigns in the project." },
      { name: "get_campaign", title: "Get campaign", description: "Fetch campaign cells and child runs." },
      { name: "create_campaign", title: "Create campaign", description: "Create and start a matrix campaign." },
      { name: "stop_campaign", title: "Stop campaign", description: "Stop a campaign and its queued cells." },
    ],
  },
  {
    id: "targets",
    label: "Environments & auth",
    description: "Manage targets, datasets, named auth profiles and SSO providers.",
    tools: [
      { name: "list_environments", title: "List environments", description: "List environments; secret values are never returned." },
      { name: "get_environment", title: "Get environment", description: "Fetch one environment DTO." },
      { name: "create_environment", title: "Create environment", description: "Create an environment with base URL and secret keys." },
      { name: "update_environment", title: "Update environment", description: "Update an environment without exposing secrets." },
      { name: "delete_environment", title: "Delete environment", description: "Delete an environment (admin)." },
      { name: "list_auth_profiles", title: "List auth profiles", description: "List named auth profiles; login request bodies are redacted." },
      { name: "get_auth_profile", title: "Get auth profile", description: "Fetch one auth profile; the login request body is redacted." },
      { name: "set_auth", title: "Set auth profile", description: "Create or update a reusable auth profile." },
      { name: "delete_auth_profile", title: "Delete auth profile", description: "Delete an auth profile (admin)." },
      { name: "list_auth_providers", title: "List SSO providers", description: "List configured OAuth/OIDC identity providers (admin)." },
    ],
  },
  {
    id: "data",
    label: "Data sheets",
    description: "Manage CSV-like datasets used by request templates.",
    tools: [
      { name: "list_data_sheets", title: "List data sheets", description: "List data sheets with row and column counts." },
      { name: "get_data_sheet", title: "Get data sheet", description: "Fetch columns and rows of a data sheet." },
      { name: "create_data_sheet", title: "Create data sheet", description: "Create a data sheet from columns and rows." },
      { name: "update_data_sheet", title: "Update data sheet", description: "Replace a data sheet's columns or rows." },
      { name: "delete_data_sheet", title: "Delete data sheet", description: "Delete a data sheet." },
      { name: "parse_csv", title: "Parse CSV", description: "Parse CSV text into columns and rows without saving." },
    ],
  },
  {
    id: "schedules",
    label: "Schedules",
    description: "Cron schedules and CI webhooks.",
    tools: [
      { name: "list_schedules", title: "List schedules", description: "List cron schedules and CI webhooks." },
      { name: "create_schedule", title: "Create schedule", description: "Create a cron schedule or webhook-enabled schedule." },
      { name: "update_schedule", title: "Update schedule", description: "Edit cron, target, environment or overrides." },
      { name: "trigger_schedule", title: "Trigger schedule", description: "Run a schedule immediately." },
      { name: "get_schedule_webhook", title: "Get webhook", description: "Fetch the webhook URL and secret status (admin)." },
      { name: "delete_schedule", title: "Delete schedule", description: "Delete a schedule (admin)." },
    ],
  },
  {
    id: "import",
    label: "OpenAPI",
    description: "Import and re-sync OpenAPI catalogs.",
    tools: [
      { name: "import_openapi", title: "Import OpenAPI", description: "Fetch and store an OpenAPI or Swagger document." },
      { name: "list_openapi_sources", title: "List sources", description: "List imported OpenAPI catalogs." },
      { name: "get_openapi_source", title: "Get source", description: "Fetch one catalog with tags and suggested auth." },
      { name: "list_endpoints", title: "List endpoints", description: "Filter catalog endpoints by text, tag or method." },
      { name: "resync_openapi", title: "Re-sync source", description: "Re-fetch a catalog and diff endpoint changes." },
      { name: "delete_openapi_source", title: "Delete source", description: "Delete a catalog (admin)." },
    ],
  },
  {
    id: "agents",
    label: "Agents",
    description: "Register and inspect load agents.",
    tools: [
      { name: "list_agents", title: "List agents", description: "List agents with health, capacity and labels." },
      { name: "register_agent", title: "Register agent", description: "Register an agent and return its one-time token." },
    ],
  },
  {
    id: "access",
    label: "Access & project",
    description: "API tokens, guardrails, project limits and audit.",
    tools: [
      { name: "list_tokens", title: "List tokens", description: "List API tokens; token values are never returned." },
      { name: "create_token", title: "Create token", description: "Create a scoped API/MCP token; returns the value once." },
      { name: "revoke_token", title: "Revoke token", description: "Revoke an API token." },
      { name: "get_project", title: "Get project", description: "Fetch project id, name and slug." },
      { name: "list_projects", title: "List projects", description: "List projects the current user belongs to." },
      { name: "create_project", title: "Create project", description: "Create a new project as admin." },
      { name: "list_project_members", title: "List project members", description: "List team members and roles for a project." },
      { name: "add_project_member", title: "Add project member", description: "Add an existing user to a project team (admin)." },
      { name: "update_project_member", title: "Update project member", description: "Change a team member's role in a project (admin)." },
      { name: "remove_project_member", title: "Remove project member", description: "Remove a user from a project team (admin)." },
      { name: "get_settings", title: "Get settings", description: "Fetch guardrails and project limits." },
      { name: "update_settings", title: "Update settings", description: "Update kill switch, approval threshold and allowlist (admin)." },
      { name: "update_project_settings", title: "Update project limits", description: "Update target allowlist and VU/rate/duration limits (admin)." },
      { name: "list_audit", title: "List audit log", description: "Read recent audit entries." },
    ],
  },
];

export const MCP_RESOURCES: McpResourceInfo[] = [
  { uri: "kaiju://schemas/plan", title: "Plan JSON Schema", description: "Executors, groups, steps, setup/teardown, SLOs and selection modes." },
  { uri: "kaiju://schemas/environment", title: "Environment JSON Schema", description: "Targets, variables, secret keys and datasets." },
  { uri: "kaiju://schemas/auth-profile", title: "Auth profile JSON Schema", description: "Login request, token extraction, header/query application." },
  { uri: "kaiju://schemas/suite", title: "Suite JSON Schema", description: "Ordered and parallel plan collections." },
  { uri: "kaiju://schemas/campaign", title: "Campaign JSON Schema", description: "Matrix axes, load presets and overrides." },
  { uri: "kaiju://examples/plan", title: "Example plan", description: "A complete valid plan to copy and edit." },
];
