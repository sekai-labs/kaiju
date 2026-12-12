import { runK6, type K6RunResult } from "@kaiju/runner";
import type { WindowBatch } from "@kaiju/runner";
import { parseAgentConfig } from "../../shared/config.js";
import { removeRunFiles, writeRunFiles, type RunFiles } from "./files.js";
import {
  AgentAuthError,
  AgentConflictError,
  AgentHttpClient,
  registerAgent,
} from "../../shared/http.js";
import {
  collectSecretValues,
  consoleLogger,
  createRedactor,
  errorMessage,
  withRedaction,
} from "../../shared/redact.js";
import { computeAutoMaxVus, cpuLimitCores, memoryLimitBytes, SystemSampler } from "../telemetry/system.js";
import type {
  AgentConfig,
  AgentLogger,
  CompleteRunBody,
  LogEntry,
  ResolvedAgentConfig,
  RunWorkPayload,
  SkippedWork,
} from "../../shared/types.js";
import { detectK6Version } from "./version.js";

/** Serializes background uploads so metric windows arrive in order. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private aborted = false;

  push(task: () => Promise<unknown>, onError: (error: unknown) => void): void {
    if (this.aborted) return;
    this.tail = this.tail
      .then(() => (this.aborted ? undefined : task()))
      .then(
        () => undefined,
        (error) => onError(error),
      );
  }

  abort(): void {
    this.aborted = true;
  }

  /**
   * Wait for queued tasks to finish, bounded by `timeoutMs`.
   * Returns true if drained cleanly, false if timed out.
   */
  async drain(timeoutMs = 15_000): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(1, timeoutMs));
      timer.unref?.();
    });
    try {
      const drained = await Promise.race([
        this.tail.then(() => true as const),
        timeout,
      ]);
      if (!drained) this.aborted = true;
      return drained;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function tail(text: string, limit = 2_000): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? trimmed.slice(trimmed.length - limit) : trimmed;
}

interface RunContext {
  client: AgentHttpClient;
  config: ResolvedAgentConfig;
  logger: AgentLogger;
  agentId: string | undefined;
  state: { status: "online" | "busy" | "offline" };
  onK6Pid?: (pid: number | undefined) => void;
}

function isSkippedWork(value: RunWorkPayload | SkippedWork): value is SkippedWork {
  return "skipped" in value;
}

async function claimWork(client: AgentHttpClient, logger: AgentLogger): Promise<RunWorkPayload | null> {
  const result = await client.claim();
  if (!result) return null;
  if (isSkippedWork(result)) {
    logger.info("Agent skipped a run it cannot satisfy", { reason: result.reason });
    return null;
  }
  if (!result.run?.id) {
    logger.warn("Claim response did not contain a run id; ignoring");
    return null;
  }
  return result;
}

async function executeWork(work: RunWorkPayload, ctx: RunContext): Promise<void> {
  const runId = work.run.id;
  if (!work.plan) {
    ctx.logger.error("Claimed work payload is missing plan", { runId });
    await ctx.client.release(runId, { error: "Work payload missing plan", requeue: true }).catch(() => {});
    return;
  }

  const redact = createRedactor([ctx.config.token, ...collectSecretValues(work.env)]);
  const logger = withRedaction(ctx.logger, redact);
  const controller = new AbortController();
  let cancelled = false;
  let externalTerminal = false;
  let cancelReason: string | null = null;
  let stopped = false;

  const metrics = new SerialQueue();
  const logs = new SerialQueue();
  const samples = new SerialQueue();
  let logsEnabled = true;

  const setState = (status: "online" | "busy"): void => {
    ctx.state.status = status;
  };
  setState("busy");
  logger.info(`Claimed run ${runId}`, {
    plan: work.plan.name,
    agentId: ctx.agentId ?? (typeof work.run.agentId === "string" ? work.run.agentId : null),
    shardId: work.shardId ?? null,
    executionSegment: work.executionSegment ?? null,
  });

  let polling = false;
  const pollStatus = async (): Promise<void> => {
    if (stopped || polling) return;
    polling = true;
    try {
      const status = await ctx.client.status(runId);
      if (status.cancelRequested) {
        if (!cancelled) {
          cancelled = true;
          cancelReason = "cancelRequested";
          logger.warn(`Run ${runId} received a cancel request; stopping k6`);
          controller.abort();
        }
      } else if (status.status === "cancelled") {
        if (!cancelled) {
          cancelled = true;
          cancelReason = "cancelled";
          controller.abort();
        }
      } else if (status.status === "completed" || status.status === "failed") {
        externalTerminal = true;
        controller.abort();
      }
    } catch (error) {
      if (error instanceof AgentConflictError) {
        if (!externalTerminal) {
          externalTerminal = true;
          logger.warn(`Run ${runId} lease lost or reassigned (409); aborting local k6`);
          controller.abort();
        }
        return;
      }
      logger.warn(`Status poll failed: ${errorMessage(error)}`);
    } finally {
      polling = false;
    }
  };
  const pollTimer = setInterval(() => void pollStatus(), ctx.config.pollMs);
  pollTimer.unref?.();

  const sampler = new SystemSampler();
  const postSample = async (): Promise<void> => {
    await ctx.client.agentSamples(runId, [sampler.sample()]);
  };
  samples.push(postSample, (error) => logger.warn(`Agent sample upload failed: ${errorMessage(error)}`));
  const sampleTimer = setInterval(
    () => samples.push(postSample, (error) => logger.warn(`Agent sample upload failed: ${errorMessage(error)}`)),
    ctx.config.healthMs,
  );
  sampleTimer.unref?.();

  const onBatch = (batch: WindowBatch): void => {
    metrics.push(
      () =>
        ctx.client.metrics(runId, {
          runId,
          agentId: ctx.agentId ?? null,
          sentAt: new Date().toISOString(),
          windows: [batch],
        }),
      (error) => logger.warn(`Metric batch upload failed: ${errorMessage(error)}`),
    );
  };

  const onLog = (line: string, stream: "stdout" | "stderr"): void => {
    const safe = redact(line);
    if (stream === "stderr") logger.warn(`[k6] ${safe}`);
    else logger.info(`[k6] ${safe}`);
    if (!logsEnabled) return;
    const entry: LogEntry = {
      level: stream === "stderr" ? "warn" : "info",
      message: safe,
      ts: new Date().toISOString(),
    };
    logs.push(
      async () => {
        const available = await ctx.client.log(runId, entry);
        if (!available) logsEnabled = false;
      },
      (error) => logger.warn(`Log upload failed: ${errorMessage(error)}`),
    );
  };

  let files: RunFiles | undefined;
  try {
    const k6VersionPromise = detectK6Version(ctx.config.k6Path);
    let result: K6RunResult | null = null;
    let executionError: unknown = null;

    try {
      files = await writeRunFiles(work);
      result = await runK6({
        plan: work.plan,
        baseUrl: work.env?.baseUrl ?? work.plan.baseUrl,
        variables: work.env?.variables ?? {},
        secrets: work.env?.secrets ?? {},
        auth: work.env?.auth ?? null,
        authProfiles: work.env?.authProfiles ?? {},
        defaultAuthProfile: work.env?.defaultAuthProfile ?? null,
        datasets: files.datasets,
        runId,
        k6Path: ctx.config.k6Path,
        executionSegment: work.executionSegment,
        executionSegmentSequence: work.executionSegmentSequence,
        onBatch,
        onLog,
        onProcess: (pid) => {
          sampler.setK6Pid(pid);
          ctx.onK6Pid?.(pid);
        },
        signal: controller.signal,
        keepTemp: false,
      });
    } catch (error) {
      executionError = error;
    } finally {
      stopped = true;
      clearInterval(pollTimer);
      clearInterval(sampleTimer);
      const deadline = Date.now() + ctx.config.drainTimeoutMs;
      const remaining = (): number => Math.max(1, deadline - Date.now());
      const [metricsDrained, logsDrained, samplesDrained] = await Promise.all([
        metrics.drain(remaining()),
        logs.drain(remaining()),
        samples.drain(remaining()),
      ]);
      if (!metricsDrained || !logsDrained || !samplesDrained) {
        logger.warn("Timed out draining upload queues after k6 exit", {
          metricsDrained,
          logsDrained,
          samplesDrained,
        });
      }
    }

    const leaseRef = {
      ...(work.shardId ? { shardId: work.shardId } : {}),
      ...(work.attempt !== undefined ? { attempt: work.attempt } : {}),
    };

    if (executionError || !result) {
      const message = redact(`Failed to execute run: ${errorMessage(executionError)}`);
      logger.error(message);
      try {
        await ctx.client.release(runId, { error: message, requeue: true, ...leaseRef });
      } catch (error) {
        logger.warn(`Release failed: ${errorMessage(error)}`);
      }
      return;
    }

    if (externalTerminal) {
      return;
    }

    const thresholdAborted =
      result.exitCode === 99 &&
      /abortOnFail enabled,\s*stopping test prematurely/i.test(result.stderr);

    let status: CompleteRunBody["status"];
    if (cancelled) status = "cancelled";
    else if (result.timedOut || thresholdAborted || (result.exitCode !== 0 && result.exitCode !== 99)) {
      status = "failed";
    } else {
      status = "completed";
    }

    const abortReason = cancelled
      ? cancelReason ?? "cancelled"
      : result.timedOut
        ? "timeout"
        : thresholdAborted
          ? "abort_threshold"
          : null;
    const errorText =
      status === "failed"
        ? redact(
            tail(result.stderr) ||
              (result.signal
                ? `k6 terminated by signal ${result.signal} (exit code ${result.exitCode})`
                : `k6 exited with code ${result.exitCode}${result.timedOut ? " (timed out)" : ""}`),
          )
        : null;

    const k6Version = await k6VersionPromise;
    const body: CompleteRunBody = {
      exitCode: result.exitCode,
      error: errorText,
      abortReason,
      k6Version,
      status,
      ...leaseRef,
    };

    try {
      await ctx.client.complete(runId, body);
      logger.info(`Run ${runId} ${status}`, {
        exitCode: result.exitCode,
        signal: result.signal,
        k6Version,
        windows: result.windows.length,
      });
    } catch (error) {
      if (error instanceof AgentConflictError) {
        logger.warn(`Run ${runId} completion rejected due to lease conflict: ${errorMessage(error)}`);
      } else {
        logger.error(`Failed to complete run ${runId}: ${errorMessage(error)}`);
        try {
          await ctx.client.release(runId, { error: errorMessage(error), ...leaseRef });
        } catch (releaseError) {
          logger.warn(`Release failed: ${errorMessage(releaseError)}`);
        }
      }
    }
  } finally {
    stopped = true;
    clearInterval(pollTimer);
    clearInterval(sampleTimer);
    ctx.onK6Pid?.(undefined);
    if (files) await removeRunFiles(files.tempDir).catch(() => {});
    setState("online");
  }
}

/**
 * Run the agent loop. With a user token the agent first registers itself and
 * switches to the returned agent token. With `once` it claims and executes at
 * most one run; otherwise it polls until the process exits.
 */
export async function runAgent(
  config: AgentConfig,
  logger: AgentLogger = consoleLogger,
): Promise<void> {
  const resolved = parseAgentConfig(config);
  const extraTokens = [resolved.token];
  let activeRedact = createRedactor(extraTokens);
  let baseLogger = withRedaction(logger, activeRedact);
  const client = new AgentHttpClient({
    serverUrl: resolved.serverUrl,
    token: resolved.token,
    ...(resolved.httpTimeoutMs !== undefined ? { timeoutMs: resolved.httpTimeoutMs } : {}),
    ...(resolved.httpMaxRetries !== undefined ? { maxRetries: resolved.httpMaxRetries } : {}),
  });

  const initialMaxVus =
    resolved.capacityMode === "auto"
      ? computeAutoMaxVus(cpuLimitCores(), memoryLimitBytes())
      : resolved.maxVus;

  let agentId: string | undefined;
  if (!resolved.token.startsWith("agent_")) {
    const registration = await registerAgent({
      serverUrl: resolved.serverUrl,
      token: resolved.token,
      name: resolved.name,
      region: resolved.region,
      labels: resolved.labels,
      maxVus: initialMaxVus,
      capacityMode: resolved.capacityMode,
      version: resolved.version,
    });
    extraTokens.push(registration.token);
    activeRedact = createRedactor(extraTokens);
    baseLogger = withRedaction(logger, activeRedact);
    client.setToken(registration.token);
    agentId = registration.agentId;
    baseLogger.info(`Registered agent "${resolved.name}"`, {
      agentId,
      capacityMode: resolved.capacityMode,
      maxVus: initialMaxVus,
    });
  } else {
    try {
      const identity = await client.me();
      agentId = identity.id;
      baseLogger.info(`Agent "${identity.name}" starting`, {
        agentId,
        serverUrl: resolved.serverUrl,
        capacityMode: resolved.capacityMode,
        maxVus: initialMaxVus,
      });
    } catch (error) {
      baseLogger.warn(`Could not resolve agent identity: ${errorMessage(error)}`);
      baseLogger.info(`Agent "${resolved.name}" starting`, { serverUrl: resolved.serverUrl });
    }
  }

  const state: RunContext["state"] = { status: "online" };
  const heartbeatSampler = new SystemSampler();
  let notifiedUpdateVersion: string | null = null;
  const sendHeartbeat = async (status = state.status): Promise<void> => {
    try {
      const snapshot = heartbeatSampler.sampleResources();
      const dynamicMaxVus =
        resolved.capacityMode === "auto"
          ? computeAutoMaxVus(snapshot.cpuCores, snapshot.memoryTotalBytes)
          : resolved.maxVus;
      const response = await client.heartbeat({
        version: resolved.version,
        status,
        ...(Object.keys(resolved.labels).length > 0 ? { labels: resolved.labels } : {}),
        maxVus: dynamicMaxVus,
        capacityMode: resolved.capacityMode,
        cpuCores: snapshot.cpuCores,
        cpuPercent: snapshot.cpuPercent,
        memoryTotalBytes: snapshot.memoryTotalBytes,
        memoryUsedBytes: snapshot.memoryUsedBytes,
        netRxBytes: snapshot.netRxBytes,
        netTxBytes: snapshot.netTxBytes,
      });
      if (
        response?.updateAvailable &&
        response.latestVersion &&
        notifiedUpdateVersion !== response.latestVersion
      ) {
        notifiedUpdateVersion = response.latestVersion;
        baseLogger.warn(
          `New agent release available: v${response.latestVersion} (current v${resolved.version})`,
        );
      }
    } catch (error) {
      baseLogger.warn(`Heartbeat failed: ${errorMessage(error)}`);
    }
  };

  await sendHeartbeat();
  const heartbeatTimer = setInterval(() => void sendHeartbeat(), resolved.heartbeatMs);
  heartbeatTimer.unref?.();

  const ctx: RunContext = {
    client,
    config: resolved,
    logger: baseLogger,
    agentId,
    state,
    onK6Pid: (pid) => heartbeatSampler.setK6Pid(pid),
  };

  let stopping = false;
  const onSignal = (): void => {
    stopping = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    if (resolved.once) {
      const work = await claimWork(client, baseLogger);
      if (!work) {
        baseLogger.info("No work available");
        return;
      }
      await executeWork(work, ctx);
      return;
    }

    while (!stopping) {
      let work: RunWorkPayload | null = null;
      try {
        work = await claimWork(client, baseLogger);
      } catch (error) {
        if (error instanceof AgentAuthError) throw error;
        baseLogger.warn(`Claim failed: ${errorMessage(error)}`);
      }
      if (work) await executeWork(work, ctx);
      else if (!stopping) await sleep(resolved.pollMs);
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    clearInterval(heartbeatTimer);
    state.status = "offline";
    await sendHeartbeat("offline");
  }
}
