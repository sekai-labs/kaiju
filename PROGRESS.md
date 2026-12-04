# Progress

## Phase 1 — schema + runner + local agent — DONE

- [x] `packages/schema`: zod plan/env/auth/suite/campaign schemas, defaults, semantic checks,
      JSON Schema generation.
- [x] `packages/histogram`: 137-bucket logarithmic histogram, exact merge, interpolated
      percentiles, clipped-at-timeout detection.
- [x] `packages/runner/k6`: generic `runner.js`, plan→options/thresholds compiler, 32 static
      exec exports, datasets via SharedArray, auth login/refresh/extraction, JSONPath chaining,
      weighted/sequential step selection.
- [x] `packages/runner/src`: 5s metric aggregation from k6 JSON, merged summaries, SLO verdicts,
      generator-limited detection, local k6 supervisor.
- [x] `apps/sample-api`: bundled sample API.
- [x] `apps/cli`: `kaiju run`, `kaiju validate`, `kaiju schema`, dry-run and JSON output.
- [x] Tests: schema (11), histogram (7), runner (13), k6 e2e (1). All passing.

Acceptance: `kaiju run` executes a plan with one constant-vus and one
constant-arrival-rate scenario against the sample API and prints merged per-group/per-step
summaries with a PASS/FAIL verdict.

## Phase 2 — DB, API, history, summaries, results page, Classic Excel — IN PROGRESS

## Phase 3 — OpenAPI import, picker, plan editor, auth profiles, environments

## Phase 4 — multiple agents, queue, live metrics, full dashboard, SLO verdicts, auto-abort

## Phase 5 — campaigns/matrix, repeats/variance, baselines, extra Excel sheets

## Phase 6 — MCP, suites, guardrails, audit log, scheduling, CI webhook
