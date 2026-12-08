import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import type { AgentSample } from "./types.js";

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

/**
 * CPU quota of the current cgroup, in cores. Returns null when the cgroup is
 * unconstrained (`cpu.max` is `max`) or cgroup v2 is unavailable. Works for
 * containers and for agents started as a plain process under systemd, where
 * the unit's `CPUQuota=` is the meaningful ceiling.
 */
function cgroupCpuLimitCores(): number | null {
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8")
      .split("\n")
      .find((entry) => entry.startsWith("0::"));
    const relative = line ? line.slice(3).trim() || "/" : "/";
    const dir = relative === "/" ? "/sys/fs/cgroup" : `/sys/fs/cgroup${relative}`;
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
export class SystemSampler {
  private lastCpu = process.cpuUsage();
  private lastAt = process.hrtime.bigint();
  private lastNet = readNetworkTotals();
  private readonly limitCores = cpuLimitCores();
  private k6Pid: number | null = null;
  private lastK6Ticks: number | null = null;

  /** Include the k6 child process in CPU and RSS samples. */
  setK6Pid(pid: number | undefined): void {
    this.k6Pid = pid ?? null;
    this.lastK6Ticks = pid === undefined ? null : readProcessTicks(pid);
  }

  sample(): AgentSample {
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
      cpuPercent = cpuPercentFromUsage(usedUs, elapsedUs, this.limitCores);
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
      cpuPercent,
      memoryBytes: process.memoryUsage().rss + (k6Rss ?? 0),
      netRxBytes,
      netTxBytes,
    };
  }
}
