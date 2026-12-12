import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlanSchema } from "@kaiju/schema";
import { AGENT_VERSION } from "../src/shared/config.js";
import { runAgent } from "../src/modules/runner/agent.js";
import type { AgentLogger, RunWorkPayload } from "../src/shared/types.js";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const REGISTERED_TOKEN = "agent_registered_token";
const USER_TOKEN = "kaiju_user_token";
const SECRET = "super-secret-xyz";

const plan = PlanSchema.parse({
  schemaVersion: 1,
  name: "agent-test-plan",
  timeout: "5s",
  requestTimeout: "1s",
  warmup: "0s",
  baseUrl: "http://localhost:4100",
  groups: [
    {
      id: "browse",
      name: "Browse",
      executor: "constant-vus",
      vus: 1,
      duration: "1s",
      steps: [{ id: "list", method: "GET", path: "/products" }],
    },
  ],
});

function work(): RunWorkPayload {
  return {
    run: { id: RUN_ID, status: "running" },
    plan,
    env: {
      baseUrl: "http://localhost:4100",
      variables: { apiVersion: "v1" },
      secrets: { apiKey: SECRET },
      auth: null,
      datasets: [{ name: "orders", filename: "orders.csv", content: "quantity\n1\n" }],
    },
    requestTimeoutMs: 1000,
    timeoutSeconds: 5,
    warmupSeconds: 0,
    executionSegment: "0:1/2",
    executionSegmentSequence: "0:1/2,1:1/2",
  };
}

interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

interface MockState {
  mode: "success" | "cancel";
  requests: RecordedRequest[];
  claimCalls: number;
  statusCalls: number;
}

interface MockServer {
  url: string;
  state: MockState;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function startMockServer(mode: MockState["mode"]): Promise<MockServer> {
  const state: MockState = { mode, requests: [], claimCalls: 0, statusCalls: 0 };
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      const method = req.method ?? "GET";
      const path = (req.url ?? "/").split("?")[0]!;
      let body: unknown = undefined;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      state.requests.push({ method, path, headers: req.headers, body });

      if (method === "POST" && path === "/api/agents/register") {
        sendJson(res, 201, { agent: { id: "22222222-2222-4222-8222-222222222222" }, token: REGISTERED_TOKEN });
        return;
      }
      if (method === "POST" && path === "/api/agents/heartbeat") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "POST" && path === "/api/agents/claim") {
        state.claimCalls += 1;
        if (state.claimCalls === 1) {
          sendJson(res, 200, work());
        } else {
          res.writeHead(204);
          res.end();
        }
        return;
      }
      if (method === "GET" && path === `/api/agents/runs/${RUN_ID}/status`) {
        state.statusCalls += 1;
        const cancelRequested = state.mode === "cancel" && state.statusCalls >= 1;
        sendJson(res, 200, { status: cancelRequested ? "running" : "running", cancelRequested });
        return;
      }
      if (method === "POST" && path === `/api/runs/${RUN_ID}/metrics`) {
        sendJson(res, 200, { accepted: 1 });
        return;
      }
      if (method === "POST" && path === `/api/runs/${RUN_ID}/agent-samples`) {
        sendJson(res, 200, { accepted: 1 });
        return;
      }
      if (method === "POST" && path === `/api/runs/${RUN_ID}/logs`) {
        sendJson(res, 404, { error: { code: "not_found", message: "logs endpoint not implemented" } });
        return;
      }
      if (method === "POST" && path === `/api/runs/${RUN_ID}/complete`) {
        sendJson(res, 200, { run: { id: RUN_ID }, summary: {} });
        return;
      }
      if (method === "POST" && path === `/api/agents/runs/${RUN_ID}/release`) {
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 404, { error: { code: "not_found", message: `no route ${method} ${path}` } });
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("mock server did not bind"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        state,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

function createLogger() {
  const lines: string[] = [];
  const format = (msg: string, meta?: unknown): string =>
    meta === undefined ? msg : `${msg} ${JSON.stringify(meta)}`;
  const logger: AgentLogger = {
    info: (msg, meta) => lines.push(format(msg, meta)),
    warn: (msg, meta) => lines.push(format(msg, meta)),
    error: (msg, meta) => lines.push(format(msg, meta)),
  };
  return { logger, lines };
}

// The fake k6 runs as a real subprocess, so its lifetime is deliberately
// configured with real timers: fake timers cannot drive a child process.
const fakeK6 = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "version") {
  process.stdout.write("k6 v0.99.0 (test build)\n");
  process.exit(0);
}
const outIndex = args.indexOf("--out");
const out = outIndex >= 0 && args[outIndex + 1] ? args[outIndex + 1].replace(/^json=/, "") : null;
const datasets = process.env.KAIJU_DATASETS ? JSON.parse(process.env.KAIJU_DATASETS) : {};
const datasetContents = {};
for (const [name, file] of Object.entries(datasets)) {
  datasetContents[name] = fs.readFileSync(file, "utf8");
}
const plan = process.env.KAIJU_PLAN ? JSON.parse(fs.readFileSync(process.env.KAIJU_PLAN, "utf8")) : null;
if (process.env.KAIJU_TEST_REPORT) {
  fs.writeFileSync(process.env.KAIJU_TEST_REPORT, JSON.stringify({
    args,
    datasetContents,
    planName: plan && plan.name,
  }));
}
const now = () => new Date().toISOString();
const emit = (metric, value, tags = {}) => {
  if (!out) return;
  fs.appendFileSync(out, JSON.stringify({ type: "Point", metric, data: { time: now(), value, tags } }) + "\n");
};
const tags = { kaiju_group: "browse", step_id: "list", status: "200" };
emit("http_reqs", 1, tags);
emit("http_req_duration", 12, tags);
emit("kaiju_response_size", 128, tags);
emit("kaiju_failed", 0, tags);
if (process.env.KAIJU_TEST_SECRET) console.log("secret is " + process.env.KAIJU_TEST_SECRET);
console.error(process.env.KAIJU_TEST_STDERR || "k6 test runner active");
const exitCode = process.env.KAIJU_TEST_EXIT_CODE ? Number(process.env.KAIJU_TEST_EXIT_CODE) : 0;
if (process.env.KAIJU_TEST_SLEEP) {
  setInterval(() => {}, 1000);
} else {
  setTimeout(() => process.exit(exitCode), 600);
}
`;

let testDir = "";
let k6Path = "";

beforeAll(async () => {
  testDir = await mkdtemp(join(tmpdir(), "kaiju-agent-test-"));
  k6Path = join(testDir, "k6");
  await writeFile(k6Path, fakeK6, { mode: 0o755 });
  await chmod(k6Path, 0o755);
});

afterAll(async () => {
  delete process.env.KAIJU_TEST_REPORT;
  delete process.env.KAIJU_TEST_SECRET;
  delete process.env.KAIJU_TEST_SLEEP;
  if (testDir) await rm(testDir, { recursive: true, force: true });
});

describe("runAgent one-shot", () => {
  it("registers, uploads metric batches and completes the run", async () => {
    const server = await startMockServer("success");
    const reportPath = join(testDir, "report.json");
    process.env.KAIJU_TEST_REPORT = reportPath;
    process.env.KAIJU_TEST_SECRET = SECRET;
    delete process.env.KAIJU_TEST_SLEEP;
    const { logger, lines } = createLogger();
    try {
      const started = Date.now();
      await runAgent(
        {
          serverUrl: server.url,
          token: USER_TOKEN,
          name: "worker-1",
          region: "eu",
          maxVus: 10,
          k6Path,
          heartbeatMs: 50,
          pollMs: 20,
          healthMs: 50,
          once: true,
        },
        logger,
      );
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      await server.close();
    }

    const registered = server.state.requests.find((request) => request.path === "/api/agents/register");
    expect(registered).toBeDefined();
    expect(registered!.body).toMatchObject({ name: "worker-1", region: "eu", maxVus: 10 });

    const claim = server.state.requests.find((request) => request.path === "/api/agents/claim");
    expect(claim).toBeDefined();
    expect(claim!.headers.authorization).toBe(`Bearer ${REGISTERED_TOKEN}`);

    const report = JSON.parse(await readFile(reportPath, "utf8"));
    expect(report.planName).toBe("agent-test-plan");
    expect(report.datasetContents).toEqual({ orders: "quantity\n1\n" });
    const segmentIndex = report.args.indexOf("--execution-segment");
    expect(segmentIndex).toBeGreaterThanOrEqual(0);
    expect(report.args[segmentIndex + 1]).toBe("0:1/2");
    const sequenceIndex = report.args.indexOf("--execution-segment-sequence");
    expect(report.args[sequenceIndex + 1]).toBe("0:1/2,1:1/2");

    const metricRequests = server.state.requests.filter((request) => request.path === `/api/runs/${RUN_ID}/metrics`);
    expect(metricRequests.length).toBeGreaterThanOrEqual(1);
    const metricBody = metricRequests[0]!.body as {
      runId: string;
      agentId: string | null;
      windows: Array<{ runId: string; overall: { requests: number } }>;
    };
    expect(metricBody.runId).toBe(RUN_ID);
    expect(metricBody.agentId).toBe("22222222-2222-4222-8222-222222222222");
    expect(metricBody.windows[0]!.runId).toBe(RUN_ID);
    expect(metricBody.windows[0]!.overall.requests).toBeGreaterThanOrEqual(1);

    const complete = server.state.requests.find((request) => request.path === `/api/runs/${RUN_ID}/complete`);
    expect(complete).toBeDefined();
    expect(complete!.body).toEqual({
      exitCode: 0,
      error: null,
      abortReason: null,
      k6Version: "0.99.0",
      status: "completed",
    });

    const heartbeat = server.state.requests.find((request) => request.path === "/api/agents/heartbeat");
    expect(heartbeat).toBeDefined();
    expect(heartbeat!.headers.authorization).toBe(`Bearer ${REGISTERED_TOKEN}`);
    expect(heartbeat!.body).toMatchObject({ version: AGENT_VERSION });

    expect(server.state.requests.some((request) => request.path === `/api/runs/${RUN_ID}/agent-samples`)).toBe(true);
    expect(server.state.requests.some((request) => request.path === `/api/runs/${RUN_ID}/logs`)).toBe(true);
    expect(lines.some((line) => line.includes("k6 test runner active"))).toBe(true);
    expect(server.state.requests.some((request) => request.path === `/api/agents/runs/${RUN_ID}/release`)).toBe(false);

    // Secrets never reach logs or uploaded bodies.
    const allBodies = JSON.stringify(server.state.requests.map((request) => request.body));
    expect(allBodies).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain(REGISTERED_TOKEN);
  });

  it("aborts k6 and completes as cancelled when the server requests it", async () => {
    const server = await startMockServer("cancel");
    delete process.env.KAIJU_TEST_REPORT;
    delete process.env.KAIJU_TEST_SECRET;
    process.env.KAIJU_TEST_SLEEP = "1";
    const { logger } = createLogger();
    const started = Date.now();
    try {
      await runAgent(
        {
          serverUrl: server.url,
          token: "agent_direct_token",
          name: "worker-cancel",
          k6Path,
          heartbeatMs: 100,
          pollMs: 25,
          healthMs: 1_000,
          once: true,
        },
        logger,
      );
    } finally {
      delete process.env.KAIJU_TEST_SLEEP;
      await server.close();
    }
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(server.state.statusCalls).toBeGreaterThanOrEqual(1);

    const complete = server.state.requests.find((request) => request.path === `/api/runs/${RUN_ID}/complete`);
    expect(complete).toBeDefined();
    expect(complete!.body).toMatchObject({
      status: "cancelled",
      abortReason: "cancelRequested",
      k6Version: "0.99.0",
    });
    expect(server.state.requests.some((request) => request.path === `/api/agents/runs/${RUN_ID}/release`)).toBe(false);
  });

  it("completes run normally when k6 exits with 99 due to SLO threshold breach", async () => {
    const server = await startMockServer("success");
    delete process.env.KAIJU_TEST_REPORT;
    delete process.env.KAIJU_TEST_SECRET;
    process.env.KAIJU_TEST_EXIT_CODE = "99";
    process.env.KAIJU_TEST_STDERR = 'level=error msg="thresholds on metrics \'http_req_duration{phase:test}\' have been crossed"';
    const { logger } = createLogger();
    try {
      await runAgent(
        {
          serverUrl: server.url,
          token: "agent_direct_token",
          name: "worker-slo-99",
          k6Path,
          heartbeatMs: 100,
          pollMs: 100,
          healthMs: 1_000,
          once: true,
        },
        logger,
      );
    } finally {
      delete process.env.KAIJU_TEST_EXIT_CODE;
      delete process.env.KAIJU_TEST_STDERR;
      await server.close();
    }
    const complete = server.state.requests.find((request) => request.path === `/api/runs/${RUN_ID}/complete`);
    expect(complete).toBeDefined();
    expect(complete!.body).toMatchObject({
      status: "completed",
      exitCode: 99,
      error: null,
      abortReason: null,
    });
  });

  it("marks run failed with abort_threshold when k6 exits with 99 from abortOnFail", async () => {
    const server = await startMockServer("success");
    delete process.env.KAIJU_TEST_REPORT;
    delete process.env.KAIJU_TEST_SECRET;
    process.env.KAIJU_TEST_EXIT_CODE = "99";
    process.env.KAIJU_TEST_STDERR =
      'level=error msg="thresholds on metrics \'kaiju_abort_timeout{phase:test}\' were crossed; at least one has abortOnFail enabled, stopping test prematurely"';
    const { logger } = createLogger();
    try {
      await runAgent(
        {
          serverUrl: server.url,
          token: "agent_direct_token",
          name: "worker-abort-99",
          k6Path,
          heartbeatMs: 100,
          pollMs: 100,
          healthMs: 1_000,
          once: true,
        },
        logger,
      );
    } finally {
      delete process.env.KAIJU_TEST_EXIT_CODE;
      delete process.env.KAIJU_TEST_STDERR;
      await server.close();
    }
    const complete = server.state.requests.find((request) => request.path === `/api/runs/${RUN_ID}/complete`);
    expect(complete).toBeDefined();
    expect(complete!.body).toMatchObject({
      status: "failed",
      exitCode: 99,
      abortReason: "abort_threshold",
    });
  });
});
