import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlanSchema } from "@kaiju/schema";
import { runK6 } from "../src/run-local.js";

const plan = PlanSchema.parse({
  schemaVersion: 1,
  name: "runner-resilience-plan",
  timeout: "30s",
  requestTimeout: "1s",
  warmup: "0s",
  baseUrl: "http://localhost:4100",
  groups: [
    {
      id: "g1",
      name: "Group 1",
      executor: "constant-vus",
      vus: 1,
      duration: "5s",
      steps: [{ id: "s1", method: "GET", path: "/health" }],
    },
  ],
});

let testDir = "";

beforeAll(async () => {
  testDir = await mkdtemp(join(tmpdir(), "kaiju-runner-resilience-"));
});

afterAll(async () => {
  if (testDir) await rm(testDir, { recursive: true, force: true }).catch(() => {});
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("runK6 process-group kill & stdio guard", () => {
  it("kills the entire process group with SIGKILL when SIGTERM is ignored", async () => {
    const fakeK6 = join(testDir, "k6-pg-hang");
    const pidFile = join(testDir, "grandchild.pid");
    await writeFile(
      fakeK6,
      `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
process.on("SIGTERM", () => {});
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
  stdio: "inherit",
});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    await chmod(fakeK6, 0o755);

    const controller = new AbortController();
    let parentPid: number | undefined;
    let done = false;

    const waitForPidFile = (async () => {
      const deadline = Date.now() + 5_000;
      while (!done && Date.now() < deadline) {
        try {
          const content = await readFile(pidFile, "utf8");
          if (Number(content.trim()) > 0) {
            controller.abort();
            return;
          }
        } catch {
          // pidFile not yet written
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (!done) {
        controller.abort();
      }
    })();

    const started = Date.now();
    const result = await runK6({
      plan,
      k6Path: fakeK6,
      signal: controller.signal,
      killGraceMs: 80,
      closeFallbackMs: 120,
      onProcess: (pid) => {
        parentPid = pid;
      },
    }).finally(() => {
      done = true;
    });
    await waitForPidFile;

    expect(Date.now() - started).toBeLessThan(3_000);
    expect(result.exitCode).not.toBe(0);
    expect(parentPid).toBeDefined();
    expect(isPidAlive(parentPid!)).toBe(false);

    const grandchildPid = Number(await readFile(pidFile, "utf8"));
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(grandchildPid)).toBe(false);
  });

  it("resolves via stdio fallback when a detached grandchild holds stdout open", async () => {
    const fakeK6 = join(testDir, "k6-leaked-stdio");
    const pidFile = join(testDir, "detached.pid");
    await writeFile(
      fakeK6,
      `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 4000);"], {
  detached: true,
  stdio: ["ignore", "inherit", "inherit"],
});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
grandchild.unref();
console.log("parent exiting while grandchild keeps stdout open");
process.exit(0);
`,
      { mode: 0o755 },
    );
    await chmod(fakeK6, 0o755);

    const started = Date.now();
    const result = await runK6({
      plan,
      k6Path: fakeK6,
      killGraceMs: 80,
      closeFallbackMs: 120,
    });
    const elapsed = Date.now() - started;

    const grandchildPid = Number(await readFile(pidFile, "utf8").catch(() => "0"));
    if (grandchildPid > 0) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // already exited
      }
    }

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("parent exiting while grandchild keeps stdout open");
    expect(elapsed).toBeLessThan(2_000);
  });

  it("reports POSIX exit code and signal diagnostics when k6 is killed by SIGKILL", async () => {
    const fakeK6 = join(testDir, "k6-sigkill");
    await writeFile(
      fakeK6,
      `#!/usr/bin/env node
process.kill(process.pid, "SIGKILL");
`,
      { mode: 0o755 },
    );
    await chmod(fakeK6, 0o755);

    const logged: Array<{ line: string; stream: "stdout" | "stderr" }> = [];
    const result = await runK6({
      plan,
      k6Path: fakeK6,
      onLog: (line, stream) => logged.push({ line, stream }),
    });

    expect(result.signal).toBe("SIGKILL");
    expect(result.exitCode).toBe(137);
    expect(result.stderr).toContain("k6 terminated by signal SIGKILL (exit code 137)");
    expect(logged).toContainEqual({
      line: "k6 terminated by signal SIGKILL (exit code 137)",
      stream: "stderr",
    });
  });
});
