# kaiju API contract

Base URL: `http://localhost:4000` (dev). All routes are JSON unless noted.
Auth: `Authorization: Bearer <jwt | kaiju_api_token | agent_token>`.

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

## Environments & auth profiles

| Method | Path | Notes |
| --- | --- | --- |
| GET/POST | `/api/environments` | secrets are write-only; list returns `secretKeys` only |
| GET/PATCH/DELETE | `/api/environments/:id` | PATCH merges; omitted secrets/datasets are preserved |
| GET/POST | `/api/auth-profiles` | login body is redacted on read (`bodyRedacted:true`) |
| GET/PATCH/DELETE | `/api/auth-profiles/:id` | PATCH replaces config when provided |

Environment body: `{name, baseUrl, variables?, secrets?, authProfileId?, allowedHosts?, timeout?, datasets?:[{name,filename,content}]}`.
Dataset content max 5 MB each.

EnvironmentDto:
```ts
{ id, projectId, name, baseUrl, variables, secretKeys: string[],
  datasets: [{name, filename, bytes}], allowedHosts, authProfileId, timeout,
  createdAt, updatedAt }
```

## Runs

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/runs` | `{planVersionId, environmentId?, overrides?, buildSha?, labels?, mode?, cell?, campaignId?, suiteId?}` → RunDto. Applies guardrails, stores encrypted env snapshot, queues the run for an agent (or `pending` above the approval threshold). |
| GET | `/api/runs` | `?planId&campaignId&status&limit&offset` → `{items,total}` |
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
  generatorLimited, timeoutSeconds, warmupSeconds, achievedRps,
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
| GET | `/api/agents` | list |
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
| GET | `/api/audit?limit` |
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

## Phase 2 in progress

Still to add: `/api/exports`, `/api/openapi/*`, `/api/campaigns`, `/api/suites`, `/mcp`.
The web app consumes only the routes above.
