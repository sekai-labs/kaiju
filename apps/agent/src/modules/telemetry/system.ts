import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism, freemem, totalmem } from "node:os";
import type { AgentSample } from "../../shared/types.js";

interface NetTotals {
  rx: number;
  tx: number;
}

/** Linux clock ticks per second, used to convert /proc CPU times to µs. */
const CLK_TCK = readClockTicks();

function readClockTicks(): number {
  try {
    const value = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
    return Number.isFinite(value) && value > 0 ? value : 100;
  } catch {
    return 100;
  }
}

function currentCgroupDir(): string | null {
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8")
      .split("\n")
      .find((entry) => entry.startsWith("0::"));
    const relative = line ? line.slice(3).trim() || "/" : "/";
    return relative === "/" ? "/sys/fs/cgroup" : `/sys/fs/cgroup${relative}`;
  } catch {
    return null;
  }
}

/**
 * CPU quota of the current cgroup, in cores. Returns null when the cgroup is
 * unconstrained (`cpu.max` is `max`) or cgroup v2 is unavailable. Works for
 * containers and for agents started as a plain process under systemd, where
 * the unit's `CPUQuota=` is the meaningful ceiling.
 */
function cgroupCpuLimitCores(): number | null {
  try {
    const dir = currentCgroupDir();
    if (!dir) return null;
    const [quota, period] = readFileSync(`${dir}/cpu.max`, "utf8").trim().split(/\s+/);
    if (!quota || quota === "max") return null;
    const quotaValue = Number(quota);
    const periodValue = Number(period);
    if (!Number.isFinite(quotaValue) || !Number.isFinite(periodValue) || periodValue <= 0) {
      return null;
    }
    return quotaValue / periodValue;
  } catch {
    return null;
  }
}

/** Effective CPU ceiling: cgroup quota when set, otherwise available cores. */
export function cpuLimitCores(): number {
  const quota = cgroupCpuLimitCores();
  if (quota !== null && quota > 0) return quota;
  return Math.max(1, availableParallelism());
}

/** Memory limit of the current cgroup v2 (`memory.max`), or null if unconstrained. */
function cgroupMemoryLimitBytes(): number | null {
  try {
    const dir = currentCgroupDir();
    if (!dir) return null;
    const raw = readFileSync(`${dir}/memory.max`, "utf8").trim();
    if (!raw || raw === "max") return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/** Current memory usage of the cgroup v2 (`memory.current`), or null if unavailable. */
function cgroupMemoryCurrentBytes(): number | null {
  try {
    const dir = currentCgroupDir();
    if (!dir) return null;
    const value = Number(readFileSync(`${dir}/memory.current`, "utf8").trim());
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/** Effective memory ceiling: cgroup v2 `memory.max` when set, otherwise host total RAM. */
export function memoryLimitBytes(): number {
  const limit = cgroupMemoryLimitBytes();
  const hostTotal = Math.max(1, totalmem());
  if (limit !== null && limit > 0) return Math.min(limit, hostTotal);
  return hostTotal;
}

/** Current memory used in bytes (cgroup `memory.current`, or host used via `/proc/meminfo`). */
export function memoryUsedBytes(limitBytes = memoryLimitBytes()): number {
  const cgroupUsed = cgroupMemoryCurrentBytes();
  if (cgroupUsed !== null) return Math.min(limitBytes, Math.max(0, cgroupUsed));
  try {
    const meminfo = readFileSync("/proc/meminfo", "utf8");
    const totalMatch = /^MemTotal:\s+(\d+)\s+kB$/m.exec(meminfo);
    const availMatch = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
    if (totalMatch && availMatch) {
      const hostTotal = Number(totalMatch[1]) * 1024;
      const hostAvail = Number(availMatch[1]) * 1024;
      const used = Math.max(0, hostTotal - hostAvail);
      return Math.min(limitBytes, used);
    }
  } catch {
    // Fall back to os.totalmem() - os.freemem() below.
  }
  const fallbackUsed = Math.max(0, totalmem() - freemem());
  return Math.min(limitBytes, fallbackUsed);
}

const BYTES_PER_VU = 4 * 1024 * 1024; // ~4 MiB per k6 VU
const VUS_PER_CORE = 250; // ~250 HTTP VUs per CPU core
const MIN_RESERVE_BYTES = 128 * 1024 * 1024; // 128 MiB OS/agent headroom

/**
 * Automatically diagnose sustainable `maxVus` from effective CPU cores and memory limit.
 * Reserves OS/agent headroom and takes the tighter of CPU-bound and RAM-bound capacity.
 */
export function computeAutoMaxVus(cpuCores: number, totalMemoryBytes: number): number {
  const safeCores = Number.isFinite(cpuCores) && cpuCores > 0 ? cpuCores : 1;
  const safeMem = Number.isFinite(totalMemoryBytes) && totalMemoryBytes > 0 ? totalMemoryBytes : MIN_RESERVE_BYTES;
  const reserve = Math.max(MIN_RESERVE_BYTES, Math.floor(safeMem * 0.15));
  const usableMemory = Math.max(0, safeMem - reserve);
  const ramBound = Math.floor(usableMemory / BYTES_PER_VU);
  const cpuBound = Math.floor(safeCores * VUS_PER_CORE);
  const computed = Math.min(ramBound, cpuBound);
  return Math.max(1, Math.min(100_000, computed));
}

/** Parse utime+stime (clock ticks) from /proc/<pid>/stat. */
export function parseProcStatTicks(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close === -1) return null;
  // Fields after "pid (comm) " start at state (field 3); utime/stime are 14/15.
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return utime + stime;
}

/** Convert CPU microseconds over an interval to percent of the core limit. */
export function cpuPercentFromUsage(
  usedUs: number,
  elapsedUs: number,
  limitCores: number,
): number | null {
  if (elapsedUs <= 0 || limitCores <= 0) return null;
  const percent = (usedUs / elapsedUs / limitCores) * 100;
  return Math.max(0, Math.min(100, percent));
}

function readProcessTicks(pid: number): number | null {
  try {
    return parseProcStatTicks(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}

function readProcessRssBytes(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
}

/** Sum rx/tx byte counters from /proc/net/dev, excluding loopback. */
export function readNetworkTotals(): NetTotals | null {
  let content: string;
  try {
    content = readFileSync("/proc/net/dev", "utf8");
  } catch {
    return null;
  }
  let rx = 0;
  let tx = 0;
  let found = false;
  for (const line of content.split("\n").slice(2)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const iface = line.slice(0, colon).trim();
    if (!iface || iface === "lo") continue;
    const fields = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/);
    const rxBytes = Number(fields[0]);
    const txBytes = Number(fields[8]);
    if (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes)) continue;
    rx += rxBytes;
    tx += txBytes;
    found = true;
  }
  return found ? { rx, tx } : null;
}

/**
 * Samples the CPU and RSS of the agent plus its k6 child between calls, and
 * host network counters. CPU is normalized to the effective core limit
 * (cgroup quota or available cores), so 100% means every usable core was
 * busy. Reading the k6 PID directly works both in containers and for agents
 * started as plain processes, where cgroup usage would include unrelated
 * processes.
 */
export interface SystemResourceSnapshot {
  ts: string;
  cpuCores: number;
  cpuPercent: number | null;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  processMemoryBytes: number;
  netRxBytes: number | null;
  netTxBytes: number | null;
}

export class SystemSampler {
  private lastCpu = process.cpuUsage();
  private lastAt = process.hrtime.bigint();
  private lastNet = readNetworkTotals();
  private k6Pid: number | null = null;
  private lastK6Ticks: number | null = null;

  /** Include the k6 child process in CPU and RSS samples. */
  setK6Pid(pid: number | undefined): void {
    this.k6Pid = pid ?? null;
    this.lastK6Ticks = pid === undefined ? null : readProcessTicks(pid);
  }

  /** Sample live CPU, memory limits/usage, process RSS, and network counters. */
  sampleResources(): SystemResourceSnapshot {
    const limitCores = cpuLimitCores();
    const memoryTotalBytes = memoryLimitBytes();
    const usedBytes = memoryUsedBytes(memoryTotalBytes);
    const now = process.hrtime.bigint();
    const usage = process.cpuUsage(this.lastCpu);
    const elapsedUs = Number(now - this.lastAt) / 1_000;
    this.lastCpu = process.cpuUsage();
    this.lastAt = now;

    let cpuPercent: number | null = null;
    if (elapsedUs > 0) {
      let usedUs = usage.user + usage.system;
      if (this.k6Pid !== null) {
        const ticks = readProcessTicks(this.k6Pid);
        if (ticks !== null) {
          if (this.lastK6Ticks !== null) {
            usedUs += (Math.max(0, ticks - this.lastK6Ticks) * 1_000_000) / CLK_TCK;
          }
          this.lastK6Ticks = ticks;
        }
      }
      cpuPercent = cpuPercentFromUsage(usedUs, elapsedUs, limitCores);
    }

    const net = readNetworkTotals();
    let netRxBytes: number | null = null;
    let netTxBytes: number | null = null;
    if (net) {
      if (this.lastNet) {
        netRxBytes = Math.max(0, net.rx - this.lastNet.rx);
        netTxBytes = Math.max(0, net.tx - this.lastNet.tx);
      } else {
        netRxBytes = 0;
        netTxBytes = 0;
      }
      this.lastNet = net;
    } else {
      this.lastNet = null;
    }

    const k6Rss = this.k6Pid === null ? null : readProcessRssBytes(this.k6Pid);
    return {
      ts: new Date().toISOString(),
      cpuCores: limitCores,
      cpuPercent,
      memoryTotalBytes,
      memoryUsedBytes: usedBytes,
      processMemoryBytes: process.memoryUsage().rss + (k6Rss ?? 0),
      netRxBytes,
      netTxBytes,
    };
  }

  sample(): AgentSample {
    const snapshot = this.sampleResources();
    return {
      ts: snapshot.ts,
      cpuPercent: snapshot.cpuPercent,
      memoryBytes: snapshot.processMemoryBytes,
      netRxBytes: snapshot.netRxBytes,
      netTxBytes: snapshot.netTxBytes,
    };
  }
}
