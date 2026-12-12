import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { PlanSchema } from "@kaiju/schema";
import { removeRunFiles, writeRunFiles } from "../src/modules/runner/files.js";
import type { RunWorkPayload } from "../src/shared/types.js";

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
      vus: 2,
      duration: "1s",
      steps: [{ id: "list", method: "GET", path: "/products" }],
    },
  ],
});

function work(): RunWorkPayload {
  return {
    run: { id: "11111111-1111-4111-8111-111111111111" },
    plan,
    env: {
      baseUrl: "http://localhost:4100",
      variables: { apiVersion: "v1" },
      secrets: { apiKey: "super-secret-value" },
      auth: null,
      datasets: [
        { name: "orders", filename: "orders.csv", content: "quantity\n1\n2\n" },
        { name: "evil", filename: "../evil name.csv", content: "x\n3\n" },
      ],
    },
    requestTimeoutMs: 1000,
    timeoutSeconds: 5,
    warmupSeconds: 0,
  };
}

describe("writeRunFiles", () => {
  it("writes plan, env and datasets into a temp directory", async () => {
    const files = await writeRunFiles(work());
    try {
      expect(files.tempDir).toContain("kaiju-agent-");
      expect(files.planPath).toBe(join(files.tempDir, "plan.json"));
      expect(files.envPath).toBe(join(files.tempDir, "env.json"));

      const writtenPlan = JSON.parse(await readFile(files.planPath, "utf8"));
      expect(writtenPlan.name).toBe("agent-test-plan");

      const writtenEnv = JSON.parse(await readFile(files.envPath, "utf8"));
      expect(writtenEnv.baseUrl).toBe("http://localhost:4100");
      expect(writtenEnv.secrets).toEqual({ apiKey: "super-secret-value" });

      expect(files.datasets).toHaveLength(2);
      for (const dataset of files.datasets) {
        expect(dirname(dataset.path)).toBe(files.tempDir);
      }
      const orders = files.datasets[0]!;
      expect(orders.name).toBe("orders");
      expect(basename(orders.path)).toBe("orders.csv");
      expect(await readFile(orders.path, "utf8")).toBe("quantity\n1\n2\n");

      const evil = files.datasets[1]!;
      expect(basename(evil.path)).toBe("evil_name.csv");
      expect(await readFile(evil.path, "utf8")).toBe("x\n3\n");

      const envStat = await stat(files.envPath);
      expect(envStat.mode & 0o777).toBe(0o600);
    } finally {
      await removeRunFiles(files.tempDir);
    }
    await expect(stat(files.tempDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses unique dataset filenames", async () => {
    const payload = work();
    payload.env.datasets = [
      { name: "a", filename: "same.csv", content: "a\n" },
      { name: "b", filename: "same.csv", content: "b\n" },
    ];
    const files = await writeRunFiles(payload);
    try {
      const names = files.datasets.map((dataset) => basename(dataset.path));
      expect(new Set(names).size).toBe(2);
      expect(await readFile(files.datasets[1]!.path, "utf8")).toBe("b\n");
    } finally {
      await removeRunFiles(files.tempDir);
    }
  });
});
