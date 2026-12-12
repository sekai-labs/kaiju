# Decisions

Recorded assumptions and why. Numbered in decision order.

## D1 — npm scope `@kaiju/*` is free
`npm view @kaiju/schema` and `@kaiju/runner` both return 404. GitHub has unrelated projects
named "kaiju" but no k6 load-testing platform. Proceeding with the requested scope.

## D2 — k6 v2.4 is the runtime target
Local k6 is v2.4.0. In this version `options.thresholds` values must be arrays of config
objects (`[{ threshold: "p(95)<2000" }]`); a bare string or object fails option parsing.
The compiler emits arrays of `{threshold, abortOnFail?, delayAbortEval?}`.

## D3 — Generic runner with a fixed export surface
k6 requires scenario `exec` functions to be statically exported. `runner.js` exports
`exec0..exec31` plus `execWarmup`; the plan→k6 compiler maps groups to indexes. This keeps
plans fully dynamic without generating k6 code. A plan is limited to 32 groups.

## D4 — Plan → k6 options lives in dependency-free CommonJS
`packages/runner/k6/plan.js` runs inside both goja (k6) and Node. The TypeScript package
exposes it through `plan.d.ts`, so the CLI/API/agent and the runner share one compiler.
No code generation, no duplicate option logic.

## D5 — Latency histograms: fixed logarithmic buckets
137 buckets: bucket 0 is [0,1] ms, bucket i covers (2^((i-1)/8), 2^(i/8)] ms, capped at
131s. Exact element-wise merge across windows and agents; percentile interpolation inside
a bucket. Chosen over t-digest/HDR because it is deterministic, trivially serializable to
JSONB, and precise enough for SLOs (<9% relative error). Percentiles are never averaged.

## D6 — Warm-up is a real scenario tagged phase=warmup
Warm-up runs first as a 1-VU constant-vus scenario; test scenarios use `startTime` equal to
the warm-up duration. Every metric carries `phase`; summaries and SLOs filter `phase=test`.
This keeps warm-up visible for diagnostics without contaminating results.

## D7 — Auto-abort uses dedicated metrics
SLO thresholds and abort thresholds cannot share a k6 threshold key without aborting on the
SLO limit. `kaiju_abort_error` / `kaiju_abort_timeout` are separate global series used only
by abort thresholds; agents additionally enforce abort on live 5s windows.

## D8 — Metrics path: k6 JSON output stream
The runner emits built-in `http_req_*` metrics plus `kaiju_failed`, `kaiju_timeout`,
`kaiju_response_size`, `kaiju_error_sample`, `kaiju_abort_*`, all tagged with
`run_id, group, kaiju_group, step_id, endpoint, phase`. Agents tail `--out json=...` and
bucket points into 5s deltas. Built-in k6 summaries cannot be merged across agents.

## D9 — Excel export stays in TypeScript (ExcelJS)
Single toolchain, shared aggregation code, easier deployment in the API image. Python
(XlsxWriter) is not needed; ExcelJS supports native charts, number formats, conditional
formatting, frozen panes and autofilters.

## D10 — Queue via Postgres SKIP LOCKED
No Redis/BullMQ dependency. The same database stores plans, runs and jobs; `FOR UPDATE
SKIP LOCKED` gives at-least-once claim semantics with leases and heartbeats.

## D11 — Secrets encrypted with AES-256-GCM
Environment secrets, auth profile configs and dataset contents are encrypted at rest with
`KAIJU_SECRET` (32-byte key derived with scrypt). API responses mask secret values;
exports and logs never include them.

## D12 — Local agent = CLI
`kaiju run` is the local agent for phase 1: spawns k6, aggregates, prints. The distributed
agent reuses the same runner/aggregator code in phase 4.

## D13 — Runs store full snapshots, not references
`runs.plan_snapshot` and `env_snapshot_encrypted` capture exactly what executed. Editing a
plan or environment later cannot change historical results, and a run can be replayed or
audited without joining mutable tables.

## D14 — Summaries are computed from windows, not stored counters
Ingest writes idempotent 5s windows keyed by `(run_id,bucket_start,phase,scope,group_id,
step_id,agent_id,sequence)`. Completion merges histograms and computes summaries from those
windows. Re-delivery is safe and partial agent uploads converge.

## D15 — Approval is a run state, not a queue policy
Runs above the approval threshold enter `status='pending'` with `approval_required=true` and
are invisible to agents. Admins release them to `queued` or cancel them. Keeping this in the
run row makes the decision auditable and avoids a second queue state machine.

## D16 — Scheduling uses croner and DB leases, not an external scheduler
5-field cron expressions are parsed by `croner`. The API worker claims due schedules with
`FOR UPDATE SKIP LOCKED` and advances `next_run_at` before executing, so multiple API
instances do not double-trigger. CI uses the same schedule row with an `x-kaiju-secret`
webhook header.

## D17 — Docker runs the TypeScript sources via Bun
The API, agent and sample images install the workspace with Bun and run TypeScript sources
directly with `bun`. Bun's TypeScript execution keeps workspace imports and migrations
straightforward for a self-hosted tool; bundling with tsup remains available but is not
required. Images are built from the same `bun.lock`.

## D18 — Webhook secrets are compared, not hashed
The CI webhook needs the raw secret to compare against the caller, so `webhook_secret` is
stored as text and never returned by the API. It is separate from agent/API tokens, which are
hash-only.

## D19 — MCP is stateless HTTP
`POST /mcp` creates a `StreamableHTTPServerTransport` with no session id per request and
delegates to the REST API with the caller's bearer token. No in-memory MCP session state, no
second authorization model, and horizontal scaling works without sticky sessions.

## D20 — Payload bytes are body bytes in UTF-8
`kaiju_request_size` and the response-size metric measure the encoded body, excluding headers.
The runner encodes strings with `TextEncoder`, so multibyte characters are counted at their
wire size instead of JavaScript UTF-16 code units. Stored summaries keep request and response
totals separately; averages divide by the request count, not by response samples.

## D21 — Live cards require observed samples
Queued and just-started runs do not synthesize a zero summary. The SSE snapshot returns
`summary: null` until a window or timeline point exists, and the run page hides KPI cards until
then. Active runs subscribe while pending/queued/running, reconnect with bounded backoff, and show
a stale/reconnecting badge. Terminal runs use the persisted summary.

## D22 — The JSON plan editor is lazy-loaded
CodeMirror and the schema-aware editor live behind a route-level dynamic import so the initial
application bundle does not pay for the editor. The editor ignores its own external-value
writes to avoid feedback loops and preserves the cursor on prop-driven replacements.

## D23 — Excel reports mirror the API benchmark reference
The default workbook follows the reference report: Plan comparison first (stage summary,
endpoint comparison, outcome and latency charts), then one sheet per run with a title strip,
metadata grid, seven KPI tiles, failure distribution, chart and endpoint table. Timeline,
Errors, Heatmap and SLO sheets are no longer emitted by default; Raw is opt-in. Native
DrawingML charts are injected after ExcelJS writes the workbook because ExcelJS cannot author
charts. Rate columns use Target RPS and Observed req/s; RPS/RPM dual columns are gone.

## D24 — Failure buckets reconcile to actual failures
Response-status counts include expected 4xx responses, so they cannot be treated as failures.
Exports skip zero-failure endpoints, use sampled error statuses to select failure statuses when
available, and reconcile each endpoint's bucket counts to `summary.failures` (including an
explicit unattributed bucket when the status mix is incomplete). Failure totals therefore match
the reported failure count instead of inflating past 100%.

## D25 — Named auth profiles resolve per step and suite
Runs snapshot every project auth profile referenced by the plan, including block, setup and
teardown steps, plus the environment default. Resolution is
`step.authProfile` → suite item `authProfile` → suite `authProfile` → plan `authProfile` →
environment default. A suite/item override is materialized as the plan-level profile in that
item's run snapshot; step profiles still win. A run-level override replaces the plan profile.
The runner keeps independent token/extract state per profile name so one profile cannot
overwrite another's token. A login must return 2xx; failed login aborts the protected request
and records the step as failed instead of sending it unauthenticated. Unknown names fail run
creation instead of silently running unauthenticated.

## D26 — The 1-minute rollup carries request bytes
`metric_rollup_1m` is recreated in migration 009 with `sum(request_bytes)`. The base
`metric_points` table is untouched; only the unused continuous aggregate is rebuilt and its
refresh policy reinstalled.

## D27 — MCP management is catalog-driven behind the same-origin BFF (2026-12-06)
The **Settings → MCP** page (`/settings/mcp`) is the management surface for assistant access:
same-origin endpoint and client config, token create/revoke, a searchable tool/resource
catalog, and an `initialize` handshake test. The catalog lives in
`packages/mcp/src/catalog.ts` and is served by authenticated `GET /api/mcp/info`; the page
renders that response instead of keeping a second hardcoded tool list. A test compares the
catalog with the server's `listTools`/`listResources`, so adding a tool without cataloguing it
fails the suite.

Tokens reuse `POST /api/tokens` and `DELETE /api/tokens/:id`; there is no second auth model,
and the value is shown once. MCP auth is bearer-token only: no OAuth authorization-server,
dynamic client registration or callback flow is implemented or validated, so docs must not
claim one. The handshake button uses the signed-in session, not a stored client token.

The browser talks to the API through same-origin `/api`, `/mcp` and `/healthz`; Vite's dev
proxy or the Bun `apps/web/bff.ts` production server forwards them to `KAIJU_API_URL`, read
server-side. No public `VITE_*` API URL is exposed. `/settings/mcp` is the page route and `/mcp`
is the transport endpoint; the page is linked from Settings and is directly addressable at
`/settings/mcp`. D28 later superseded the top-level sidebar placement.

## D28 — Settings, paged tables and scoped auth profiles (2026-12-06)
Navigation is grouped into Operate, Build, Infrastructure and Settings. Settings is a
task-oriented subnav (Profile, Account security, SSO, Audit logs, Environments, MCP,
Guardrails & project) instead of one long stacked page; MCP moved from the primary sidebar to
`/settings/mcp`, while `/mcp` remains the transport.

Table screens paginate and search server-side with `?limit&offset&q` and
`{items,total,limit,offset}`; editor/reference requests that omit paging params keep receiving
the complete list, so pickers never silently lose options. Environments, data sheets, plans,
runs, campaigns, suites, exports, agents, schedules, OpenAPI catalogs and audit logs expose the
common paged contract. Plan-local auth profiles live in `plan_auth_profiles` with encrypted configs,
never in plan JSON; environment profiles are private unless explicitly `shareGlobally`.
Resolution gives plan-local profiles highest precedence by name, then the selected
environment, shared environment profiles and legacy project profiles.

Plan editing uses native drag-and-drop with keyboard alternatives, FLIP movement feedback,
dirty-field highlighting and cross-group step moves. MCP setup documents OMP, Antigravity,
OpenCode, Claude Code, Cursor, VS Code and generic Streamable HTTP clients; no provider is
claimed as validated beyond the MCP protocol handshake itself.

## D29 — Admin console and DB-backed JWT authorization (2026-12-06)
Admins get a dedicated `/admin` console in the Account nav group. It owns project users
(create, role change, delete), SSO provider inventory, and root config (kill switch, approval
threshold, allowlist enforcement, project limits). User management prevents self-role changes,
self-deletion and removal of the last admin. Role changes and deletions serialize on a
per-project advisory lock inside a transaction, so concurrent requests cannot remove every
admin. Provider create/edit/delete stays available from both Admin and Settings → SSO.

JWT authentication now re-reads the user row by `(user_id, project_id)` on every request and
derives role/email from it. Demotion and deletion take effect immediately instead of waiting
for the 7-day token to expire. This adds one indexed lookup per authenticated request; admin
and project isolation checks remain at the route boundary.

## Ephemeral agent CPU/RAM telemetry in Redis, not PostgreSQL

Writing live CPU %, memory usage, and network counters to PostgreSQL on every agent heartbeat
causes unnecessary WAL volume and table/index bloat. Live resource telemetry is stored in
Redis (`kaiju:agent:telemetry:<agentId>`) with a 90s TTL (`2 × HEARTBEAT_STALE_SECONDS`) and
an automatic bounded in-memory `Map` fallback when `KAIJU_REDIS_URL` / `REDIS_URL` is unset.
PostgreSQL `agents` keeps only durable identity and configuration (`capacity_mode`, `max_vus`),
and `max_vus` is only updated when `capacity_mode = 'auto'` and the computed value changes.

## Dynamic `maxVus` auto-diagnosis from cgroup v2 / host resources

Requiring operators to guess `KAIJU_AGENT_MAX_VUS` per worker breaks when containers or pods
are vertically scaled. Agents now re-read cgroup v2 (`cpu.max`, `memory.max`, `memory.current`)
and host CPU/RAM on every heartbeat tick, reserving OS/agent headroom and computing `maxVus`
as the tighter of CPU-bound and RAM-bound capacity (`computeAutoMaxVus`). Explicit
`KAIJU_AGENT_MAX_VUS` or UI edits remain supported as `capacityMode = "manual"`.

## K8s-style pre-flight capacity analysis & weighted sharding

Equal `1/N` sharding fails on heterogeneous fleets where a small worker is given the same
load as a large worker. Modeled after `kube-scheduler` (Filter → Score → Weighted Allocation),
`analyzeClusterCapacity` scores eligible agents by live CPU/RAM headroom, emits rational k6
`execution_segment` slices proportional to capacity (e.g. `0:4/5` and `4/5:1`) with
`preferred_agent_id` shard affinity and automatic failover on retry. In `agents` (and `auto`)
mode, `POST /api/runs/analyze` checks affordability before deploy; if selected agents cannot
sustain the requested VUs/RPS, the UI presents a warning modal letting the user confirm the
auto-adjusted load or cancel.
