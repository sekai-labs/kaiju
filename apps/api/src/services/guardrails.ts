import type { Plan } from "@kaiju/schema";
import { durationToMs } from "@kaiju/runner";
import { one } from "../db.js";
import { badRequest, forbidden } from "../errors.js";
import type { EnvSnapshot } from "./environments.js";

const METADATA_HOSTS = ["169.254.169.254", "metadata.google.internal", "metadata"];

export interface GuardrailSettings {
  killSwitch: boolean;
  approvalVuThreshold: number;
  allowlistEnforced: boolean;
}

export interface ProjectGuardrails {
  targetAllowlist: string[];
  maxVus: number;
  maxDurationSeconds: number;
  maxRatePerSecond: number;
}

export interface GuardrailContext {
  projectId: string;
  plan: Plan;
  env: EnvSnapshot;
  settings: GuardrailSettings;
  project: ProjectGuardrails;
}

export async function loadGuardrails(projectId: string): Promise<{ settings: GuardrailSettings; project: ProjectGuardrails }> {
  const project = await one<{
    target_allowlist: string[];
    max_vus: number;
    max_duration_seconds: number;
    max_rate_per_second: number;
  }>("select target_allowlist, max_vus, max_duration_seconds, max_rate_per_second from projects where id = $1", [projectId]);
  if (!project) throw forbidden("Project not found");
  let settings = await one<{ kill_switch: boolean; approval_vu_threshold: number; allowlist_enforced: boolean }>(
    "select kill_switch, approval_vu_threshold, allowlist_enforced from settings where project_id = $1",
    [projectId],
  );
  if (!settings) {
    settings = await one<{ kill_switch: boolean; approval_vu_threshold: number; allowlist_enforced: boolean }>(
      `insert into settings (project_id) values ($1)
       on conflict (project_id) do update set project_id = excluded.project_id
       returning kill_switch, approval_vu_threshold, allowlist_enforced`,
      [projectId],
    );
  }
  return {
    settings: {
      killSwitch: settings?.kill_switch ?? false,
      approvalVuThreshold: settings?.approval_vu_threshold ?? 100,
      allowlistEnforced: settings?.allowlist_enforced ?? true,
    },
    project: {
      targetAllowlist: project.target_allowlist ?? [],
      maxVus: project.max_vus,
      maxDurationSeconds: project.max_duration_seconds,
      maxRatePerSecond: project.max_rate_per_second,
    },
  };
}

/** Max concurrent VUs the plan can demand after overrides. */
export function planVuDemand(plan: Plan): number {
  let total = 0;
  for (const group of plan.groups) {
    if (group.executor === "constant-vus" || group.executor === "per-vu-iterations" || group.executor === "shared-iterations") {
      total += group.vus;
    } else if (group.executor === "ramping-vus") {
      const maxTarget = Math.max(group.startVUs ?? 0, ...group.stages.map((stage) => stage.target));
      total += maxTarget;
    } else {
      total += group.maxVUs;
    }
  }
  return total;
}

export function planRatePerSecond(plan: Plan): number {
  let total = 0;
  for (const group of plan.groups) {
    if (group.executor === "constant-arrival-rate") {
      total += group.rate / (durationToMs(group.timeUnit) / 1000);
    } else if (group.executor === "ramping-arrival-rate") {
      const maxTarget = Math.max(group.startRate ?? 0, ...group.stages.map((stage) => stage.target));
      total += maxTarget / (durationToMs(group.timeUnit) / 1000);
    }
  }
  return total;
}

export function matchHost(hostname: string, patterns: string[]): boolean {
  const host = hostname.toLowerCase();
  for (const raw of patterns) {
    const pattern = raw.toLowerCase().trim();
    if (!pattern) continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1);
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (pattern.startsWith(".")) {
      if (host === pattern.slice(1) || host.endsWith(pattern)) return true;
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

export function assertTargetAllowed(env: EnvSnapshot, allowlist: string[], enforced: boolean): void {
  if (!env.baseUrl) throw badRequest("No base URL configured for this environment or plan");
  let url: URL;
  try {
    url = new URL(env.baseUrl);
  } catch {
    throw badRequest("Base URL is not a valid URL");
  }
  if (METADATA_HOSTS.includes(url.hostname.toLowerCase())) {
    throw forbidden("Target host is a cloud metadata endpoint");
  }
  if (!enforced) return;
  const patterns = allowlist.length > 0 ? allowlist : [];
  if (patterns.length === 0) return;
  if (!matchHost(url.hostname, patterns)) {
    throw forbidden(
      `Target host "${url.hostname}" is not in the allowlist. Allowed: ${patterns.join(", ")}`,
    );
  }
}

/** Evaluate all guardrails for a prospective run. Throws HttpError on violation. */
export function enforceGuardrails(context: GuardrailContext): void {
  if (context.settings.killSwitch) {
    throw forbidden("Global kill switch is enabled; runs are disabled.");
  }
  const timeoutMs = durationToMs(context.plan.timeout);
  if (timeoutMs > context.project.maxDurationSeconds * 1000) {
    throw badRequest(
      `Plan timeout ${context.plan.timeout} exceeds the project limit of ${context.project.maxDurationSeconds}s`,
    );
  }
  const vus = planVuDemand(context.plan);
  if (vus > context.project.maxVus) {
    throw badRequest(`Plan demands ${vus} VUs; project limit is ${context.project.maxVus}`);
  }
  const rate = planRatePerSecond(context.plan);
  if (rate > context.project.maxRatePerSecond) {
    throw badRequest(`Plan targets ${rate.toFixed(0)} req/s; project limit is ${context.project.maxRatePerSecond}`);
  }
  assertTargetAllowed(context.env, context.project.targetAllowlist, context.settings.allowlistEnforced);
}
