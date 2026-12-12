import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plan } from "@kaiju/schema";
import { MetricsAggregator } from "./aggregate.js";
import { durationToMs } from "../k6/plan.js";
import { K6JsonStream } from "./stream.js";
import { summarizeWindows } from "./summary.js";
import type { RunSummary, WindowBatch } from "./types.js";

export interface DatasetFile {
  name: string;
  /** Absolute path to a CSV file. */
  path: string;
}

export interface K6RunOptions {
  plan: Plan;
  baseUrl?: string;
  variables?: Record<string, string>;
  secrets?: Record<string, string>;
  auth?: Record<string, unknown> | null;
  /** Named auth profiles, keyed by profile name (decrypted configs). */
  authProfiles?: Record<string, Record<string, unknown>>;
  /** Environment default auth profile name. */
  defaultAuthProfile?: string | null;
  datasets?: DatasetFile[];
  runId?: string;
  planVersionId?: string;
  k6Path?: string;
  /** Called as 5s windows close, for live metric ingestion. */
  onBatch?: (batch: WindowBatch) => void;
  onLog?: (line: string, stream: "stdout" | "stderr") => void;
  onProcess?: (pid: number | undefined) => void;
  signal?: AbortSignal;
  keepTemp?: boolean;
  /** k6 --execution-segment, e.g. "0:1/2". */
  executionSegment?: string;
  executionSegmentSequence?: string;
  /** Grace period after plan.timeout before watchdog kills k6. Default 15000ms. */
  timeoutGraceMs?: number;
  /** Delay between SIGTERM and SIGKILL when terminating the process group. Default 5000ms. */
  killGraceMs?: number;
  /** Fallback timeout after SIGKILL/exit if stdio never emits "close". Default 3000ms. */
  closeFallbackMs?: number;
}

export interface K6RunResult {
  exitCode: number;
  signal: NodeJS.Signals | null;
  windows: WindowBatch[];
  summary: RunSummary;
  stderr: string;
  stdout: string;
  durationMs: number;
  tempDir: string;
  timedOut: boolean;
}

function exitCodeForTermination(code: number | null, signal: NodeJS.Signals | null): number {
  if (typeof code === "number") return code;
  if (signal) {
    const sigNum = (osConstants.signals as Record<string, number | undefined>)[signal];
    if (typeof sigNum === "number") return 128 + sigNum;
  }
  return 1;
}

const runnerPath = fileURLToPath(new URL("../k6/runner.js", import.meta.url));

function killTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

/**
 * Write plan + environment to a temp dir, run k6 as a subprocess, aggregate its
 * JSON metric stream and return merged summaries. Used by the CLI and by agents.
 */
export async function runK6(options: K6RunOptions): Promise<K6RunResult> {
  const plan = options.plan;
  const runId = options.runId ?? "local";
  const tempDir = await mkdtemp(join(tmpdir(), "kaiju-run-"));
  const planPath = join(tempDir, "plan.json");
  const metricsPath = join(tempDir, "metrics.jsonl");
  await writeFile(planPath, JSON.stringify(plan, null, 2), "utf8");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    KAIJU_PLAN: planPath,
    KAIJU_RUN_ID: runId,
    KAIJU_PLAN_VERSION_ID: options.planVersionId ?? "local",
    KAIJU_ENV: JSON.stringify({
      baseUrl: options.baseUrl ?? plan.baseUrl ?? "",
      variables: options.variables ?? {},
      secrets: options.secrets ?? {},
    }),
  };
  delete env.KAIJU_AGENT_TOKEN;
  delete env.KAIJU_JWT_SECRET;
  delete env.KAIJU_SECRET;
  if (options.auth) env.KAIJU_AUTH = JSON.stringify(options.auth);
  if (options.authProfiles && Object.keys(options.authProfiles).length > 0) {
    env.KAIJU_AUTH_PROFILES = JSON.stringify(options.authProfiles);
  }
  if (options.defaultAuthProfile) env.KAIJU_AUTH_DEFAULT = options.defaultAuthProfile;
  if (options.datasets && options.datasets.length > 0) {
    const mapping: Record<string, string> = {};
    for (const dataset of options.datasets) mapping[dataset.name] = dataset.path;
    env.KAIJU_DATASETS = JSON.stringify(mapping);
  }

  const args = [
    "run",
    runnerPath,
    "--out",
    `json=${metricsPath}`,
    "--summary-mode=disabled",
    "--quiet",
    "--no-color",
  ];
  if (options.executionSegment) args.push("--execution-segment", options.executionSegment);
  if (options.executionSegmentSequence) {
    args.push("--execution-segment-sequence", options.executionSegmentSequence);
  }

  const aggregator = new MetricsAggregator(runId);
  const allWindows: WindowBatch[] = [];
  const stream = new K6JsonStream(metricsPath, (line) => aggregator.addLine(line));
  stream.start(200);

  const startedAt = Date.now();
  const durationMs = durationToMs(plan.timeout) + (options.timeoutGraceMs ?? 15_000);
  const killGraceMs = options.killGraceMs ?? 5_000;
  const closeFallbackMs = options.closeFallbackMs ?? 3_000;
  let timedOut = false;

  const child = spawn(options.k6Path ?? process.env.KAIJU_K6_PATH ?? "k6", args, {
    cwd: tempDir,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  options.onProcess?.(child.pid);

  const MAX_LOG_BUFFER = 512 * 1024;
  let stdout = "";
  let stderr = "";
  let stdoutRemainder = "";
  let stderrRemainder = "";
  const appendCapped = (current: string, chunk: string): string => {
    const next = current + chunk;
    return next.length > MAX_LOG_BUFFER ? next.slice(next.length - MAX_LOG_BUFFER) : next;
  };
  const emitLines = (
    remainder: string,
    chunk: string,
    streamName: "stdout" | "stderr",
  ): string => {
    const combined = remainder + chunk;
    const lines = combined.split("\n");
    const nextRemainder = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.replace(/\r$/, "");
      if (trimmed) options.onLog?.(trimmed, streamName);
    }
    return nextRemainder;
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    stdout = appendCapped(stdout, text);
    stdoutRemainder = emitLines(stdoutRemainder, text, "stdout");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    stderr = appendCapped(stderr, text);
    stderrRemainder = emitLines(stderrRemainder, text, "stderr");
  });

  let heartbeat: NodeJS.Timeout | null = setInterval(() => {
    for (const batch of aggregator.flush()) {
      allWindows.push(batch);
      options.onBatch?.(batch);
    }
  }, 1_000);

  const exit = Promise.withResolvers<number>();
  let settled = false;
  let lastExitCode: number | null = null;
  let lastSignal: NodeJS.Signals | null = null;
  let sigkillTimer: NodeJS.Timeout | null = null;
  let closeFallbackTimer: NodeJS.Timeout | null = null;

  const resolveExit = (code: number): void => {
    if (settled) return;
    settled = true;
    exit.resolve(code);
  };

  const startCloseFallback = (): void => {
    if (settled || closeFallbackTimer) return;
    closeFallbackTimer = setTimeout(() => {
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // ignore stream teardown errors
      }
      resolveExit(exitCodeForTermination(lastExitCode, lastSignal));
    }, closeFallbackMs);
    closeFallbackTimer.unref();
  };

  const terminateTree = (): void => {
    killTree(child, "SIGTERM");
    if (!sigkillTimer) {
      sigkillTimer = setTimeout(() => {
        killTree(child, "SIGKILL");
        startCloseFallback();
      }, killGraceMs);
      sigkillTimer.unref();
    }
  };

  const watchdog = setTimeout(() => {
    timedOut = true;
    terminateTree();
  }, durationMs);
  watchdog.unref();

  const abort = (): void => {
    terminateTree();
  };
  if (options.signal?.aborted) {
    abort();
  } else {
    options.signal?.addEventListener("abort", abort, { once: true });
  }

  child.on("error", (error) => {
    stderr += `\n${String(error)}`;
    resolveExit(127);
  });
  child.on("exit", (code, signal) => {
    lastExitCode = code;
    if (signal) lastSignal = signal;
    startCloseFallback();
  });
  child.on("close", (code, signal) => {
    const finalSignal = signal ?? lastSignal;
    if (finalSignal) lastSignal = finalSignal;
    resolveExit(exitCodeForTermination(code ?? lastExitCode, finalSignal));
  });
  let exitCode = 1;
  try {
    exitCode = await exit.promise;
  } finally {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    clearTimeout(watchdog);
    if (sigkillTimer) clearTimeout(sigkillTimer);
    if (closeFallbackTimer) clearTimeout(closeFallbackTimer);
    options.signal?.removeEventListener("abort", abort);
    if (stdoutRemainder.trim()) options.onLog?.(stdoutRemainder.trim(), "stdout");
    if (stderrRemainder.trim()) options.onLog?.(stderrRemainder.trim(), "stderr");
    if (lastSignal) {
      const signalNote = `k6 terminated by signal ${lastSignal} (exit code ${exitCode})`;
      stderr = appendCapped(stderr, (stderr && !stderr.endsWith("\n") ? "\n" : "") + signalNote + "\n");
      options.onLog?.(signalNote, "stderr");
    }
    await stream.stop().catch(() => {});
  }
  for (const batch of aggregator.flushAll()) {
    allWindows.push(batch);
    options.onBatch?.(batch);
  }

  const summary = summarizeWindows(plan, runId, allWindows, {
    requestTimeoutMs: durationToMs(plan.requestTimeout),
  });

  if (!options.keepTemp) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    exitCode,
    signal: lastSignal,
    windows: allWindows,
    summary,
    stderr,
    stdout,
    durationMs: Date.now() - startedAt,
    tempDir,
    timedOut,
  };
}
