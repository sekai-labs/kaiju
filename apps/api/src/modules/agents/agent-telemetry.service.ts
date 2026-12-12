import { Redis } from "ioredis";
import { config } from "../../shared/config.js";

export interface AgentTelemetry {
  cpuCores: number | null;
  cpuPercent: number | null;
  memoryTotalBytes: number | null;
  memoryUsedBytes: number | null;
  netRxBytes: number | null;
  netTxBytes: number | null;
  maxVus: number | null;
  capacityMode: "auto" | "manual" | null;
  updatedAt: string;
}

const TELEMETRY_KEY_PREFIX = "kaiju:agent:telemetry:";
const TELEMETRY_TTL_SECONDS = 90;
const MEMORY_MAX_ENTRIES = 10_000;

interface MemoryEntry {
  telemetry: AgentTelemetry;
  expiresAt: number;
}

const memoryTelemetry = new Map<string, MemoryEntry>();
let redisClient: Redis | null = null;
let redisClientUrl: string | null = null;

function getRedisClient(url: string): Redis {
  if (redisClient && redisClientUrl === url) return redisClient;
  if (redisClient) {
    redisClient.disconnect();
  }
  redisClientUrl = url;
  redisClient = new Redis(url, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: false,
  });
  redisClient.on("error", () => {});
  return redisClient;
}

function pruneMemory(): void {
  const now = Date.now();
  for (const [key, entry] of memoryTelemetry) {
    if (entry.expiresAt <= now) memoryTelemetry.delete(key);
  }
  while (memoryTelemetry.size > MEMORY_MAX_ENTRIES) {
    const oldest = memoryTelemetry.keys().next().value;
    if (!oldest) break;
    memoryTelemetry.delete(oldest);
  }
}

export async function setAgentTelemetry(agentId: string, telemetry: AgentTelemetry): Promise<void> {
  const now = Date.now();
  if (memoryTelemetry.size >= MEMORY_MAX_ENTRIES) pruneMemory();
  memoryTelemetry.set(agentId, {
    telemetry,
    expiresAt: now + TELEMETRY_TTL_SECONDS * 1000,
  });

  if (!config.redisUrl) return;
  try {
    const client = getRedisClient(config.redisUrl);
    await client.set(
      `${TELEMETRY_KEY_PREFIX}${agentId}`,
      JSON.stringify(telemetry),
      "EX",
      TELEMETRY_TTL_SECONDS,
    );
  } catch (err) {
    console.error("[agent-telemetry] redis set error, falling back to memory", err);
  }
}

export async function getAgentTelemetryBatch(
  agentIds: string[],
): Promise<Map<string, AgentTelemetry>> {
  const result = new Map<string, AgentTelemetry>();
  if (agentIds.length === 0) return result;

  if (config.redisUrl) {
    try {
      const client = getRedisClient(config.redisUrl);
      const keys = agentIds.map((id) => `${TELEMETRY_KEY_PREFIX}${id}`);
      const values = await client.mget(keys);
      for (let i = 0; i < agentIds.length; i += 1) {
        const raw = values[i];
        if (!raw) continue;
        try {
          result.set(agentIds[i], JSON.parse(raw) as AgentTelemetry);
        } catch {
          // Ignore malformed entry.
        }
      }
      return result;
    } catch (err) {
      console.error("[agent-telemetry] redis mget error, falling back to memory", err);
    }
  }

  const now = Date.now();
  for (const id of agentIds) {
    const entry = memoryTelemetry.get(id);
    if (!entry) continue;
    if (entry.expiresAt <= now) {
      memoryTelemetry.delete(id);
      continue;
    }
    result.set(id, entry.telemetry);
  }
  return result;
}

export async function clearAgentTelemetry(agentId: string): Promise<void> {
  memoryTelemetry.delete(agentId);
  if (!config.redisUrl) return;
  try {
    const client = getRedisClient(config.redisUrl);
    await client.del(`${TELEMETRY_KEY_PREFIX}${agentId}`);
  } catch {
    // Ignore cleanup errors.
  }
}

export async function closeAgentTelemetryRedis(): Promise<void> {
  if (!redisClient) return;
  const client = redisClient;
  redisClient = null;
  redisClientUrl = null;
  await client.quit().catch(() => client.disconnect());
}

export function resetMemoryAgentTelemetryForTests(): void {
  memoryTelemetry.clear();
}
