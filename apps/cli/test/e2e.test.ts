import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createSampleServer } from "../../sample-api/src/index.js";
import { PlanSchema } from "@kaiju/schema";
import { runK6 } from "@kaiju/runner";

const hasK6 = spawnSync("k6", ["version"], { encoding: "utf8" }).status === 0;

const plan = PlanSchema.parse({
  schemaVersion: 1,
  name: "runner e2e",
  timeout: "30s",
  requestTimeout: "5s",
  warmup: "1s",
  baseUrl: "http://localhost:4100",
  groups: [
    {
      id: "browse",
      name: "Browse",
      executor: "constant-vus",
      vus: 2,
      duration: "3s",
      thinkTime: "100ms",
      selection: "weighted",
      steps: [
        { id: "list-products", method: "GET", path: "/products", weight: 2 },
        { id: "get-product", method: "GET", path: "/products/1", weight: 1 },
      ],
    },
    {
      id: "checkout",
      name: "Checkout",
      executor: "constant-arrival-rate",
      rate: 4,
      timeUnit: "1s",
      duration: "3s",
      preAllocatedVUs: 2,
      maxVUs: 5,
      steps: [{ id: "create-order", method: "POST", path: "/orders", bodyType: "json", body: { productId: 1, quantity: 2 }, expect: { status: [201] } }],
    },
  ],
  slos: [
    { id: "p95", metric: "p95", op: "<", value: 2000 },
    { id: "errors", metric: "errorRate", op: "<", value: 0.05 },
  ],
});

describe.skipIf(!hasK6)("k6 runner end-to-end", () => {
  it(
    "runs both scenarios against the sample API and merges results",
    async () => {
      const sample = await createSampleServer(0);
      try {
        const result = await runK6({
          plan: { ...plan, baseUrl: sample.url },
          runId: "e2e-run",
          k6Path: "k6",
        });
        expect(result.exitCode).toBe(0);
        expect(result.summary.overall.requests).toBeGreaterThan(10);
        expect(result.summary.groups["browse"]?.requests).toBeGreaterThan(0);
        expect(result.summary.groups["checkout"]?.requests).toBeGreaterThan(0);
        expect(result.summary.steps["create-order"]?.failures).toBe(0);
        expect(result.summary.steps["list-products"]?.requests).toBeGreaterThan(0);
        // Warm-up traffic is stored but excluded from summaries.
        const warmup = result.windows.filter((window) => window.phase === "warmup");
        expect(warmup.length).toBeGreaterThan(0);
        const warmupRequests = warmup.reduce((sum, window) => sum + window.overall.requests, 0);
        expect(warmupRequests).toBeGreaterThan(0);
        expect(result.summary.verdict.status).toBe("pass");
        expect(result.summary.overall.p95).not.toBeNull();
        expect(result.summary.overall.p95!).toBeLessThan(2000);
      } finally {
        await sample.close();
      }
    },
    90_000,
  );
});
