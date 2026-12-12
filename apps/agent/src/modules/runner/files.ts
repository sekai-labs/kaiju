import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatasetFile } from "@kaiju/runner";
import type { RunWorkPayload } from "../../shared/types.js";

export interface RunFiles {
  tempDir: string;
  planPath: string;
  envPath: string;
  datasets: DatasetFile[];
}

function safeFilename(candidate: string | undefined, fallback: string): string {
  const raw = (candidate ?? "").trim();
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+/, "")
    .slice(0, 120);
  const base = cleaned.length > 0 ? cleaned : fallback;
  return base.toLowerCase().endsWith(".csv") ? base : `${base}.csv`;
}

/**
 * Materialize a claimed run locally: plan.json, env.json (mode 0600) and one
 * CSV file per environment dataset. Returns absolute paths for runK6.
 */
export async function writeRunFiles(
  work: RunWorkPayload,
  options: { rootDir?: string } = {},
): Promise<RunFiles> {
  const tempDir = await mkdtemp(join(options.rootDir ?? tmpdir(), "kaiju-agent-"));
  const planPath = join(tempDir, "plan.json");
  const envPath = join(tempDir, "env.json");

  await writeFile(planPath, JSON.stringify(work.plan, null, 2), "utf8");
  const env = work.env ?? {
    baseUrl: "",
    variables: {},
    secrets: {},
    auth: null,
    authProfiles: {},
    defaultAuthProfile: null,
    datasets: [],
  };
  await writeFile(
    envPath,
    JSON.stringify(
      {
        baseUrl: env.baseUrl,
        variables: env.variables,
        secrets: env.secrets,
        auth: env.auth ?? null,
        authProfiles: env.authProfiles ?? {},
        defaultAuthProfile: env.defaultAuthProfile ?? null,
      },
      null,
      2,
    ),
    { encoding: "utf8", mode: 0o600 },
  );

  const datasets: DatasetFile[] = [];
  const used = new Set<string>();
  const entries = env.datasets ?? [];
  for (let index = 0; index < entries.length; index += 1) {
    const dataset = entries[index]!;
    let filename = safeFilename(dataset.filename, `${dataset.name || `dataset-${index + 1}`}.csv`);
    if (used.has(filename)) {
      filename = filename.replace(/\.csv$/i, `-${index + 1}.csv`);
    }
    used.add(filename);
    const path = join(tempDir, filename);
    await writeFile(path, dataset.content ?? "", "utf8");
    datasets.push({ name: dataset.name, path });
  }

  return { tempDir, planPath, envPath, datasets };
}

export async function removeRunFiles(tempDir: string): Promise<void> {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}
