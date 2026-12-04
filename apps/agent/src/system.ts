import { readFileSync } from "node:fs";
import type { AgentSample } from "./types.js";

interface NetTotals {
  rx: number;
  tx: number;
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
 * Samples process CPU%, RSS and host network counters between calls. Network
 * values are deltas since the previous sample; CPU is normalized over the same
 * interval and clamped to 100%.
 */
export class SystemSampler {
  private lastCpu = process.cpuUsage();
  private lastAt = process.hrtime.bigint();
  private lastNet = readNetworkTotals();

  sample(): AgentSample {
    const now = process.hrtime.bigint();
    const usage = process.cpuUsage(this.lastCpu);
    const elapsedUs = Number(now - this.lastAt) / 1_000;
    this.lastCpu = process.cpuUsage();
    this.lastAt = now;

    let cpuPercent: number | null = null;
    if (elapsedUs > 0) {
      const usedUs = usage.user + usage.system;
      cpuPercent = Math.max(0, Math.min(100, (usedUs / elapsedUs) * 100));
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

    return {
      ts: new Date().toISOString(),
      cpuPercent,
      memoryBytes: process.memoryUsage().rss,
      netRxBytes,
      netTxBytes,
    };
  }
}
