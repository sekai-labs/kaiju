import type { Plan } from "@kaiju/schema";
import { durationToMs, planVuDemand } from "@kaiju/runner";
import { many } from "../../shared/db.js";
import type { RunDistribution } from "../../shared/types.js";
import { getAgentTelemetryBatch, type AgentTelemetry } from "../agents/agent-telemetry.service.js";

const MAX_SHARDS = 16;
const BYTES_PER_VU = 4 * 1024 * 1024;
const RESERVE_RAM_BYTES = 64 * 1024 * 1024;

export interface AgentCapacityCandidate {
  id: string;
  name: string;
  region: string | null;
  status: string;
  maxVus: number;
  capacityMode: "auto" | "manual";
  cpuCores: number | null;
  cpuPercent: number | null;
  memoryTotalBytes: number | null;
  memoryUsedBytes: number | null;
  effectiveMaxVus: number;
}

export interface AgentShardAllocation {
  agentId: string;
  agentName: string;
  region: string | null;
  status: string;
  cpuCores: number | null;
  cpuPercent: number | null;
  memoryTotalBytes: number | null;
  memoryUsedBytes: number | null;
  maxVus: number;
  effectiveMaxVus: number;
  weight: number;
  sharePercent: number;
  shardIndex: number;
  executionSegment: string;
  executionSegmentSequence: string;
  assignedVus: number;
  assignedRps: number | null;
}

export interface ClusterCapacityAnalysis {
  mode: RunDistribution["mode"];
  affordable: boolean;
  adjusted: boolean;
  warning: string | null;
  requested: {
    vus: number;
    rps: number | null;
  };
  recommended: {
    vus: number;
    rps: number | null;
    scaleFactor: number;
  };
  clusterMaxVus: number;
  eligibleAgentCount: number;
  allocations: AgentShardAllocation[];
}

interface SchedulerAgentRow {
  id: string;
  name: string;
  region: string | null;
  status: string;
  max_vus: number;
  capacity_mode: "auto" | "manual";
  labels: Record<string, unknown>;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.floor(a));
  let y = Math.abs(Math.floor(b));
  while (y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x || 1;
}

function ratio(value: number, total: number): string {
  const divisor = gcd(value, total);
  const numerator = value / divisor;
  const denominator = total / divisor;
  return denominator === 1 ? String(numerator) : `${numerator}/${denominator}`;
}

export function buildWeightedSegments(
  weights: number[],
): Array<{ segment: string; sequence: string }> {
  const safeWeights = weights.map((w) => Math.max(1, Math.floor(w)));
  const total = safeWeights.reduce((sum, w) => sum + w, 0);
  if (total <= 0 || safeWeights.length === 0) return [];
  const points = ["0"];
  const ranges: Array<{ start: number; end: number }> = [];
  let acc = 0;
  for (const weight of safeWeights) {
    const start = acc;
    const end = acc + weight;
    acc = end;
    points.push(ratio(end, total));
    ranges.push({ start, end });
  }
  const sequence = points.join(",");
  return ranges.map((range) => ({
    segment: `${ratio(range.start, total)}:${ratio(range.end, total)}`,
    sequence,
  }));
}

export function planRpsDemand(plan: Plan): number | null {
  let totalRps = 0;
  let hasArrivalRate = false;
  for (const group of plan.groups) {
    if (group.executor === "constant-arrival-rate") {
      hasArrivalRate = true;
      const unitSec = Math.max(0.001, durationToMs(group.timeUnit ?? "1s") / 1000);
      totalRps += group.rate / unitSec;
    } else if (group.executor === "ramping-arrival-rate") {
      hasArrivalRate = true;
      const unitSec = Math.max(0.001, durationToMs(group.timeUnit ?? "1s") / 1000);
      const peak = Math.max(
        group.startRate ?? 0,
        ...group.stages.map((stage) => stage.target),
      );
      totalRps += peak / unitSec;
    }
  }
  return hasArrivalRate ? Math.ceil(totalRps) : null;
}

export function scalePlanToCapacity(plan: Plan, scaleFactor: number): Plan {
  if (!Number.isFinite(scaleFactor) || scaleFactor >= 1) return plan;
  const factor = Math.max(0.001, scaleFactor);
  const scalePositiveInt = (value: number): number => Math.max(1, Math.floor(value * factor));
  const scaleNonNegInt = (value: number): number =>
    value <= 0 ? 0 : Math.max(1, Math.floor(value * factor));

  const cloned = structuredClone(plan);
  cloned.groups = cloned.groups.map((group) => {
    if (group.executor === "constant-vus" || group.executor === "per-vu-iterations" || group.executor === "shared-iterations") {
      return { ...group, vus: scalePositiveInt(group.vus) };
    }
    if (group.executor === "ramping-vus") {
      return {
        ...group,
        startVUs: scaleNonNegInt(group.startVUs ?? 0),
        stages: group.stages.map((stage) => ({
          ...stage,
          target: scaleNonNegInt(stage.target),
        })),
      };
    }
    if (group.executor === "constant-arrival-rate") {
      const nextMaxVus = scalePositiveInt(group.maxVUs);
      return {
        ...group,
        rate: scalePositiveInt(group.rate),
        maxVUs: nextMaxVus,
        preAllocatedVUs: Math.min(nextMaxVus, scalePositiveInt(group.preAllocatedVUs)),
      };
    }
    if (group.executor === "ramping-arrival-rate") {
      const nextMaxVus = scalePositiveInt(group.maxVUs);
      return {
        ...group,
        startRate: scaleNonNegInt(group.startRate ?? 0),
        stages: group.stages.map((stage) => ({
          ...stage,
          target: scaleNonNegInt(stage.target),
        })),
        maxVUs: nextMaxVus,
        preAllocatedVUs: Math.min(nextMaxVus, scalePositiveInt(group.preAllocatedVUs)),
      };
    }
    return group;
  });
  return cloned;
}

export function computeEffectiveAgentVus(
  maxVus: number,
  telemetry: AgentTelemetry | null | undefined,
): number {
  const base = Math.max(1, Math.floor(maxVus));
  if (!telemetry) return base;
  let effective = base;
  if (telemetry.cpuPercent !== null && telemetry.cpuPercent > 50) {
    const cpuHeadroom = Math.max(0.2, (100 - telemetry.cpuPercent) / 100);
    effective = Math.min(effective, Math.max(1, Math.floor(base * cpuHeadroom)));
  }
  if (
    telemetry.memoryTotalBytes !== null &&
    telemetry.memoryUsedBytes !== null &&
    telemetry.memoryTotalBytes > RESERVE_RAM_BYTES
  ) {
    const freeBytes = Math.max(
      0,
      telemetry.memoryTotalBytes - telemetry.memoryUsedBytes - RESERVE_RAM_BYTES,
    );
    const ramBound = Math.max(1, Math.floor(freeBytes / BYTES_PER_VU));
    effective = Math.min(effective, ramBound);
  }
  return Math.max(1, effective);
}

export async function analyzeClusterCapacity(input: {
  projectId: string;
  plan: Plan;
  distribution: RunDistribution;
  heartbeatStaleSeconds: number;
}): Promise<ClusterCapacityAnalysis> {
  const { projectId, plan, distribution, heartbeatStaleSeconds } = input;
  const requestedVus = Math.max(1, planVuDemand(plan));
  const requestedRps = planRpsDemand(plan);

  const rows = await many<SchedulerAgentRow>(
    `select a.id, a.name, a.region, a.status, a.max_vus, a.capacity_mode, a.labels
     from agents a
     where a.project_id = $1
       and a.status in ('online', 'busy')
       and a.last_heartbeat_at > now() - ($4 || ' seconds')::interval
       and ($2::uuid[] is null or a.id = any($2::uuid[]))
       and ($3::jsonb = '{}'::jsonb or a.labels @> $3::jsonb)
     order by case when a.status = 'online' then 0 else 1 end, a.max_vus desc, a.name asc`,
    [
      projectId,
      distribution.mode === "agents" && distribution.agentIds?.length
        ? distribution.agentIds
        : null,
      JSON.stringify(distribution.labels ?? {}),
      heartbeatStaleSeconds,
    ],
  );

  const telemetryMap = await getAgentTelemetryBatch(rows.map((row) => row.id));
  const candidates: AgentCapacityCandidate[] = rows
    .map((row) => {
      const telemetry = telemetryMap.get(row.id) ?? null;
      const effectiveMaxVus = computeEffectiveAgentVus(row.max_vus, telemetry);
      return {
        id: row.id,
        name: row.name,
        region: row.region,
        status: row.status,
        maxVus: row.max_vus,
        capacityMode: row.capacity_mode ?? "auto",
        cpuCores: telemetry?.cpuCores ?? null,
        cpuPercent: telemetry?.cpuPercent ?? null,
        memoryTotalBytes: telemetry?.memoryTotalBytes ?? null,
        memoryUsedBytes: telemetry?.memoryUsedBytes ?? null,
        effectiveMaxVus,
      };
    })
    .sort((a, b) => {
      const aOnline = a.status === "online" ? 0 : 1;
      const bOnline = b.status === "online" ? 0 : 1;
      if (aOnline !== bOnline) return aOnline - bOnline;
      if (b.effectiveMaxVus !== a.effectiveMaxVus) return b.effectiveMaxVus - a.effectiveMaxVus;
      return a.name.localeCompare(b.name);
    });

  if (candidates.length === 0) {
    return {
      mode: distribution.mode,
      affordable: false,
      adjusted: false,
      warning:
        distribution.mode === "agents"
          ? "None of the selected agents are currently online with a fresh heartbeat."
          : "No online agents are available to run this plan.",
      requested: { vus: requestedVus, rps: requestedRps },
      recommended: { vus: 0, rps: requestedRps !== null ? 0 : null, scaleFactor: 0 },
      clusterMaxVus: 0,
      eligibleAgentCount: 0,
      allocations: [],
    };
  }

  const maxShards = Math.min(MAX_SHARDS, distribution.shards ?? MAX_SHARDS);
  let selected: AgentCapacityCandidate[] = [];
  if (distribution.mode === "single") {
    selected = [candidates[0]];
  } else if (distribution.mode === "auto") {
    let acc = 0;
    for (const candidate of candidates) {
      if (selected.length >= maxShards) break;
      selected.push(candidate);
      acc += candidate.effectiveMaxVus;
      if (acc >= requestedVus) break;
    }
  } else {
    selected = candidates.slice(0, maxShards);
  }

  const clusterMaxVus = selected.reduce((sum, agent) => sum + agent.effectiveMaxVus, 0);
  const affordable = clusterMaxVus >= requestedVus;
  const scaleFactor = affordable ? 1 : Math.max(0.01, clusterMaxVus / requestedVus);
  const recommendedVus = affordable
    ? requestedVus
    : Math.max(selected.length, Math.min(clusterMaxVus, Math.floor(requestedVus * scaleFactor)));
  const finalVus = Math.min(clusterMaxVus, Math.max(1, recommendedVus));
  const effectiveScale = affordable ? 1 : finalVus / requestedVus;
  const recommendedRps =
    requestedRps !== null
      ? affordable
        ? requestedRps
        : Math.max(1, Math.floor(requestedRps * effectiveScale))
      : null;

  const rawWeights = selected.map((agent) => agent.effectiveMaxVus);
  const weightDivisor = rawWeights.reduce((acc, w) => gcd(acc, w), rawWeights[0] ?? 1);
  const normalizedWeights = rawWeights.map((w) => Math.max(1, Math.floor(w / weightDivisor)));
  const totalWeight = normalizedWeights.reduce((sum, w) => sum + w, 0);
  const segments = buildWeightedSegments(normalizedWeights);

  const allocations: AgentShardAllocation[] = selected.map((agent, index) => {
    const weight = normalizedWeights[index];
    const share = weight / totalWeight;
    return {
      agentId: agent.id,
      agentName: agent.name,
      region: agent.region,
      status: agent.status,
      cpuCores: agent.cpuCores,
      cpuPercent: agent.cpuPercent,
      memoryTotalBytes: agent.memoryTotalBytes,
      memoryUsedBytes: agent.memoryUsedBytes,
      maxVus: agent.maxVus,
      effectiveMaxVus: agent.effectiveMaxVus,
      weight,
      sharePercent: Math.round(share * 1000) / 10,
      shardIndex: index,
      executionSegment: segments[index]?.segment ?? "0:1",
      executionSegmentSequence: segments[index]?.sequence ?? "0,1",
      assignedVus: Math.max(1, Math.round(finalVus * share)),
      assignedRps:
        recommendedRps !== null ? Math.max(1, Math.round(recommendedRps * share)) : null,
    };
  });

  const warning = affordable
    ? null
    : `${
        distribution.mode === "agents" ? "Selected agents" : "Available agents"
      } can sustain ${clusterMaxVus} VUs across ${selected.length} agent(s), but the plan requests ${requestedVus} VUs${
        requestedRps !== null ? ` (~${requestedRps} RPS)` : ""
      }. Scaling to ${finalVus} VUs${
        recommendedRps !== null ? ` (~${recommendedRps} RPS)` : ""
      } is recommended.`;

  return {
    mode: distribution.mode,
    affordable,
    adjusted: !affordable,
    warning,
    requested: { vus: requestedVus, rps: requestedRps },
    recommended: {
      vus: finalVus,
      rps: recommendedRps,
      scaleFactor: Math.round(effectiveScale * 10000) / 10000,
    },
    clusterMaxVus,
    eligibleAgentCount: candidates.length,
    allocations,
  };
}
