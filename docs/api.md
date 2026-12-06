# kaiju API contract

Base URL: `http://localhost:4000` (dev). All routes are JSON unless noted.
Auth: `Authorization: Bearer <jwt | kaiju_api_token | agent_token>`.

The browser does not call this origin directly. It talks to the API through same-origin
`/api`, `/mcp` and `/healthz`; the web server (Vite's dev proxy or `apps/web/bff.ts`) forwards
those paths to `KAIJU_API_URL`, which is read server-side. Direct API, CLI and agent clients
keep using the API origin above.

- **JWT**: returned by `POST /api/auth/login` and `/api/auth/register`. 7-day expiry.
- **API token**: `kaiju_...`, created by `POST /api/tokens`. Used by CLI/MCP/CI.
- **Agent token**: `agent_...`, returned once by `POST /api/agents/register`. Only agent routes and run ingest accept it.

All user-facing routes are scoped to the caller's project. Agents never hold DB credentials.

Errors:

```json
{ "error": { "code": "bad_request", "message": "…", "details": [ { "path": "groups[0].vus", "message": "…" } ] } }
```

Status codes: 400 validation, 401 auth, 403 guardrail/role, 404 missing, 409 conflict,
429 rate limited, 500 internal.

## Auth

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/auth/register` | `{email,password,displayName?}` → `{user, token}`. First user is admin. |
| POST | `/api/auth/login` | `{email,password}` → `{user, token}` |
| GET | `/api/me` | `{user, project}` |
| GET | `/api/tokens` | list (never returns token values) |
| POST | `/api/tokens` | `{name, scopes?}` → `{token,...}` once |
| DELETE | `/api/tokens/:id` | revoke |
| GET | `/api/auth/providers` | public: enabled SSO providers `{id,name,type}` |
| GET | `/api/auth/providers` | admin (bearer): full provider config, secrets never returned |
| POST/PATCH/DELETE | `/api/auth/providers[/:id]` | admin SSO provider CRUD (`google`, `github`, `oidc`) |
| GET | `/api/auth/oauth/:id/start` | redirect to provider with state + PKCE |
| GET | `/api/auth/oauth/:id/callback` | exchange code, link/create user, redirect to `/login#token=…` |

## Data sheets

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/data-sheets` | list summaries `{items}` |
| POST | `/api/data-sheets` | `{name,description?,columns,rows}`; ≤200 columns, ≤10k rows, 5MB |
| GET/PATCH/DELETE | `/api/data-sheets/:id` | full sheet / update / delete |
| POST | `/api/data-sheets/import` | `{csv}` → parsed `{columns,rows,rowCount}` (RFC4180) |

Every project sheet is appended to a run's immutable environment snapshot as `<name>.csv`,
unless the environment already has a dataset with that name. A step with `dataset: "orders"`
gets a random row per iteration and can use `{{column}}`.

## Plans (immutable versions)

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/plans` | `{items: PlanSummary[]}` |
| POST | `/api/plans` | `{name, description?, plan}` → PlanSummary (version 1) |
| GET | `/api/plans/:id` | PlanSummary with current `plan` |
| PATCH | `/api/plans/:id` | `{name?, description?, plan?}`; including `plan` creates a new version |
| GET | `/api/plans/:id/versions` | `{items:[{id,version,hash,createdAt,plan}]}` |
| POST | `/api/plans/:id/versions` | `{plan}` → new immutable version |
| POST | `/api/plans/validate` | `{plan}` or raw plan → `{valid, issues[]}` |
| GET | `/api/plans/schema` | Plan JSON Schema (2020-12-ish JSON Schema 7) |
| POST | `/api/plans/:id/baseline` | `{runId|null}` pin baseline |
| DELETE | `/api/plans/:id` | admin |

PlanSummary:
```ts
{ id, projectId, name, description, currentVersionId, pinnedBaselineRunId,
  version, hash, plan, createdAt, updatedAt }
```

## Paginated table endpoints

Table screens use server-side pagination and search. The common contract is
`?limit=25&offset=0&q=text` with `{items,total,limit,offset}` in the response. `limit` is capped
at 100. Requests that omit paging params keep receiving the complete list for editors and
pickers; only table screens opt into paging.

| Method | Path | Search scope |
| --- | --- | --- |
| GET | `/api/plans/page` | plan name and description |
| GET | `/api/environments` (with paging params) | environment name and base URL |
| GET | `/api/data-sheets` (with paging params) | sheet name and description |
| GET | `/api/runs` (with paging params) | plan name, snapshot name, build SHA, status |
| GET | `/api/campaigns` | campaign name and status |
| GET | `/api/suites` | suite name |
| GET | `/api/exports` | export filename and status |
| GET | `/api/agents` | agent name, region, labels |
| GET | `/api/schedules` | schedule name and cron |
| GET | `/api/openapi` | catalog title and URL |

Legacy callers that omit paging params continue to receive `{items}` from the existing routes.
Unknown query fields are ignored by the schema.

## Administration

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/admin/users` | List project users |
| POST | `/api/admin/users` | Create a user with role and password |
| PATCH | `/api/admin/users/:id` | Change role or display name |
| DELETE | `/api/admin/users/:id` | Delete a user; self and last-admin protected |
| GET | `/api/admin/overview` | User/provider/plan/run/online-agent counts |

Admin JWT authorization re-reads the user row on every request; a deleted or demoted account
loses access immediately even with an unexpired token.

## Environments & auth profiles

| Method | Path | Notes |
| --- | --- | --- |
| GET/POST | `/api/environments` | secrets are write-only; list returns `secretKeys` only |
| GET/PATCH/DELETE | `/api/environments/:id` | PATCH merges; omitted secrets/datasets are preserved |
| GET/POST | `/api/auth-profiles?environmentId` | login body redacted on read; unscoped list returns project/shared profiles |
| GET/PATCH/DELETE | `/api/auth-profiles/:id?environmentId` | PATCH replaces config when provided |
| GET/POST | `/api/plans/:planId/auth-profiles` | plan-local profiles; encrypted configs never enter plan JSON |
| GET/PATCH/DELETE | `/api/plans/:planId/auth-profiles/:id` | plan-local profile scoped to that plan |

Auth profiles may be project-owned (shared), environment-owned (`ownerType:'environment'`,
`ownerId`, `shareGlobally`), or plan-local (`ownerType:'plan'`). Private environment profiles
are visible only when the request supplies that `environmentId`. Plan-local profiles are
visible only through the plan's own CRUD route and are snapshotted into a run at creation;
they are never selectable from another plan.

Environment body: `{name, baseUrl, variables?, secrets?, authProfileId?, allowedHosts?, timeout?, datasets?:[{name,filename,content}]}`.
Dataset content max 5 MB each.

EnvironmentDto:
```ts
{ id, projectId, name, baseUrl, variables, secretKeys: string[],
  datasets: [{name, filename, bytes}], allowedHosts, authProfileId, timeout,
  createdAt, updatedAt }
```

Auth selection precedence is `step.authProfile` → suite item `authProfile` → suite `authProfile`
→ plan `authProfile` → environment default. Profile-name lookup is highest-specificity first:
plan-local profiles, then the selected environment's own profile, then explicitly shared
profiles, then legacy project profiles. A same-named plan-local profile therefore wins inside
that plan. A suite/item override is materialized as the plan-level profile in that item's run
snapshot; step profiles still win. A run can pass `authProfile` to override the plan-level
profile. Referenced profiles are resolved by name within the same project and plan scope; an
unknown or inaccessible name rejects run creation with `400`.

## Runs

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/runs` | `{planVersionId, environmentId?, authProfile?, overrides?, distribution?, buildSha?, labels?, mode?, cell?, campaignId?, suiteId?}` → RunDto. `authProfile` overrides the plan-level profile (step profiles still win). `distribution` defaults to the plan's distribution; `{mode:'single'\|'all'\|'agents', agentIds?, labels?, shards?}`. Applies guardrails, stores encrypted env snapshot, queues the run (or `pending` above the approval threshold). |
| GET | `/api/runs` | `?planId&campaignId&status&limit&offset` → `{items,total}`; status includes `pending` |
| GET | `/api/runs/:id` | `{run, summary, comparison, annotations}` |
| GET | `/api/runs/:id/summary` | `RunSummary` (shape below) |
| GET | `/api/runs/:id/timeline` | `?phase=test|warmup&from&to` → `{items: TimelinePoint[]}` |
| GET | `/api/runs/:id/steps` | `{items: StepSummary[], groups}` |
| GET | `/api/runs/:id/histogram` | `?stepId|groupId&phase` → merged bucket histogram + timing + status |
| GET | `/api/runs/:id/errors` | `?stepId&limit` → first N error samples |
| GET | `/api/runs/:id/agent-samples` | agent CPU/memory/network samples |
| GET | `/api/runs/:id/compare` | `?baselineId` → comparison or `{comparison:null}` |
| POST | `/api/runs/:id/stop` | cancel; queued runs end immediately, running runs set `cancelRequested` |
| POST | `/api/runs/:id/metrics` | 5s window batch (user or agent token). Idempotent. |
| POST | `/api/runs/:id/agent-samples` | `{samples:[…]}` |
| POST | `/api/runs/:id/complete` | `{exitCode?,error?,abortReason?,k6Version?,status?}` → recomputes summary |
| GET/POST | `/api/runs/:id/annotations` | `{ts?,text}` |

RunDto:
```ts
{ id, projectId, planId, planName, planVersionId, planVersion, environmentId,
  environmentName, campaignId, suiteId, mode, cell, overrides, labels, buildSha,
  k6Version, agentId, agentName, status, verdict, cancelRequested,
  generatorLimited, approvalRequired, approvedAt, suiteRunId, suiteItemIndex,
  timeoutSeconds, warmupSeconds, achievedRps,
  startedAt, endedAt, summaryComputedAt, error, abortReason, createdAt, plan }
```

TimelinePoint:
```ts
{ ts, requests, rps, failures, errorRate, timeouts, p50, p95, p99, vus, dropped }
```

RunSummary (`@kaiju/runner`): `{runId, planName, durationSeconds, overall, groups, steps, verdict, generatorLimited, generatorEvidence, requestTimeoutMs, computedAt}`.
ScopeSummary: `{scope, groupId, stepId, requests, failures, timeouts, dropped, iterations,
vus, errorRate, timeoutRate, rps, durationSeconds, p50, p90, p95, p99, avg, min, max,
histogram:number[], timing:{blocked,connecting,tls,sending,waiting,receiving},
responseBytes, responseSizeAvg, status:{[code]:{count,category}}, clipped}`.

`rps`, `achievedRps` and every throughput field are **requests per second**. Exports also
report observed requests per minute (`RPM`) alongside RPS; never treat an `RPS` value as
per-minute.

Verdict: `{status:"pass"|"fail"|"inconclusive", reasons:string[], slos:[{id,metric,op,target,actual,passed,scope,description?,note?}]}`.

Comparison: `{currentRunId, baselineRunId, currentVerdict, baselineVerdict, pinned,
metrics:{p95,p99,errorRate,rps,dropped: {scope,actual,baseline,deltaPercent,regression}},
steps:[{stepId,p95,errorRate,requests,baselineRequests}], regressions:string[]}`.

Metric batch (`POST /api/runs/:id/metrics`): the `MetricBatch` produced by `@kaiju/runner`
aggregation. Max 200 windows per request; each window max 5s; arrays validated.
`runId` must match the route. Windows with the same bucket are merged by scope.

Agent protocol:

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/agents/register` | user token: `{name,region?,labels?,maxVus?,version?}` → `{agent, token}` |
| GET | `/api/agents` | fleet list with `currentRun`, `lastRun`, completed/failed counts |
| GET | `/api/agents/stream` | SSE `event: agents` every 2s with the same list (bearer auth) |
| POST | `/api/agents/heartbeat` | agent token |
| POST | `/api/agents/claim` | agent token → work payload or 204; claims oldest queued run atomically |
| GET | `/api/agents/runs/:id/status` | `{status, cancelRequested}` |
| POST | `/api/agents/runs/:id/release` | `{error?, requeue?}` |

Work payload: `{run: RunDto, plan, env:{baseUrl,variables,secrets,auth,datasets}, requestTimeoutMs, timeoutSeconds, warmupSeconds}`.
`env.secrets` and dataset contents are decrypted for the agent; transport must be HTTPS outside localhost.

## Settings, audit

| Method | Path |
| --- | --- |
| GET/PATCH | `/api/settings` (`killSwitch`, `approvalVuThreshold`, `allowlistEnforced`) |
| PATCH | `/api/settings/project` (`targetAllowlist`, `maxVus`, `maxDurationSeconds`, `maxRatePerSecond`) |
| GET | `/api/audit?limit&offset&q` | `{items,total,limit,offset}`; search covers action, actor, target and detail |
| GET | `/api/project` |
| GET | `/healthz`, `/readyz` |

## Guardrails (enforced at run creation)

- Global kill switch → 403.
- `plan.timeout` > project max duration → 400.
- Sum of VUs (including arrival `maxVUs`) > project max VUs → 400.
- Sum of arrival rates > project max rate/s → 400.
- Target host not in project allowlist (when the allowlist is non-empty) → 403.
- Cloud metadata hosts are always rejected.
- Plan overrides (campaign cells) are compiled and re-validated against the plan JSON Schema.

## OpenAPI import

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/openapi/import` | `{url, sourceId?}` → source + catalog + `suggestedAuth`; SSRF-safe |
| GET | `/api/openapi` | `{items: OpenApiSource[]}` |
| GET | `/api/openapi/:id` | source with `catalog` and `tags` |
| GET | `/api/openapi/:id/endpoints` | `?search&tag&method` → `{items: OpenApiEndpoint[]}` |
| POST | `/api/openapi/:id/resync` | `{diff, removedInUse, catalog}`; `removedInUse` lists plans/steps using deleted operations |
| DELETE | `/api/openapi/:id` | admin |

`POST /api/openapi/import` accepts `http(s)` specs up to 10 MB, follows at most 5 redirects,
blocks private/metadata ranges unless the API sets `KAIJU_ALLOW_PRIVATE_IMPORT=1` (local
demo only).

## Campaigns

| Method | Path | Notes |
| --- | --- | --- |
| GET/POST | `/api/campaigns` | create `{name, planVersionId, environmentId?, vuLevels[], rpsLevels[], repeats, randomize, baselineProbe?, breakpoint?}` |
| GET | `/api/campaigns/:id` | CampaignDetail: campaign fields + `runs`, `cells`, `probes`, `capacity`, `heatmap` |
| POST | `/api/campaigns/:id/stop` | cancels queued/running campaign runs |

Cells carry `variance` (median/min/max/stddev) and `drift` when repeated. Capacity returns
`{points,maxSustainableRps,kneeRps}`; breakpoint mode gates each stage on the previous
stage's SLO verdict.

`rpsLevels` and `breakpoint` are requests per second and are only honoured by
`constant-arrival-rate` / `ramping-arrival-rate` groups (targeted by `matrix: true` when any
group sets it). If no targeted group uses an arrival-rate executor, campaign creation returns
400 instead of silently running at whatever the VUs allow. `vuLevels` alone still creates a
grid for VU/iteration plans.

## Suites

| Method | Path | Notes |
| --- | --- | --- |
| GET/POST | `/api/suites` | `{name, mode:"sequential"|"parallel", items:[{planVersionId,environmentId?,label?}], continueOnFailure}` |
| GET/DELETE | `/api/suites/:id` | suite config |
| POST | `/api/suites/:id/run` | starts a suite run; sequential items are released as the previous finishes |
| GET | `/api/suites/:id/runs` | suite run history |
| GET/POST | `/api/suite-runs/:id`, `/api/suite-runs/:id/stop` | suite run detail / stop |

## Exports

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/exports` | `{scope:{type:"run"|"runs"|"campaign"|"filtered", runIds?, campaignId?, filters?}, format:"xlsx"|"csv"|"json", includeRaw?}` → 202 job |
| GET | `/api/exports` | recent jobs |
| GET | `/api/exports/:id` | job status (`queued|running|done|failed`) |
| GET | `/api/exports/:id/download` | file stream with `content-disposition` |

Rate limit: 10 export jobs per project per minute. The default `benchmark` template writes
an Excel report modeled on the Python API benchmark report: Plan comparison first (stage
summary, endpoint comparison, stage-outcome chart and latency chart), then one sheet per run
with title/subtitle strips, metadata grid, KPI tiles, failure distribution, endpoint
performance and a failure-distribution chart. Requesting `includeRaw` appends a Raw sheet.
`template: "classic"` selects the previous layout.

Rate columns are explicit: the stage summary and endpoint tables show **Target RPS** and
**Observed req/s**; the per-run metadata grid shows **Measured (s)** and **Warm-up (s)**.
Target RPS is derived from the run's plan snapshot, so campaign overrides are reflected;
VU/iteration plans show `VU-based` rather than a target rate. CSV appends a `targetRps`
column without renaming existing ones, and JSON adds a `rate: {targetRps, observedRps, observedRpm}`
object per run.

## Scheduling and CI

| Method | Path | Notes |
| --- | --- | --- |
| GET/POST | `/api/schedules` | `{name,targetType:"plan"|"suite",targetId,cron,enabled?,environmentId?,overrides?,webhookSecret?}` |
| PATCH/DELETE | `/api/schedules/:id` | update / delete |
| POST | `/api/schedules/:id/trigger` | manual trigger → `{runId}` |
| GET | `/api/schedules/:id/webhook` | `{url,hasSecret}` |
| POST | `/api/webhooks/:id` | CI trigger; header `x-kaiju-secret`, body `{buildSha?}` → 202 `{runId}` |

Cron uses 5-field expressions (UTC) via `croner`. The API worker claims due schedules with
`FOR UPDATE SKIP LOCKED` every 15 s. Webhook secrets are stored as given (they are needed to
compare) and never returned. Rate limit: 30 manual runs/min and 60 webhooks/min per project.

## Live updates, approvals, logs

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/runs/:id/stream` | SSE: `status`, `summary`, `verdict`, `log` events; auth via bearer header |
| GET | `/api/runs/:id/logs` | `?limit&after` agent/runner logs |
| POST | `/api/runs/:id/logs` | agent token batch `{logs:[{ts?,level,message}]}` |
| POST | `/api/runs/:id/approve` | admin; releases a `pending` run |
| POST | `/api/runs/:id/reject` | admin; cancels a `pending` run |
| GET | `/api/approvals` | pending runs for admins |

Runs whose VU demand exceeds `settings.approvalVuThreshold` and are requested by a
non-admin start in `pending` with `approvalRequired:true`; they never reach an agent until
approved.

## MCP

`POST /mcp` implements Streamable HTTP (stateless, one server per request) using the same
bearer tokens as the REST API. Every request carries the caller's token; no MCP session id is
stored, and the route requires the `mcp` token scope. `GET /mcp` and `DELETE /mcp` return
`405` with `allow: POST`.

Authentication is bearer-token only. `/mcp` does not expose an OAuth authorization-server or
callback flow; create a `kaiju_...` API token and send it in the `Authorization` header. Tokens
use the standard routes (`GET`/`POST /api/tokens`, `DELETE /api/tokens/:id`); the value is
returned once, and the list exposes the prefix, scopes, last-used time and revoked state.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/mcp/info` | authenticated (JWT or API token) catalog: `name`, `version`, `transport`, `stateless`, `endpoint`, `projectId`, `instructions`, `toolCount`, `groups`, `resources` |
| POST | `/mcp` | Streamable HTTP JSON-RPC; requires the `mcp` scope |
| GET | `/mcp` | `405`, stateless server has no stream/session to open |
| DELETE | `/mcp` | `405`, no session to delete |

`GET /api/mcp/info` response:

```ts
{
  name: "kaiju", version: string, transport: "streamable-http", stateless: true,
  endpoint: "/mcp", projectId: string, instructions: string, toolCount: 79,
  groups: [{ id, label, description, tools: [{ name, title, description }] }],
  resources: [{ uri, title, description }]
}
```

The catalog has 79 tools in 11 groups and 6 resources:

| Group (`id`) | Tools |
| --- | --- |
| Plans & versions (`plans`) | `list_plans`, `get_plan`, `create_plan`, `update_plan`, `validate_plan`, `add_group`, `add_step`, `list_plan_versions`, `pin_baseline`, `delete_plan` |
| Runs & results (`runs`) | `run_plan`, `list_runs`, `get_run_status`, `get_run_status_full`, `get_results`, `get_timeline`, `get_steps`, `get_histogram`, `get_errors`, `get_run_logs`, `list_annotations`, `annotate_run`, `stop_run`, `compare_runs`, `export_run`, `list_exports`, `get_export` |
| Approvals (`approvals`) | `list_approvals`, `approve_run`, `reject_run` |
| Suites (`suites`) | `list_suites`, `get_suite`, `create_suite`, `run_suite`, `list_suite_runs`, `get_suite_run`, `stop_suite_run` |
| Campaigns (`campaigns`) | `list_campaigns`, `get_campaign`, `create_campaign`, `stop_campaign` |
| Environments & auth (`targets`) | `list_environments`, `get_environment`, `create_environment`, `update_environment`, `delete_environment`, `list_auth_profiles`, `get_auth_profile`, `set_auth`, `delete_auth_profile`, `list_auth_providers` |
| Data sheets (`data`) | `list_data_sheets`, `get_data_sheet`, `create_data_sheet`, `update_data_sheet`, `delete_data_sheet`, `parse_csv` |
| Schedules (`schedules`) | `list_schedules`, `create_schedule`, `update_schedule`, `trigger_schedule`, `get_schedule_webhook`, `delete_schedule` |
| OpenAPI (`import`) | `import_openapi`, `list_openapi_sources`, `get_openapi_source`, `list_endpoints`, `resync_openapi`, `delete_openapi_source` |
| Agents (`agents`) | `list_agents`, `register_agent` |
| Access & project (`access`) | `list_tokens`, `create_token`, `revoke_token`, `get_project`, `get_settings`, `update_settings`, `update_project_settings`, `list_audit` |

Resources: `kaiju://schemas/plan`, `kaiju://schemas/environment`,
`kaiju://schemas/auth-profile`, `kaiju://schemas/suite`, `kaiju://schemas/campaign`, and
`kaiju://examples/plan`.

The **Settings → MCP** page (`/settings/mcp`) renders this catalog and shows the same-origin
endpoint (`window.location.origin + "/mcp"`). It also creates and revokes API tokens and runs
an `initialize` handshake with the signed-in session (not with a client token). `/mcp` remains
the transport endpoint; `/settings/mcp` is the web page route.

```bash
claude mcp add --transport http kaiju https://kaiju.example.com/mcp \
  --header "Authorization: Bearer kaiju_..."
```
