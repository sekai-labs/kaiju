# Progress

All seven phases implemented. Remaining work is hardening: larger end-to-end campaign runs,
more browser coverage and production deployment tuning.

## Phase 1 — schema + runner + local agent — DONE

- [x] `packages/schema`: zod plan/env/auth/suite/campaign schemas, defaults, semantic checks,
      JSON Schema generation, examples.
- [x] `packages/histogram`: 137-bucket logarithmic histogram, exact merge, interpolated
      percentiles, clipped-at-timeout detection.
- [x] `packages/runner/k6`: generic `runner.js`, plan→options/thresholds compiler, 32 static
      exec exports, datasets via SharedArray, auth login/refresh/extraction, extraction chaining,
      weighted/sequential step selection.
- [x] `packages/runner/src`: 5s metric aggregation from k6 JSON, merged summaries, SLO verdicts,
      generator-limited detection, local k6 supervisor.
- [x] `apps/sample-api`: bundled sample API including `/openapi.json`.
- [x] `apps/cli`: `kaiju run`, `kaiju validate`, `kaiju schema`, `kaiju agent start`.
- [x] Tests: schema, histogram, runner, real k6 e2e. All passing.

## Phase 2 — DB, API, history, summaries, results page, Classic Excel — DONE

- [x] Timescale migration (projects/users/tokens/plans/versions/environments/auth
      profiles/OpenAPI sources/agents/runs/metrics/errors/agent samples/summaries/annotations/
      settings/audit/jobs), hypertable, 1m continuous aggregate, retention.
- [x] AES-256-GCM secret storage, scrypt passwords, HS256 JWT, API and agent tokens.
- [x] Fastify API: auth, plans (immutable versions), environments, auth profiles, runs,
      agents, settings, audit, idempotent metric ingest, stored summaries, timeline,
      histogram, errors, comparison, annotations, SSE stream, run logs.
- [x] Guardrails: kill switch, VU/duration/rate limits, allowlist, metadata-host rejection.
- [x] Seed: admin, demo plan, environment/auth profile, four synthetic runs, pinned baseline,
      demo agent.
- [x] React UI: login, runs list, run dashboard with ECharts timeline/histogram, endpoint
      table, offenders, comparison, annotations, plans visual+JSON editor, environments,
      auth profiles, settings/audit, agents.

## Phase 3 — OpenAPI import, picker, auth profiles, environments — DONE

- [x] `@kaiju/importer`: JSON/YAML OpenAPI 2/3, `$ref` resolution, parameters, request bodies,
      servers, tags, SSRF protection (private/metadata ranges, redirect cap, size/time caps).
- [x] Login-flow detection, token extraction (JSONPath/header/status), bearer/basic/API-key
      application.
- [x] Import/resync/diff/removed-in-use API and UI import screen.

## Phase 4 — agents, queue, live metrics, dashboard, SLOs, auto-abort — DONE

- [x] `@kaiju/agent`: registration, heartbeat, polling/claim, k6 supervision, 5s batching,
      system samples, log streaming, cancel polling, redaction.
- [x] Queue via `FOR UPDATE SKIP LOCKED`; run leasing, reaping, agent status.
- [x] SSE run stream, live dashboard, agent CPU/memory charts, run logs.
- [x] SLO verdicts, generator-limited detection, auto-abort in k6 and agent.

## Phase 5 — campaigns, repeats/variance, baselines, Excel sheets — DONE

- [x] Campaign grid expansion, probes, repeats with variance/drift, capacity curve (knee),
      endpoint × cell heatmap, breakpoint stage gating.
- [x] Baseline pinning and step/overall comparison.
- [x] `@kaiju/export`: ExcelJS Classic workbook (Summary, Timeline, Errors, Heatmap, SLO,
      optional Raw, plan comparison), CSV and JSON; queued export jobs + download.
- [x] Campaign comparison UI and campaign Excel export.

## Phase 6 — MCP, suites, guardrails, audit, scheduling, CI — DONE

- [x] `@kaiju/mcp`: 79 tools in 11 groups, 6 resources, RFC 6902 JSON Patch, typed API client,
      catalog/tool-list parity test.
- [x] Stateless Streamable HTTP `/mcp` route with bearer auth; authenticated
      `GET /api/mcp/info` catalog.
- [x] MCP sidebar page (`/mcp-console`): same-origin endpoint and client config, one-time token
      create/revoke, searchable 79-tool/11-group catalog and `initialize` handshake test.
- [x] Same-origin web BFF (`/api`, `/mcp`, `/healthz` → `KAIJU_API_URL`): Vite dev proxy in
      development, Bun `apps/web/bff.ts` in production; no public `VITE_*` API URL.
- [x] Suites (sequential/parallel, continue-on-failure) with orchestrated advancement.
- [x] Approval threshold for non-admin large runs; admin approve/reject and approvals list.
- [x] Cron schedules, manual trigger, CI webhooks with per-schedule secrets.
- [x] Run/export/import/schedule/webhook rate limits; audit coverage.
- [x] Docker images (`kaiju-api`, `kaiju-web`, `kaiju-agent`, sample API) and full compose.
- [x] API integration tests (plans, ingest, summary, exports, schedules, webhooks).
- [x] Docs: README, API contract, decisions.

## Phase 7 — resilience, security hardening, live telemetry & K8s-style scheduler — DONE

- [x] Lease-based run/shard execution (`020_run_shard_leases_and_retries.sql`), zombie fencing
      (`409 Conflict`), server-side reaper watchdogs (`reapStaleAgents`, `reapExpiredLeases`,
      `reapTimedOutRuns`), `failFast`, `SerialQueue.drain()`, and process-group k6 cleanup.
- [x] Security hardening: project-scoped summaries & export workers, log secret redaction &
      bounds, OpenAPI importer size/encoding caps, atomic approvals, security headers,
      sanitized `/readyz`, and registration conflict mapping.
- [x] Container CVE reduction: `oven/bun:1.4.5-alpine` multi-stage production Dockerfiles,
      Trivy CI scanning, and updated TimescaleDB/Redis chart defaults.
- [x] Ephemeral live agent CPU/RAM/network telemetry stored in Redis (`agent-telemetry.ts`,
      TTL + in-memory fallback) and streamed live to `AgentsPage`.
- [x] Dynamic `maxVus` auto-diagnosis (`computeAutoMaxVus` from cgroup v2/host CPU & RAM),
      recalculated on every heartbeat without requiring `KAIJU_AGENT_MAX_VUS`.
- [x] K8s-style capacity analyzer & weighted scheduler (`scheduler.ts`, `POST /api/runs/analyze`,
      `021_agent_capacity_and_scheduler.sql`): proportional k6 `execution_segment` sharding,
      `preferred_agent_id` claim routing with failover, `"auto"` and `"agents"` modes, and a
      pre-deploy capacity warning modal (`Confirm & Run` or `Cancel`).
