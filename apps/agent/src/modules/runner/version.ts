import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const cache = new Map<string, string | null>();

/**
 * Detect the installed k6 version (`k6 version`). Returns null when k6 is not
 * available; never throws.
 */
export async function detectK6Version(k6Path?: string): Promise<string | null> {
  const executable = k6Path || process.env.KAIJU_K6_PATH || "k6";
  if (cache.has(executable)) return cache.get(executable) ?? null;
  let version: string | null = null;
  try {
    const { stdout, stderr } = await execFileAsync(executable, ["version"], {
      timeout: 5_000,
      windowsHide: true,
    });
    const match = /k6\s+v?([0-9]+\.[0-9]+\.[0-9]+[^\s)]*)/i.exec(`${stdout}\n${stderr}`);
    version = match?.[1] ?? null;
  } catch {
    version = null;
  }
  cache.set(executable, version);
  return version;
}
