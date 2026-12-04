# kaiju

**Release the kaiju on your API.** Distributed k6 load testing, plans as data, results you can read.

kaiju wraps k6 in a self-hostable platform: import an OpenAPI spec, pick endpoints, define
plans as validated JSON, run them on agent workers, and read the results on dashboards or in
Excel exports. The same plan JSON is edited by the UI, REST API, CLI and MCP server.

## Status

Phase 1 complete: JSON Schema plan format, generic k6 runner, local agent CLI.
See `PROGRESS.md` for the current phase and `DECISIONS.md` for recorded tradeoffs.

## Quickstart (local)

```bash
pnpm install
pnpm dev:sample            # bundled sample API on :4100
pnpm kaiju run packages/schema/examples/plan.json \
  --env packages/schema/examples/env.local.json
```

The CLI validates the plan, writes it and its environment to a temp dir, runs the generic
`packages/runner/k6/runner.js` under k6, aggregates the metric stream into 5s windows and
prints per-group/per-step summaries plus the SLO verdict.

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
              │ TimescaleDB │────▶ dashboards / Excel
              └─────────────┘
```

## Packages

| Package | Purpose |
| --- | --- |
| `@kaiju/schema` | Plan/environment/auth/suite/campaign zod schemas + JSON Schema |
| `@kaiju/histogram` | Fixed logarithmic, exactly mergeable latency histograms |
| `@kaiju/runner` | Generic k6 script, plan→options compiler, metric aggregation, summaries |
| `@kaiju/importer` | SSRF-safe OpenAPI import |
| `@kaiju/export` | ExcelJS reports (Classic template) and CSV/JSON |
| `@kaiju/mcp` | Streamable HTTP MCP server |
| `@kaiju/api` | Fastify API, queue, ingest, dashboards data |
| `@kaiju/web` | React + ECharts UI |
| `@kaiju/agent` | Worker that claims runs and supervises k6 |
| `@kaiju/cli` | `kaiju` binary |
| `@kaiju/sample-api` | Bundled target API for demos and tests |

## Plan format

Plans are data. A plan has groups (k6 scenarios), steps (HTTP requests) with optional
variable extraction, reusable step blocks, datasets, SLOs and an auto-abort policy.
The canonical schema is `packages/schema/src/plan.ts`; the generated JSON Schema is
served by the API and MCP server. See `packages/schema/examples/plan.json`.

## Tests

```bash
pnpm test
```

Covered in phase 1: plan validation and defaults, plan→k6 options, SLO→threshold
compilation, histogram merge invariants, 5s aggregation and warm-up exclusion, and a
real k6 end-to-end run against the sample API.

## License

MIT
