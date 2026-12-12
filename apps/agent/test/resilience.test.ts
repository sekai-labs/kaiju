import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlanSchema } from "@kaiju/schema";
import { runAgent, SerialQueue } from "../src/modules/runner/agent.js";
import type { AgentLogger, RunWorkPayload } from "../src/shared/types.js";

const RUN_ID = "33333333-3333-4333-8333-333333333333";
const SHARD_ID = "44444444-4444-4444-8444-444444444444";

const plan = PlanSchema.parse({
  schemaVersion: 1,
  name: "agent-resilience-plan",
  timeout: "5s",
  requestTimeout: "1s",
  warmup: "0s",
  baseUrl: "http://localhost:4100",
  groups: [
    {
      id: "g1",
      name: "Group 1",
      executor: "constant-vus",
      vus: 1,
      duration: "1s",
      steps: [{ id: "s1", method: "GET", path: "/health" }],
    },
  ],
});

function work(): RunWorkPayload {
  return {
    run: { id: RUN_ID, status: "running" },
    plan,
    env: {
      baseUrl: "http://localhost:4100",
      variables: {},
      secrets: {},
      auth: null,
      datasets: [],
    },
    requestTimeoutMs: 1000,
    timeoutSeconds: 5,
    warmupSeconds: 0,
    shardId: SHARD_ID,
    attempt: 1,
  };
}

function createLogger() {
  const lines: string[] = [];
  const format = (msg: string, meta?: unknown): string =>
    meta === undefined ? msg : `${msg} ${JSON.stringify(meta)}`;
  const logger: AgentLogger = {
    info: (msg, meta) => lines.push(`INFO ${format(msg, meta)}`),
    warn: (msg, meta) => lines.push(`WARN ${format(msg, meta)}`),
    error: (msg, meta) => lines.push(`ERROR ${format(msg, meta)}`),
  };
  return { logger, lines };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const fakeK6 = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "version") {
  process.stdout.write("k6 v0.99.0 (test build)\n");
  process.exit(0);
}
const outIndex = args.indexOf("--out");
const out = outIndex >= 0 && args[outIndex + 1] ? args[outIndex + 1].replace(/^json=/, "") : null;
const tags = { kaiju_group: "g1", step_id: "s1", status: "200" };
if (out) {
  const now = new Date().toISOString();
  fs.appendFileSync(out, JSON.stringify({ type: "Point", metric: "http_reqs", data: { time: now, value: 1, tags } }) + "\n");
  fs.appendFileSync(out, JSON.stringify({ type: "Point", metric: "http_req_duration", data: { time: now, value: 10, tags } }) + "\n");
  fs.appendFileSync(out, JSON.stringify({ type: "Point", metric: "kaiju_failed", data: { time: now, value: 0, tags } }) + "\n");
}
console.log("k6 starting");
if (process.env.KAIJU_RESILIENCE_SLEEP) {
  setInterval(() => {}, 1000);
} else {
  setTimeout(() => process.exit(0), 150);
}
`;

let testDir = "";
let k6Path = "";

beforeAll(async () => {
  testDir = await mkdtemp(join(tmpdir(), "kaiju-agent-resilience-"));
  k6Path = join(testDir, "k6");
  await writeFile(k6Path, fakeK6, { mode: 0o755 });
  await chmod(k6Path, 0o755);
});

afterAll(async () => {
  delete process.env.KAIJU_RESILIENCE_SLEEP;
  if (testDir) await rm(testDir, { recursive: true, force: true }).catch(() => {});
});

describe("agent hang recovery", () => {
  it("SerialQueue.drain times out instead of hanging and aborts queued follow-up work", async () => {
    const queue = new SerialQueue();
    let followUpRan = false;

    queue.push(
      () => new Promise(() => {
        // intentionally stalled
      }),
      () => {},
    );
    queue.push(
      async () => {
        followUpRan = true;
      },
      () => {},
    );

    const drained = await queue.drain(60);
    expect(drained).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(followUpRan).toBe(false);
  });

  it("SerialQueue.drain returns true when queued tasks finish within timeout", async () => {
    const queue = new SerialQueue();
    let ran = false;
    queue.push(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        ran = true;
      },
      () => {},
    );

    const drained = await queue.drain(500);
    expect(drained).toBe(true);
    expect(ran).toBe(true);
  });

  it("bounds stalled queue drain and resets state to online even when complete and release fail", async () => {
    delete process.env.KAIJU_RESILIENCE_SLEEP;
    const openResponses: ServerResponse[] = [];
    const seenHeartbeats: Array<Record<string, unknown>> = [];
    let claimCount = 0;

    const server: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        const method = req.method ?? "GET";
        const path = (req.url ?? "/").split("?")[0]!;
        let body: Record<string, unknown> = {};
        if (raw) {
          try {
            body = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            body = {};
          }
        }
        if (method === "GET" && path === "/api/agents/me") {
          sendJson(res, 200, { id: "agent-1", name: "resilience-worker" });
          return;
        }
        if (method === "POST" && path === "/api/agents/heartbeat") {
          seenHeartbeats.push(body);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === "POST" && path === "/api/agents/claim") {
          claimCount += 1;
          if (claimCount === 1) {
            sendJson(res, 200, work());
            return;
          }
          // After finishing run 1 and returning to online, claim #2 verifies the loop resumed cleanly.
          sendJson(res, 401, { error: { message: "stop test loop" } });
          return;
        }
        if (method === "GET" && path === `/api/agents/runs/${RUN_ID}/status`) {
          sendJson(res, 200, { status: "running", cancelRequested: false });
          return;
        }
        if (
          method === "POST" &&
          (path === `/api/runs/${RUN_ID}/metrics` || path === `/api/runs/${RUN_ID}/logs`)
        ) {
          // Stall upload indefinitely to exercise bounded queue drain.
          openResponses.push(res);
          return;
        }
        if (method === "POST" && path === `/api/runs/${RUN_ID}/agent-samples`) {
          sendJson(res, 200, { accepted: 1 });
          return;
        }
        if (method === "POST" && path === `/api/runs/${RUN_ID}/complete`) {
          sendJson(res, 500, { error: { message: "api temporarily down" } });
          return;
        }
        if (method === "POST" && path === `/api/agents/runs/${RUN_ID}/release`) {
          sendJson(res, 500, { error: { message: "release also down" } });
          return;
        }
        sendJson(res, 404, { error: { message: `unexpected ${method} ${path}` } });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server failed to bind");
    const serverUrl = `http://127.0.0.1:${address.port}`;
    const { logger, lines } = createLogger();

    const started = Date.now();
    try {
      await expect(
        runAgent(
          {
            serverUrl,
            token: "agent_resilience_token",
            name: "resilience-worker",
            k6Path,
            heartbeatMs: 30,
            pollMs: 25,
            healthMs: 40,
            drainTimeoutMs: 120,
            httpTimeoutMs: 300,
            httpMaxRetries: 0,
            once: false,
          },
          logger,
        ),
      ).rejects.toThrow();
    } finally {
      for (const res of openResponses) res.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(claimCount).toBe(2);
    expect(lines.some((line) => line.includes("Timed out draining upload queues"))).toBe(true);
    expect(seenHeartbeats.some((hb) => hb.status === "busy")).toBe(true);
    expect(seenHeartbeats.at(-1)?.status).toBe("offline");
  });

  it("aborts local k6 without calling complete when status poll returns 409 conflict", async () => {
    process.env.KAIJU_RESILIENCE_SLEEP = "1";
    const requests: string[] = [];

    const server: Server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const method = req.method ?? "GET";
        const path = (req.url ?? "/").split("?")[0]!;
        requests.push(`${method} ${path}`);
        if (method === "GET" && path === "/api/agents/me") {
          sendJson(res, 200, { id: "agent-1", name: "zombie-worker" });
          return;
        }
        if (method === "POST" && path === "/api/agents/heartbeat") {
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === "POST" && path === "/api/agents/claim") {
          sendJson(res, 200, work());
          return;
        }
        if (method === "GET" && path === `/api/agents/runs/${RUN_ID}/status`) {
          sendJson(res, 409, { error: { code: "conflict", message: "lease reassigned" } });
          return;
        }
        if (method === "POST" && path === `/api/runs/${RUN_ID}/agent-samples`) {
          sendJson(res, 200, { accepted: 1 });
          return;
        }
        if (method === "POST" && path === `/api/runs/${RUN_ID}/logs`) {
          sendJson(res, 200, { accepted: 1 });
          return;
        }
        sendJson(res, 404, { error: { message: "not found" } });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server failed to bind");
    const { logger, lines } = createLogger();

    const started = Date.now();
    try {
      await runAgent(
        {
          serverUrl: `http://127.0.0.1:${address.port}`,
          token: "agent_zombie_token",
          name: "zombie-worker",
          k6Path,
          heartbeatMs: 100,
          pollMs: 30,
          healthMs: 500,
          drainTimeoutMs: 150,
          once: true,
        },
        logger,
      );
    } finally {
      delete process.env.KAIJU_RESILIENCE_SLEEP;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }

    expect(Date.now() - started).toBeLessThan(8_000);
    expect(requests.some((entry) => entry.includes("/complete"))).toBe(false);
    expect(requests.some((entry) => entry.includes("/release"))).toBe(false);
    expect(lines.some((line) => line.includes("lease lost or reassigned (409)"))).toBe(true);
  });
});
