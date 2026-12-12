#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  AUTH_PROFILE_JSON_SCHEMA,
  CAMPAIGN_JSON_SCHEMA,
  ENVIRONMENT_JSON_SCHEMA,
  PLAN_JSON_SCHEMA,
  SUITE_JSON_SCHEMA,
  formatIssues,
  validateAuthProfile,
  validatePlan,
  type AuthProfileConfig,
  type Plan,
} from "@kaiju/schema";
import { runK6, buildOptions, applyOverrides, type RunSummary, type WindowBatch } from "@kaiju/runner";
import { commandAgent } from "../modules/agent/agent.js";

type FlagValue = string | boolean | string[];

interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Map<string, FlagValue>;
}

interface LocalEnvironment {
  baseUrl?: string;
  variables: Record<string, string>;
  secrets: Record<string, string>;
  auth: AuthProfileConfig | null;
  datasets: Array<{ name: string; path: string }>;
}

const BOOLEAN_FLAGS = new Set(["no-warmup", "dry-run", "verbose", "help", "version", "once", "json"]);

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, FlagValue>();
  const setFlag = (name: string, value: string | boolean): void => {
    const previous = flags.get(name);
    if (previous === undefined) flags.set(name, value);
    else if (Array.isArray(previous)) previous.push(String(value));
    else flags.set(name, [String(previous), String(value)]);
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const withoutPrefix = arg.slice(2);
    const equals = withoutPrefix.indexOf("=");
    if (equals !== -1) {
      setFlag(withoutPrefix.slice(0, equals), withoutPrefix.slice(equals + 1));
      continue;
    }
    const next = argv[index + 1];
    if (!BOOLEAN_FLAGS.has(withoutPrefix) && next !== undefined && !next.startsWith("--")) {
      setFlag(withoutPrefix, next);
      index += 1;
    } else {
      setFlag(withoutPrefix, true);
    }
  }
  return { command: positional.shift() ?? "help", positional, flags };
}

function flagString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[value.length - 1];
  return undefined;
}

function flagList(args: ParsedArgs, name: string): string[] {
  const value = args.flags.get(name);
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [String(value)];
}

function flagBool(args: ParsedArgs, name: string): boolean {
  const value = args.flags.get(name);
  return value === true || value === "true";
}

async function loadEnvironment(path: string | undefined): Promise<LocalEnvironment> {
  const base: LocalEnvironment = { variables: {}, secrets: {}, auth: null, datasets: [] };
  if (!path) return base;
  const absolute = resolve(path);
  const parsed: unknown = JSON.parse(await readFile(absolute, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Environment file ${absolute} must contain a JSON object`);
  }
  const raw = parsed as Record<string, unknown>;
  const directory = dirname(absolute);
  const environment: LocalEnvironment = {
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : undefined,
    variables: (raw.variables as Record<string, string>) ?? {},
    secrets: (raw.secrets as Record<string, string>) ?? {},
    auth: null,
    datasets: [],
  };
  if (raw.auth) {
    const validated = validateAuthProfile(raw.auth);
    if (!validated.ok) {
      throw new Error(`Invalid auth profile in ${path}:\n${formatIssues(validated.issues)}`);
    }
    environment.auth = validated.value;
  }
  const datasets = (raw.datasets as Array<{ name: string; path?: string; filename?: string }> | undefined) ?? [];
  for (const dataset of datasets) {
    if (!dataset.path) continue;
    environment.datasets.push({ name: dataset.name, path: resolve(directory, dataset.path) });
  }
  return environment;
}

function pad(value: string, width: number, align: "left" | "right" = "left"): string {
  return align === "left" ? value.padEnd(width) : value.padStart(width);
}

function formatDuration(seconds: number): string {
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m ${(seconds % 60).toFixed(1)}s`;
  return `${seconds.toFixed(1)}s`;
}

function formatLatency(value: number | null, clipped: boolean): string {
  if (value === null) return "-";
  if (clipped) return `>=${Math.round(value)}ms`;
  return `${Math.round(value)}ms`;
}

function formatSummary(summary: RunSummary, warmupRequests: number, exitCode: number): string {
  const lines: string[] = [];
  const overall = summary.overall;
  lines.push("");
  lines.push(`plan: ${summary.planName}    duration: ${formatDuration(summary.durationSeconds)}    k6 exit: ${exitCode}`);
  if (warmupRequests > 0) lines.push(`warm-up: ${warmupRequests} requests (excluded from all summaries)`);
  lines.push(
    `requests: ${overall.requests}  (${overall.rps.toFixed(1)} req/s)   errors: ${overall.failures} (${(overall.errorRate * 100).toFixed(2)}%)   timeouts: ${overall.timeouts}   dropped: ${overall.dropped}`,
  );
  lines.push(
    `latency: p50 ${formatLatency(overall.p50, overall.clipped)}   p90 ${formatLatency(overall.p90, overall.clipped)}   p95 ${formatLatency(overall.p95, overall.clipped)}   p99 ${formatLatency(overall.p99, overall.clipped)}   (merged histogram)`,
  );
  lines.push(
    `timing: blocked ${overall.timing.blocked.toFixed(1)}ms  connect ${overall.timing.connecting.toFixed(1)}ms  tls ${overall.timing.tls.toFixed(1)}ms  send ${overall.timing.sending.toFixed(1)}ms  wait ${overall.timing.waiting.toFixed(1)}ms  recv ${overall.timing.receiving.toFixed(1)}ms`,
  );
  if (summary.generatorLimited) {
    lines.push(`generator-limited: yes (${summary.generatorEvidence.join(" ")})`);
  }

  const header = [
    pad("GROUP / STEP", 42),
    pad("REQ", 8, "right"),
    pad("ERR%", 8, "right"),
    pad("RPS", 9, "right"),
    pad("P50", 8, "right"),
    pad("P95", 9, "right"),
    pad("P99", 9, "right"),
  ].join("");
  lines.push("");
  lines.push(header);
  lines.push("-".repeat(header.length));
  const groups = Object.entries(summary.groups).sort((a, b) => b[1].requests - a[1].requests);
  for (const [groupId, group] of groups) {
    lines.push(
      [
        pad(`[group] ${groupId}`, 42),
        pad(String(group.requests), 8, "right"),
        pad(`${(group.errorRate * 100).toFixed(2)}%`, 8, "right"),
        pad(group.rps.toFixed(1), 9, "right"),
        pad(formatLatency(group.p50, group.clipped), 8, "right"),
        pad(formatLatency(group.p95, group.clipped), 9, "right"),
        pad(formatLatency(group.p99, group.clipped), 9, "right"),
      ].join(""),
    );
  }
  const steps = Object.entries(summary.steps).sort((a, b) => b[1].requests - a[1].requests);
  for (const [stepId, step] of steps) {
    lines.push(
      [
        pad(`  ${stepId}`, 42),
        pad(String(step.requests), 8, "right"),
        pad(`${(step.errorRate * 100).toFixed(2)}%`, 8, "right"),
        pad(step.rps.toFixed(1), 9, "right"),
        pad(formatLatency(step.p50, step.clipped), 8, "right"),
        pad(formatLatency(step.p95, step.clipped), 9, "right"),
        pad(formatLatency(step.p99, step.clipped), 9, "right"),
      ].join(""),
    );
  }

  lines.push("");
  lines.push(`verdict: ${summary.verdict.status.toUpperCase()}`);
  for (const reason of summary.verdict.reasons) lines.push(`  - ${reason}`);
  for (const slo of summary.verdict.slos) {
    lines.push(
      `  ${slo.passed ? "PASS" : "FAIL"} ${slo.id} (${slo.scope}) ${slo.metric} ${slo.op} ${slo.target}${slo.note ? ` — ${slo.note}` : ""}`,
    );
  }
  return lines.join("\n");
}

function usage(): string {
  return `kaiju — release the kaiju on your API

Usage:
  kaiju run <plan.json> [options]      Run a plan with the local k6 agent
  kaiju validate <plan.json>           Validate a plan against the JSON Schema
  kaiju schema [plan|environment|auth|suite|campaign]
  kaiju agent start --server <url> --token <token> [options]

Run options:
  --env <env.json>        Environment file (baseUrl, variables, secrets, auth, datasets)
  --target <url>          Override base URL
  --vus <n>               Override VU target for matrix groups
  --rps <n>               Override RPS target for arrival-rate groups
  --group <id>            Limit overrides to one group
  --timeout <duration>    Override run timeout (e.g. 90s)
  --no-warmup             Disable warm-up
  --dataset name=path     Attach a CSV dataset (repeatable)
  --k6 <path>             k6 binary (default: k6 on PATH)
  --json                  Print the merged summary as JSON
  --dry-run               Print compiled k6 options and exit
  --verbose               Stream k6 logs and 5s window updates

Agent options:
  --server <url>          kaiju API base URL
  --token <token>         agent token (agent_...) or an API/JWT token for self-registration
  --name <name>           agent name (defaults to hostname)
  --region <region>       region label
  --labels k=v,k2=v2      extra labels
  --max-vus <n>           maximum VUs this agent accepts
  --k6 <path>             k6 binary
  --once                  claim and run one job, then exit
`;
}

async function commandRun(args: ParsedArgs): Promise<number> {
  const planPath = args.positional[0];
  if (!planPath) {
    console.error("Missing plan path.\n");
    console.error(usage());
    return 2;
  }
  const raw = JSON.parse(await readFile(planPath, "utf8"));
  const validated = validatePlan(raw);
  if (!validated.ok) {
    console.error("Invalid plan:");
    console.error(formatIssues(validated.issues));
    return 1;
  }
  let plan: Plan = validated.value;

  const environment = await loadEnvironment(flagString(args, "env"));
  const target = flagString(args, "target");
  if (target) environment.baseUrl = target;
  if (flagBool(args, "no-warmup")) plan = { ...plan, warmup: "0s" };
  const timeout = flagString(args, "timeout");
  if (timeout) plan = { ...plan, timeout };
  const vus = flagString(args, "vus");
  const rps = flagString(args, "rps");
  if (vus !== undefined && (!Number.isFinite(Number(vus)) || Number(vus) <= 0)) {
    throw new Error(`--vus must be a positive number, got "${vus}"`);
  }
  if (rps !== undefined && (!Number.isFinite(Number(rps)) || Number(rps) <= 0)) {
    throw new Error(`--rps must be a positive number, got "${rps}"`);
  }
  if (vus || rps) {
    plan = applyOverrides(plan, {
      vus: vus ? Number(vus) : undefined,
      rps: rps ? Number(rps) : undefined,
      groupId: flagString(args, "group"),
    });
  }

  const datasetFlags = flagList(args, "dataset");
  for (const entry of datasetFlags) {
    const separator = entry.indexOf("=");
    if (separator === -1) throw new Error(`--dataset expects name=path, got "${entry}"`);
    environment.datasets.push({
      name: entry.slice(0, separator),
      path: resolve(entry.slice(separator + 1)),
    });
  }

  if (flagBool(args, "dry-run")) {
    const built = buildOptions(plan);
    console.log(JSON.stringify(built.options, null, 2));
    return 0;
  }

  const verbose = flagBool(args, "verbose");
  const started = Date.now();
  let requestCount = 0;
  const runId = `local-${started.toString(36)}`;
  const result = await runK6({
    plan,
    baseUrl: environment.baseUrl,
    variables: environment.variables,
    secrets: environment.secrets,
    auth: environment.auth,
    datasets: environment.datasets,
    runId,
    k6Path: flagString(args, "k6"),
    onLog: (line) => {
      if (verbose) console.error(`k6 | ${line}`);
    },
    onBatch: (batch: WindowBatch) => {
      requestCount += batch.overall.requests;
      if (verbose && batch.phase === "test") {
        console.error(
          `[${batch.windowStart}] +${batch.overall.requests} req (total ${requestCount})  err ${(batch.overall.failures / Math.max(1, batch.overall.requests) * 100).toFixed(1)}%  p95 ${batch.overall.p95?.toFixed(0) ?? "-"}ms`,
        );
      }
    },
  });

  const warmupRequests = result.windows
    .filter((batch) => batch.phase === "warmup")
    .reduce((sum, batch) => sum + batch.overall.requests, 0);
  if (flagBool(args, "json")) {
    console.log(JSON.stringify(result.summary, null, 2));
  } else {
    console.log(formatSummary(result.summary, warmupRequests, result.exitCode));
    if (result.timedOut) console.error("Run was killed at the configured timeout.");
    if (result.exitCode === 127) {
      console.error("k6 could not be started. Install k6 or pass --k6 <path>.");
    } else if (result.exitCode !== 0 && result.exitCode !== 99) {
      console.error(`k6 exited with code ${result.exitCode}.`);
      if (result.stderr.trim()) console.error(result.stderr.trim().split("\n").slice(-20).join("\n"));
    }
  }
  if (result.summary.verdict.status === "fail") return 1;
  if (result.exitCode === 127) return 2;
  return 0;
}

async function commandValidate(args: ParsedArgs): Promise<number> {
  const planPath = args.positional[0];
  if (!planPath) {
    console.error("Missing plan path.");
    return 2;
  }
  const raw = JSON.parse(await readFile(planPath, "utf8"));
  const validated = validatePlan(raw);
  if (!validated.ok) {
    console.error("Invalid plan:");
    console.error(formatIssues(validated.issues));
    return 1;
  }
  console.log(`Plan "${validated.value.name}" is valid: ${validated.value.groups.length} group(s), ${validated.value.slos.length} SLO(s).`);
  return 0;
}

function commandSchema(args: ParsedArgs): number {
  const name = args.positional[0] ?? "plan";
  const map: Record<string, unknown> = {
    plan: PLAN_JSON_SCHEMA,
    environment: ENVIRONMENT_JSON_SCHEMA,
    auth: AUTH_PROFILE_JSON_SCHEMA,
    suite: SUITE_JSON_SCHEMA,
    campaign: CAMPAIGN_JSON_SCHEMA,
  };
  const schema = map[name];
  if (!schema) {
    console.error(`Unknown schema "${name}". Available: ${Object.keys(map).join(", ")}`);
    return 2;
  }
  console.log(JSON.stringify(schema, null, 2));
  return 0;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let code: number;
  try {
    switch (args.command) {
      case "run":
        code = await commandRun(args);
        break;
      case "validate":
        code = await commandValidate(args);
        break;
      case "schema":
        code = commandSchema(args);
        break;
      case "agent":
        code = await commandAgent(args.positional, args.flags);
        break;
      case "help":
      default:
        console.log(usage());
        code = args.command === "help" ? 0 : 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    code = 2;
  }
  process.exitCode = code;
}

void main();
