# kaiju

[![Artifact Hub](https://img.shields.io/endpoint?url=https://artifacthub.io/badge/repository/kaiju)](https://artifacthub.io/packages/search?repo=kaiju)
[![Docker Images](https://github.com/sekai-labs/kaiju/actions/workflows/docker-ghcr.yml/badge.svg)](https://github.com/sekai-labs/kaiju/actions/workflows/docker-ghcr.yml)
[![Helm Release](https://github.com/sekai-labs/kaiju/actions/workflows/helm-release.yml/badge.svg)](https://github.com/sekai-labs/kaiju/actions/workflows/helm-release.yml)

**Release the kaiju on your API.** Distributed k6 load testing, plans as data, results you can read.

kaiju wraps k6 in a self-hostable platform: import an OpenAPI spec, pick endpoints, define
plans as validated JSON, run them on agent workers, and read the results on dashboards, through
the REST API, or in Excel exports. The same plan JSON is edited by the UI, REST API, CLI and
MCP server. The monorepo uses Bun workspaces and Turborepo for installs, builds and tests.

## What is here

- **Plans are data.** No generated k6 code. One generic `runner.js` compiles any validated
  plan into k6 scenarios. Plans use groups (scenarios), step selection modes
  (`sequential`, `weighted`, `random`, `round-robin`, `shuffle`, `parallel`), per-endpoint
  rate groups, reusable blocks, setup/teardown, extraction, datasets, SLOs and auto-abort.
- **Immutable plan versions.** Every saved edit creates a version with a hash; runs store the
  plan and encrypted environment snapshot they actually executed.
- **Distributed agents.** Postgres queue (`FOR UPDATE SKIP LOCKED`), lease-based execution with
  zombie fencing and server-side reaper watchdogs, live CPU/RAM/network telemetry stored in
  Redis (with in-memory fallback), and real-time `maxVus` auto-sizing from cgroup v2/host
  CPU & RAM (no static `KAIJU_AGENT_MAX_VUS` env required). A Kubernetes-style pre-flight
  scheduler (`auto`, `all`, `agents`, `single`) analyzes live agent capacity, distributes
  weighted k6 `execution_segment` slices proportionally, and warns before deploy if VUs/RPS
  must be scaled down to fit selected agents. Metrics merge into one summary.
- **Admin console.** `/admin` (admin-only) manages project users, SSO provider inventory and
  configuration, and project guardrails.
- **SSO.** Local email/password plus Google, GitHub and custom OIDC (Pocket ID, Keycloak,
  Authentik) configured in Admin or Settings; state + PKCE, no external auth service required.
- **Exactly mergeable latency histograms.** Percentiles are computed from 137-bucket log
  histograms merged across agents and windows; they are never averaged.
- **OpenAPI import.** SSRF-safe fetch, endpoint catalog with tags/search, auth-flow detection,
  resync with removed-in-use warnings.
- **Campaigns and suites.** VU × rate grids, repeats with variance/drift, probes, capacity
  curve, breakpoint gating, sequential/parallel suites.
- **Exports.** ExcelJS benchmark workbook (Plan comparison, per-stage metadata/KPI/failure/
  endpoint detail, native stage and failure charts, optional Raw), plus CSV/JSON. A legacy
  `classic` template remains available.
- **MCP.** Stateless Streamable HTTP server with 79 tools in 11 groups — plans/versions,
  runs/results, approvals, suites, campaigns, environments/auth, data sheets, schedules,
  OpenAPI, agents, and access/project — plus a sidebar page for endpoint config, token
  lifecycle, a searchable catalog and an `initialize` handshake test.
- **Guardrails.** Kill switch, VU/duration/rate limits, target allowlist, metadata-IP blocking,
  approval threshold for large non-admin runs, audit log, rate-limited run/export creation.

## Quickstart (Docker)

```bash
cp .env.example .env
# Fill KAIJU_JWT_SECRET, KAIJU_SECRET, KAIJU_SEED_PASSWORD, and
# KAIJU_SEED_AGENT_TOKEN in .env before continuing.
docker compose up --build
```

- UI: <http://localhost:8080>
- Admin console: <http://localhost:8080/admin> (admin-only)
- API: no published port; use <http://localhost:8080> (dev: <http://localhost:4000>)
- MCP console: <http://localhost:8080/settings/mcp> (Settings → MCP)
- MCP endpoint: `http://localhost:8080/mcp`
- Sample API: <http://localhost:4100> (also serves `/openapi.json`)

Seed the demo project (admin, plan, synthetic runs, baseline, demo agent token):

```bash
docker compose run --rm api bun run --cwd apps/api seed
```

Log in with `admin@kaiju.local` and the `KAIJU_SEED_PASSWORD` you set. The compose
agent uses `KAIJU_AGENT_TOKEN`, which falls back to `KAIJU_SEED_AGENT_TOKEN`; set
`KAIJU_AGENT_TOKEN` explicitly if you want a different agent credential.

Inside compose, import the bundled spec with
`http://sample-api:4100/openapi.json` (the API container resolves that name). From a
host-run API use `http://localhost:4100/openapi.json`. The sample API lives on a
private Docker network, so set `KAIJU_ALLOW_PRIVATE_IMPORT=1` in `.env` for this
demo import only; leave it `0` otherwise.

Self-service signup is disabled by default. Set `KAIJU_ALLOW_REGISTRATION=1` only
for an instance where anyone reaching the UI should be able to create an account.

### Published images

`.github/workflows/docker-ghcr.yml` builds and pushes one image per app to GHCR on pushes to
`main`, `v*` tags, and manual dispatch:

```text
ghcr.io/<owner>/kaiju-api
ghcr.io/<owner>/kaiju-web
ghcr.io/<owner>/kaiju-agent
ghcr.io/<owner>/kaiju-sample-api
```

Tags include the branch/tag, short commit SHA, SemVer (`v0.2.0` → `0.2.0`, `0.2`), and
`latest` on the default branch. Pull requests build the images but do not push.

## Quickstart (local development)

```bash
bun install
docker compose -f infra/docker-compose.dev.yml up -d   # Timescale on :5433
bun run migrate
bun run seed

bun run dev:sample   # sample API on :4100
KAIJU_ALLOW_PRIVATE_IMPORT=1 bun run dev:api   # API on :4000 (private import for the demo)
bun run dev:web      # Vite UI on :5173
KAIJU_AGENT_TOKEN=agent_dev_kaiju_demo_agent_token bun run dev:agent   # local seed default only
```

Run a plan locally without the server:

```bash
bun run kaiju validate packages/schema/examples/plan.json
bun run kaiju run packages/schema/examples/plan.json
```

`bun run kaiju` validates the plan, runs the generic k6 script, aggregates 5s windows and prints
per-group/per-step summaries plus the SLO verdict. `kaiju agent start --server <url> --token
<agent-token>` runs the distributed worker (also available as `KAIJU_AGENT_TOKEN=... bun run
--cwd apps/agent start`).

## Configuration

The browser talks to the API through same-origin `/api`, `/mcp` and `/healthz`. The web server
is a small BFF: Vite's dev proxy in development and `apps/web/bff.ts` (Bun) in production. Both
forward those paths to `KAIJU_API_URL`, which is read server-side and never embedded in the
browser bundle. There are no public `VITE_*` API URLs, and the MCP page shows
`window.location.origin + "/mcp"`.

| Variable | Read by | Value |
| --- | --- | --- |
| `KAIJU_API_URL` | web server (Vite dev proxy or Bun BFF) | API origin: `http://localhost:4000` locally, `http://api:4000` for the compose `web` service. |

`.env.example` documents the variable; the Vite dev server loads the repo-root `.env`
server-side. The compose `web` service sets `KAIJU_API_URL=http://api:4000`; the browser still
talks only to `http://localhost:8080`.

## Architecture

```
              ┌─────────────┐     plan JSON      ┌──────────────┐
 OpenAPI ───▶ │  importer   │ ──────────────────▶ │  schema      │
              └─────────────┘                    │  (zod + JSON │
              ┌─────────────┐                    │   Schema)    │
 UI / MCP ──▶ │  api        │ ◀────────────────▶ │              │
              └──────┬──────┘                    └──────────────┘
                     │ queue (Postgres SKIP LOCKED)
              ┌──────▼──────┐   plan + env   ┌──────────────┐
              │  agent      │ ─────────────▶ │ k6 runner.js │
              │  (heartbeat)│ ◀───────────── │  (generic)   │
              └──────┬──────┘  5s windows    └──────────────┘
                     │
              ┌──────▼──────┐
              │ TimescaleDB │────▶ dashboards / Excel / MCP
              └─────────────┘
```

## Packages

| Package | Purpose |
| --- | --- |
| `@kaiju/schema` | Plan/environment/auth/suite/campaign zod schemas + JSON Schema |
| `@kaiju/histogram` | Fixed logarithmic, exactly mergeable latency histograms |
| `@kaiju/runner` | Generic k6 script, plan→options compiler, metric aggregation, summaries |
| `@kaiju/importer` | SSRF-safe OpenAPI import and auth-flow detection |
| `@kaiju/export` | ExcelJS benchmark reports and CSV/JSON |
| `@kaiju/mcp` | Streamable HTTP MCP server |
| `@kaiju/api` | Fastify API, queue, ingest, summaries, campaigns, suites, schedules |
| `@kaiju/web` | React + ECharts UI |
| `@kaiju/agent` | Worker that claims runs and supervises k6 |
| `@kaiju/cli` | `kaiju` binary |
| `@kaiju/sample-api` | Bundled target API for demos and tests |

## Plans

Plans are validated data. A plan has groups (k6 scenarios), steps (HTTP requests) with
optional variable extraction, reusable step blocks, datasets, SLOs and an auto-abort policy.
The canonical schema is `packages/schema/src/plan.ts`; JSON Schema is served at
`GET /api/plans/schema` and as MCP resources. Examples live in
`packages/schema/examples/`.

```json
{
  "schemaVersion": 1,
  "name": "Checkout load",
  "baseUrl": "http://localhost:4100",
  "groups": [
    {
      "id": "checkout",
      "name": "Checkout",
      "executor": "constant-arrival-rate",
      "rate": 20,
      "duration": "2m",
      "steps": [{ "id": "create-order", "method": "POST", "path": "/orders", "weight": 1 }]
    }
  ],
  "slos": [{ "id": "p95", "metric": "p95", "op": "<", "target": 300, "scope": "overall" }]
}
```

## MCP

Open **Settings → MCP** (direct URL `/settings/mcp`). The page shows the endpoint derived
from the project **Host URL** (Settings → Guardrails & project; empty falls back to
`window.location.origin`), copy-ready client setup for OMP, Antigravity, OpenCode, Claude Code,
Cursor, VS Code and generic Streamable HTTP clients, a copyable **AI install prompt**, token
lifecycle, a searchable catalog of every tool and resource, and **Test connection**, which
performs an MCP `initialize` handshake with the signed-in session. `/mcp` remains the
Streamable HTTP transport endpoint.

Create a token in **Settings → MCP → Access tokens** (the default set is `read`, `write`, `run`, `mcp`;
the transport requires `mcp`), copy it from the one-time dialog, then register the server:

```bash
claude mcp add --transport http kaiju http://localhost:8080/mcp \
  --header "Authorization: Bearer kaiju_..."
```

Local Vite development uses `http://localhost:5173/mcp`; the page always shows the current
endpoint. Every provider card also has **Copy prompt**, which hands the same entry to a coding
agent that writes the client config and keeps the token in `KAIJU_MCP_TOKEN`. The same token can
be created with the REST API (the value is returned once; Docker serves it at `:8080`, the dev
API at `:4000`):

```bash
JWT=$(curl -s -X POST http://localhost:8080/api/auth/login \
  -H 'content-type: application/json' \
  -d "{\"email\":\"admin@kaiju.local\",\"password\":\"$KAIJU_SEED_PASSWORD\"}" | jq -r .token)
curl -s -X POST http://localhost:8080/api/tokens \
  -H "authorization: Bearer $JWT" -H 'content-type: application/json' \
  -d '{"name":"claude","scopes":["read","write","run","mcp"]}'
```

`GET /api/mcp/info` returns the catalog (`toolCount`, `groups`, `resources`), endpoint and
instructions; the page renders this response. The server is stateless and rate-limits run
creation through the API.

79 tools in 11 groups cover plans/versions and baseline pinning; runs/results (timeline, steps,
histogram, errors, logs, annotations, exports); approvals; suites; campaigns; environments,
auth profiles and SSO provider listing; data sheets and CSV; schedules/webhooks; OpenAPI
import; agents; and tokens/project/settings/audit. Six resources expose the plan/environment/
auth/suite/campaign JSON Schemas and an example plan.

MCP authentication is bearer-token only. `/mcp` does not implement or validate an OAuth
authorization-server/callback flow; use a kaiju API token.

## Safety

- k6 only targets the plan base URL; the API enforces a project target allowlist, blocks
  private/metadata hosts on import, and limits VUs/duration/rate.
- Secrets and datasets are AES-256-GCM encrypted at rest. DTOs expose secret **keys**, never
  values; logs and exports redact them.
- Agent tokens can only register/heartbeat/claim/ingest; they never receive DB credentials.
- Large runs from non-admins require approval above `settings.approvalVuThreshold`.
- Run/export/schedule/webhook creation is rate limited.

## Tests

```bash
bun run test
```

Covers plan validation/defaults, k6 option/threshold compilation, histogram merge invariants,
5s aggregation, a real k6 end-to-end run, OpenAPI import/auth detection, Excel cell layout,
agent protocol, API routes (plans, ingest, summary, exports, schedules/webhooks), MCP JSON
Patch and catalog/tool-list parity, and web client/timeline helpers.

## Docs

- [`docs/USAGE.md`](docs/USAGE.md) — step-by-step UI/CLI/MCP operating guide.
- [`docs/api.md`](docs/api.md) — REST contract, DTOs, agent protocol, MCP.

## License

[MIT](LICENSE)
