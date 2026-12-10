# Using kaiju

This guide covers the running local stack and the normal UI workflows.

## 1. Open and sign in

| Service | URL |
|---|---|
| Dashboard | http://localhost:8080 |
| REST API | http://localhost:8080 (dev: http://localhost:4000) |
| MCP console | http://localhost:8080/settings/mcp |
| MCP transport | http://localhost:8080/mcp |
| Sample API | http://localhost:4100 |

The MCP management page is **Settings → MCP** (direct URL `/settings/mcp`); `/mcp` is the
transport endpoint. The sidebar groups runs, plans, campaigns and suites under **Operate**;
import, data and environments under **Build**; agents, schedules and exports under
**Infrastructure**; and account-wide settings under **Account**. Admins also see **Admin**
(`/admin`) for users, SSO providers and root configuration.

### Web/API topology

The browser talks to the API through same-origin `/api`, `/mcp` and `/healthz`. The web server
proxies those paths to the API: Vite's dev proxy in development and `apps/web/bff.ts` (Bun) in
production. The API origin comes from `KAIJU_API_URL` (see `.env.example`), which is read
server-side only; there are no public `VITE_*` API URLs. Use `http://localhost:4000` locally
and `http://api:4000` for the compose `web` service. The MCP page shows
`window.location.origin + "/mcp"`.

Local development seed only (production requires `KAIJU_SEED_PASSWORD`):

```text
email:    admin@kaiju.local
password: kaiju-admin
```

Change the password and deployment secrets before exposing the instance beyond localhost.

### Single sign-on

Local email/password stays available. Admins can add **Google**, **GitHub** or a custom
**OIDC** provider (Pocket ID, Keycloak, Authentik) in **Settings → SSO providers**. The login
page lists every enabled provider. OAuth uses state + PKCE; provider secrets are encrypted at
rest and never returned by the API. Set `KAIJU_PUBLIC_URL` to the externally reachable web/API
origin so the redirect URI matches the provider console.

For a custom OIDC provider, enter its issuer URL; discovery is read from
`<issuer>/.well-known/openid-configuration`. GitHub uses OAuth2 (not OIDC) and requires the
`user:email` scope.

## 2. Mental model

| Thing | Meaning |
|---|---|
| **Plan** | Validated JSON describing scenarios, steps, load and SLOs. Never generated k6 code. |
| **Plan version** | Every save is immutable. Runs reference the exact version they executed. |
| **Group** | A k6 scenario, e.g. `constant-arrival-rate` at 100 RPS. Steps run sequentially, weighted, random, round-robin, shuffled or in parallel. |
| **Step** | One HTTP request: method, path, query, body, extraction, expected statuses, auth. |
| **Environment** | Base URL, variables, secrets, auth profile and datasets used by a run. Optional if the plan has `baseUrl`. |
| **Data sheet** | Project-level table of testcase rows. Columns are exposed as `{{column}}` variables when a step or group names the sheet as its `dataset`. |
| **Run** | One execution of one plan version, claimed by one agent or sharded across several agents. |
| **Suite** | Ordered or parallel list of plan versions. Sequential suites advance as each run finishes. |
| **Campaign** | Grid of VU × RPS cells, optional repeats/probes, producing many runs and a comparison. |
| **Agent** | Worker that claims queued runs and supervises k6. |
| **Schedule** | Cron rule or CI webhook that creates runs automatically. |

## 3. Create or edit a plan

1. Open **Plans → New plan**.
2. Edit in the **Visual** or **JSON** tab.
3. Click **Validate** and fix any listed issues.
4. Click **Create plan** for a new plan, or **Save version** on an existing one.
5. Click **Run** to queue the saved version.

A minimal plan:

```json
{
  "schemaVersion": 1,
  "name": "Homepage smoke",
  "baseUrl": "http://localhost:4100",
  "timeout": "2m",
  "warmup": "5s",
  "groups": [
    {
      "id": "browse",
      "name": "Browse",
      "executor": "constant-arrival-rate",
      "rate": 10,
      "timeUnit": "1s",
      "duration": "1m",
      "preAllocatedVUs": 10,
      "maxVUs": 30,
      "selection": "weighted",
      "steps": [
        {
          "id": "health",
          "name": "Health check",
          "method": "GET",
          "path": "/health",
          "expect": { "status": [200] }
        }
      ]
    }
  ],
  "slos": [
    { "id": "p95", "metric": "p95", "op": "<", "value": 500 }
  ]
}
```

Useful step fields: `query`, `body`, `bodyType`, `headers`, `extract`, `expect`,
`thinkTime`, `weight`, `auth` and `dataset`. See **Schema** in the plan editor for the full
contract.

### Step selection modes

Each group chooses how its steps run per iteration:

| Mode | Per iteration |
|---|---|
| `sequential` | Every step in order; extracts chain. |
| `weighted` | One step chosen by `weight`. |
| `random` | One step chosen uniformly. |
| `round-robin` | One step, cycling in order. |
| `shuffle` | Every step in random order. |
| `parallel` | All steps sent concurrently with `http.batch`; extracts do not chain. |

For **per-endpoint rates** choose executor **Per-endpoint rate**. Set `rate` on every step;
each step becomes its own k6 scenario at that rate for the group's `timeUnit`. Example: 39
steps at `rate: 100`, `timeUnit: "1s"` = 3,900 requests/s total, 100 RPS per endpoint.
`maxVUs` applies per step, so capacity is `maxVUs × step count`.

**Setup** and **teardown** run once per test (before/after scenarios). They are tagged
`phase=warmup`, excluded from summaries, and setup extractions are passed to teardown.

### Data sheets and request bodies

**Data** in the sidebar stores project-level testcase tables. Each sheet has named columns and
up to 10,000 rows; cells can be text, numbers, booleans or empty (`null`).

1. Click **Data → New sheet**, name it, and add columns and rows directly in the grid.
2. Or click **Import CSV** and pick a file / paste CSV. The first row becomes the columns;
   RFC4180 quoting, embedded commas, doubled quotes and multi-line cells are supported.
3. Click **Save sheet**.

Plans reuse sheets without duplicating data:

- Select the sheet in a step's **dataset** field. The visual editor adds the matching entry to
  `plan.datasets` automatically so validation passes.
- When a step has a body, its **Data sheet columns** chips appear above the body editor. Drag a
  chip into the body textarea or click it to insert `{{column}}` at the cursor. The JSON draft is
  committed on blur, so an insertion outside a string shows a JSON error until it is fixed.
- With no step dataset selected, chips from every project sheet are available.

At run creation the API appends every project data sheet to the immutable environment snapshot
as `<name>.csv`. A plan step with `dataset: "customers"` therefore gets a random row per
iteration and can use `{{email}}`, `{{name}}`, and so on. If the selected environment already
has a dataset with the same name, the environment wins and the data sheet is ignored for that
run. Campaign and suite runs inherit the same behaviour because they all create runs through
the same path.

### Load presets (k6 test types)

Each group has a **Load preset** row matching the k6 testing guides:

| Preset | Shape |
|---|---|
| **Smoke** | 1 VU for 1m — prove the script and target work |
| **Average load** | ramp to 10 VUs, hold 5m, ramp down |
| **Stress** | ramp 10 → 25 → 50 VUs, then down |
| **Spike** | 5 VUs → 100 VUs for 10s → recovery |
| **Soak** | 20 VUs for 1h |
| **Breakpoint** | ramping arrival rate 1 → 100 RPS in steps |

Presets preserve the group's steps, id and name. The plan timeout is extended automatically
when the preset needs longer. After applying one you can still edit every field or switch the
executor manually.

### RPS vs RPM

`rate` and campaign **RPS levels** are **requests per second**, not per minute:

- `200 RPS` = 12,000 requests/minute
- `200 RPM` = 3.33 RPS

Only `constant-arrival-rate` and `ramping-arrival-rate` groups honour RPS overrides.
`constant-vus`, `ramping-vus`, `per-vu-iterations` and `shared-iterations` send whatever their
VUs/iterations allow, so entering RPS levels or breakpoint mode for those plans is rejected by
the campaign API and warned about in the UI. Use a rate-based load preset when you need a
target RPS.

Exports and run summaries never mix the units: observed throughput is shown as both **RPS**
and **RPM**, each labelled explicitly. If a run shows about `1 RPS`, that is `60 RPM` — a
target entered as `200` means `200 RPS` (`12,000 RPM`), not `200 RPM`.

### Import endpoints from OpenAPI

1. Open **Import**.
2. Enter the spec URL, e.g. `http://sample-api:4100/openapi.json` inside Docker or
   `http://localhost:4100/openapi.json` from a host-run API.
3. Select a tag or individual endpoints.
4. Optionally create an auth profile from the detected flow.
5. Choose the target plan and click **Add steps to plan**.

Plan steps can select a named auth profile in the visual editor or JSON (`authProfile`). Steps
inherit the plan profile, which inherits the environment default; `auth: false` still disables
auth for a step. Suites set a suite-level profile and optionally override it per item; item and
suite overrides replace the plan-level profile for that run, while step profiles still win.

Auth profiles have three scopes:

- **Plan-local** — created from **Plan → Plan auth profiles** on a saved plan, encrypted and
  usable only by that plan. Same-named plan-local profiles take precedence inside that plan.
- **Environment** — created from the environment editor. Private to that environment unless
  **Share with project** is enabled.
- **Project** — legacy/shared profiles available across the project.

The composer shows the visible complete set for the plan. Plan-local profiles never appear in
another plan, plan JSON, summaries or exports.

Importing writes a new plan version. Re-sync shows added/removed endpoints and warnings for
removed endpoints still referenced by plan steps.

## 4. Run a plan

1. Open the plan in **Plans**.
2. Click **Run**.
3. Choose an environment, or leave **No environment** to use the plan's `baseUrl`.
4. Optionally set a build SHA and click **Queue run**.

The run sits in `queued` until an agent claims it. Large runs from non-admin users may enter
`pending` and require **Approve** in the run page or **Runs** view.

Run states: `pending → queued → running → completed | failed | cancelled`.

### Read the results

On the run page:

- **Live KPIs** — requests, throughput, error rate, latency, dropped iterations update every
  2 s over SSE while the run executes; the generator-health card stays blank until completion
  because partial samples are not evidence.
- **Summary** — verdict, requests, failures, RPS, latency percentiles, generator-limited state.
- **Timeline** — 5 s requests/failures/latency on a zoomable chart. Drag the slider or scroll
  to select a range; **Reset zoom** restores the full run without a page reload.
- **Endpoints** — per-step request counts, failure rate, p50/p95/p99 and sparklines. Click a
  row (or its arrow) to open a right-side drawer with latency histogram, request waterfall,
  status codes and error samples.
- **Request waterfall** — blocked (connection-slot wait), TCP handshake, TLS, send, TTFB and receive averages, plus
  request and response body bytes separately (headers excluded).
- **Errors** — sampled error responses with HTTP status, error code and response snippet;
  click a snippet to expand the full body instead of reading a truncated row.
- **Comparison** — deltas against the pinned baseline.
- **Annotations** — record deploys/incidents against the run.
- **Export** — download the workbook.

**Stop** requests cancellation; the agent stops k6 and reports final state.

## 5. Suites

1. **Suites → New suite**.
2. Choose sequential or parallel.
3. Add plan versions in order; optionally set an environment and label per item.
4. Enable **Continue on failure** if later items should still run.
5. Create, then click **Run suite**.

Sequential suites create the next run only after the previous run completes. Use suites for
stage-based benchmarks: 20 RPS → 50 RPS → 100 RPS, smoke → load, etc.

## 6. Campaigns

1. **Campaigns → New campaign**.
2. Pick a plan version and optional environment.
3. Enter VU levels and RPS levels, e.g. `5, 10, 20` × `10, 25, 50`. RPS levels are
   requests per second.
4. Set repeats (variance/drift), enable randomization if order matters.
5. Optionally add a baseline probe and breakpoint mode. Breakpoint mode requires an
   arrival-rate group; VU-only plans reject RPS levels and breakpoint mode instead of
   silently ignoring the rate.
6. Click **Create campaign (N runs)**.

Campaign detail shows the capacity curve, knee point, endpoint × cell heatmap, variance
between repeats, drift warnings and each cell's run. Breakpoint campaigns release the next
stage only after the previous stage satisfies its SLO verdict.

## 7. Schedules and CI

1. **Schedules → New schedule**.
2. Choose a plan or suite, a 5-field cron expression in **UTC**, optional environment and
   optional webhook secret.
3. Save. Use **Run now** to test immediately.

With a webhook secret, CI can trigger the same schedule:

```bash
curl -X POST http://localhost:8080/api/webhooks/<schedule-id> \
  -H 'content-type: application/json' \
  -H 'x-kaiju-secret: <webhook-secret>' \
  -d '{"buildSha":"abc123"}'
```

The response contains the created `runId`.

## 8. Exports

Use **Export** from a run, a campaign, or selected runs on the Runs page.

- Default template: detailed **benchmark** workbook.
- Sheets: **Plan comparison**, then one report sheet per run. Requesting raw rows adds **Raw**.
- **Plan comparison**: stage summary, endpoint comparison across stages, stage-outcome chart,
  and latency-scaling chart.
- Per-run sheet: title/subtitle strips, metadata grid, seven KPI tiles, failure distribution,
  endpoint performance table, and a failure-distribution chart.
- Rate columns are labelled **Target RPS**, **Observed req/s**, and **Measured (s)**. Per-run
  metadata shows measured duration and warm-up seconds. Target RPS is read from the run's
  immutable plan snapshot (campaign overrides already applied); VU/iteration plans show
  **VU-based** instead of a misleading rate. CSV appends `targetRps` and `rpm`; JSON adds a `rate`
  object per run.
- `classic` template remains available through the API (`template: "classic"`).
- Formats: `xlsx`, `csv`, `json`; optional raw windows (`includeRaw`).

Export jobs are queued; the UI polls until the file is ready.

## 9. Agents

The running Docker agent is **`kaiju-agent-1`**, online with a 500 VU cap. Its token is stored
in `.env` as `KAIJU_AGENT_TOKEN`.

Add an agent from the UI: **Agents → Add agent**, enter name/region/max VUs/labels, then copy
the token shown once. The dialog also generates the full start command; copy it and run it as
is (Bun plus k6 from a checkout, or the published Docker image when `KAIJU_AGENT_IMAGE` is
configured). A newly registered agent stays **offline** until its worker sends the first
heartbeat; status becomes online within one heartbeat interval (15 s). The UI also marks an
agent offline after 45 s without a heartbeat. All generated commands use the project **Host
URL**, so an agent started anywhere points back at the right deployment.

Add another agent from the API:

```bash
# 1. Create the agent and receive a write-once token
JWT=$(curl -s -X POST http://localhost:4000/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"admin@kaiju.local","password":"kaiju-admin"}' | jq -r .token)

curl -s -X POST http://localhost:4000/api/agents/register \
  -H "authorization: Bearer $JWT" \
  -H 'content-type: application/json' \
  -d '{"name":"agent-2","region":"local","maxVus":500}'
```

Run the worker on a host with k6 installed:

```bash
KAIJU_SERVER_URL=http://localhost:4000 \
KAIJU_AGENT_TOKEN=agent_... \
KAIJU_AGENT_NAME=agent-2 \
KAIJU_AGENT_MAX_VUS=500 \
bun run --cwd apps/agent start
```

Or build/run the `kaiju-agent` Docker image with the same environment variables. Each agent
needs a **unique name and token**; the token identifies the agent row.

The **Agents** page streams the fleet every 2 s: current run, last finished run, completed and
failed counts, heartbeat, labels and max VUs. A queued run is not claimed when its VU demand
exceeds the agent's `maxVus`, or when no agent is online.

### Spread a plan across agents

Plan editor → **Agent distribution**:

| Mode | Behaviour |
|---|---|
| **Single agent** | One agent claims the whole run (default). |
| **All matching agents** | One run is split into k6 execution segments across online agents. |
| **Selected agents** | Split across the agents you tick. |

Optional **Shards** caps the number of segments (1–16). Without it the API uses the number of
matching online agents. Each shard reports its own agent, status and `executionSegment` on the
run detail page; metrics and summaries merge into one run. Agent capacity is checked per shard
(`plan VU demand / shard count`), not for the whole run.

Use this when one agent's `maxVus` cannot carry the target, or when each API group should be
driven from multiple machines. For **100 RPS per endpoint**, create one `per-endpoint-rate`
group per API (or use sequential selection with every step) — distribution splits load, it
does not multiply a weighted group's per-endpoint rate.

## 10. MCP (Claude / other clients)

Open **Settings → MCP**, or go directly to `/settings/mcp`. The page has three areas:

- **Connection** — the endpoint derived from the project **Host URL** (Settings → Guardrails &
  project; empty falls back to the browser origin), provider cards for OMP, Antigravity,
  OpenCode, Claude Code, Cursor, VS Code and a generic remote client, each with a copy-ready
  config and token-environment placeholder, plus a copyable AI install prompt.
- **Access tokens** — create a project token, see every project token's prefix, scopes,
  last-used time and state, and revoke it.
- **Capabilities** — a searchable catalog of all 79 tools in 11 groups plus 6 resources.
  Groups are collapsed by default; searching expands matching groups.

**Test connection** sends an MCP `initialize` request with your signed-in session. It checks
the endpoint and gateway, not a token that is only configured in an external client.

The page route is `/settings/mcp`; `/mcp` is the transport endpoint, so do not use `/mcp` as a
browser page URL.

### Create a token

1. Open **Settings → MCP → Access tokens**.
2. Enter a name (for example `claude`) and keep the default scopes `read`, `write`, `run`,
   `mcp`. The transport requires `mcp`; the other scopes record the intended access for the
   client.
3. Click **Create token** and copy the value from the one-time dialog. Only a prefix and a
   hash are stored; the value cannot be shown again.
4. Click **Revoke** when a client should stop. Revocation is immediate; last-used and revoked
   state stay visible in the list.

Tokens belong to the current project; a client using one sees only that project. Admins and
members can create tokens. The same token can be created from the API (Docker: `:8080`;
the dev API is `:4000`):

```bash
JWT=$(curl -s -X POST http://localhost:8080/api/auth/login \
  -H 'content-type: application/json' \
  -d "{\"email\":\"admin@kaiju.local\",\"password\":\"$KAIJU_SEED_PASSWORD\"}" | jq -r .token)
curl -s -X POST http://localhost:8080/api/tokens \
  -H "authorization: Bearer $JWT" \
  -H 'content-type: application/json' \
  -d '{"name":"claude","scopes":["read","write","run","mcp"]}'
```

### Connect a client

The page shows the endpoint for the current origin. Docker:
`http://localhost:8080/mcp`; local Vite: `http://localhost:5173/mcp`. Claude Code:

```bash
claude mcp add --transport http kaiju http://localhost:8080/mcp \
  --header "Authorization: Bearer kaiju_..."
```

Generic client JSON (the page provides the same block with the current URL):

```json
{
  "mcpServers": {
    "kaiju": {
      "type": "http",
      "url": "http://localhost:8080/mcp",
      "headers": { "Authorization": "Bearer <YOUR_TOKEN>" }
    }
  }
}
```

To let a coding agent do the install, select the client tab and copy the **AI install prompt**
under the snippet. It names the config file, includes the exact entry, and tells the agent to
keep the token as the `KAIJU_MCP_TOKEN` placeholder and report the export command.

### Capabilities

The **Capabilities** panel is rendered from `GET /api/mcp/info`, so it matches the running
server. Use the filter box to search names and descriptions. The catalog is 79 tools in 11
groups:

| Group | Tools | Covers |
| --- | ---: | --- |
| Plans & versions | 10 | plan CRUD, RFC 6902 JSON Patch edits, validation, groups/steps, versions, baseline pinning |
| Runs & results | 17 | run creation/status, timeline, steps, histogram, errors, logs, annotations, comparison, exports |
| Approvals | 3 | list, approve and reject pending runs |
| Suites | 7 | create/list suites, run and inspect suite runs |
| Campaigns | 4 | create/list campaigns, cells, stop |
| Environments & auth | 10 | environments, auth profiles, SSO provider listing |
| Data sheets | 6 | sheets CRUD and CSV parsing |
| Schedules | 6 | cron schedules, triggers, webhooks |
| OpenAPI | 6 | import, list, inspect, filter, resync, delete sources |
| Agents | 2 | list/register agents |
| Access & project | 8 | tokens, project, settings, limits, audit |

Example requests:

- “List my plans.”
- “Import https://api.example.com/openapi.json and add GET /health to plan X.”
- “Validate plan X, then run it.”
- “Compare the last two runs and export the newer one.”

MCP authentication is bearer-token only. `/mcp` has no OAuth authorization-server or callback
flow; use the API token above. The server is stateless, and run creation is rate-limited by the
API.

## 11. CLI

```bash
bun run kaiju validate packages/schema/examples/plan.json
bun run kaiju run packages/schema/examples/plan.json
bun run kaiju agent start --server http://localhost:4000 --token agent_... --once
```

`kaiju run` executes locally with k6; it does not need the API or an agent. `--json` emits
machine-readable output.

## 12. Guardrails and settings

**Settings** is split into **Profile**, **Account security**, **Single sign-on**, **Audit logs**,
**Environments**, **MCP**, and **Guardrails & project**:

- **Profile** — display name and account identity.
- **Account security** — password change with current-password verification.
- **Single sign-on** — OAuth/OIDC provider management.
- **Audit logs** — server-paginated, searchable audit history.
- **Environments** — targets, secrets, datasets and owned auth profiles.
- **MCP** — client setup, access tokens and the tool catalog.
- **Guardrails & project** — kill switch, approval threshold, allowlist enforcement, project
  limits and audit history.

### Administration

Admins also see **Account → Admin** (`/admin`). The admin page owns project users, SSO provider
inventory and root configuration:

- **Users** — create users with a role, change roles, and delete accounts. Roles are re-read
  from the database on every request, so demotion or deletion invalidates existing sessions
  immediately.
- **Single sign-on** — add, edit and delete Google, GitHub or custom OIDC providers directly
  under Admin. The same providers are also available from Settings → SSO.
- **Root config** — kill switch, approval VU threshold, allowlist enforcement, project name and
  project VU/duration/rate limits.
- **Overview** — user, provider, plan, run and online-agent counts.

Environment datasets and secrets are encrypted at rest. Project data sheets are stored as
JSONB in the project database and are readable by any authenticated project member. API
responses expose secret keys, never values. Logs and exports redact them.

## 13. Safety rules

- Only load-test systems you own or have explicit written authorization to test.
- The current **Buildx API** plans target `https://api.thietkeai.com.vn`. They have not been
  executed by this deployment.
- Prefer a staging environment and a short warm-up/timeout before high-VU tests.
- Start with a smoke run, then a single cell, then the full campaign/suite.

## 14. Troubleshooting

| Symptom | Check |
|---|---|
| `Authentication required` | Session expired — sign in again. Plan validation now requires auth. |
| Run stays `queued` | Agent online? VU demand ≤ agent `maxVus`? Kill switch off? Allowlist allows target? |
| Run is `pending` | Approval threshold exceeded; approve as admin. |
| Agent offline / 401 | Token revoked or `.env` changed; create a new agent token and restart the agent. |
| Import fails on private URL | Set `KAIJU_ALLOW_PRIVATE_IMPORT=1` for local demos only. |
| Campaign creation produces many runs | Grid = VU levels × RPS levels × repeats; use a small grid first. |
| Export not ready | Jobs are queued; wait for `done`, then download again. |
| Plan validation passes but run fails | Check environment/base URL, target reachability, auth and expected statuses. |

## 15. Current instance

- Project: **Buildx Benchmarks**
- Plans (36 endpoints, 100 VUs, 8m): 20 RPS, 50 RPS, 100 RPS
- Suite: **Buildx API · 100 VU rate suite** (sequential)
- Agent: **kaiju-agent-1**, `local`, 500 max VUs, online
- Runs: none yet
