import { decryptJson, decryptText, encryptJson } from "../crypto.js";
import { many, one } from "../db.js";
import { notFound } from "../errors.js";
import type { AuthProfileConfig } from "@kaiju/schema";

export interface EnvironmentRow {
  id: string;
  project_id: string;
  name: string;
  base_url: string;
  variables: Record<string, string>;
  secrets_encrypted: string;
  datasets_encrypted: string;
  allowed_hosts: string[];
  auth_profile_id: string | null;
  timeout: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface AuthProfileRow {
  id: string;
  project_id: string;
  name: string;
  config_encrypted: string;
  created_at: Date;
  updated_at: Date;
}

export interface DatasetSnapshot {
  name: string;
  filename: string;
  content: string;
}

export interface EnvSnapshot {
  baseUrl: string;
  variables: Record<string, string>;
  secrets: Record<string, string>;
  /** Default auth profile config, kept for backward compatibility. */
  auth: AuthProfileConfig | null;
  /** Named auth profiles available to a run, keyed by profile name. */
  authProfiles: Record<string, AuthProfileConfig>;
  /** Name of the environment's default auth profile, if any. */
  defaultAuthProfile: string | null;
  datasets: DatasetSnapshot[];
}

export interface EnvironmentDto {
  id: string;
  projectId: string;
  name: string;
  baseUrl: string;
  variables: Record<string, string>;
  secretKeys: string[];
  datasets: Array<{ name: string; filename: string; bytes: number }>;
  allowedHosts: string[];
  authProfileId: string | null;
  timeout: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function getEnvironmentRow(projectId: string, environmentId: string): Promise<EnvironmentRow> {
  const row = await one<EnvironmentRow>(
    "select * from environments where id = $1 and project_id = $2",
    [environmentId, projectId],
  );
  if (!row) throw notFound("Environment not found");
  return row;
}

export async function getAuthProfileRow(projectId: string, profileId: string): Promise<AuthProfileRow> {
  const row = await one<AuthProfileRow>(
    "select * from auth_profiles where id = $1 and project_id = $2",
    [profileId, projectId],
  );
  if (!row) throw notFound("Auth profile not found");
  return row;
}

export function decryptSecrets(row: EnvironmentRow): Record<string, string> {
  return decryptJson<Record<string, string>>(row.secrets_encrypted, {});
}

export function decryptDatasets(row: EnvironmentRow): DatasetSnapshot[] {
  return decryptJson<DatasetSnapshot[]>(row.datasets_encrypted, []);
}

export function environmentToDto(row: EnvironmentRow): EnvironmentDto {
  const secrets = decryptSecrets(row);
  const datasets = decryptDatasets(row);
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    baseUrl: row.base_url,
    variables: row.variables ?? {},
    secretKeys: Object.keys(secrets),
    datasets: datasets.map((dataset) => ({
      name: dataset.name,
      filename: dataset.filename,
      bytes: Buffer.byteLength(dataset.content, "utf8"),
    })),
    allowedHosts: row.allowed_hosts ?? [],
    authProfileId: row.auth_profile_id,
    timeout: row.timeout,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function authProfileToDto(row: AuthProfileRow): {
  id: string;
  projectId: string;
  name: string;
  config: Record<string, unknown>;
  bodyRedacted: boolean;
  createdAt: string;
  updatedAt: string;
} {
  const config = decryptJson<Record<string, unknown>>(row.config_encrypted, {});
  const login = (config.login as Record<string, unknown> | undefined) ?? {};
  const bodyRedacted = login.body !== undefined && login.body !== null;
  const safeConfig = {
    ...config,
    login: { ...login, body: undefined },
  };
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    config: safeConfig,
    bodyRedacted,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Build the immutable environment snapshot a run executes against. Loads the
 * environment's default auth profile plus every project profile named in the
 * plan (steps, referenced blocks, setup and teardown).
 */
export async function loadEnvSnapshot(
  projectId: string,
  environmentId: string | null | undefined,
  profileNames: string[] = [],
): Promise<EnvSnapshot> {
  const authProfiles: Record<string, AuthProfileConfig> = {};
  let defaultAuthProfile: string | null = null;
  let auth: AuthProfileConfig | null = null;
  let row: EnvironmentRow | null = null;
  if (environmentId) {
    row = await getEnvironmentRow(projectId, environmentId);
    if (row.auth_profile_id) {
      const profile = await getAuthProfileRow(projectId, row.auth_profile_id);
      auth = decryptJson<AuthProfileConfig>(profile.config_encrypted, {} as AuthProfileConfig);
      authProfiles[profile.name] = auth;
      defaultAuthProfile = profile.name;
    }
  }

  const requested = Array.from(new Set(profileNames.filter((name) => name && name !== defaultAuthProfile)));
  if (requested.length > 0) {
    const profiles = await many<AuthProfileRow>(
      "select * from auth_profiles where project_id = $1 and name = any($2::text[])",
      [projectId, requested],
    );
    for (const profile of profiles) {
      authProfiles[profile.name] = decryptJson<AuthProfileConfig>(
        profile.config_encrypted,
        {} as AuthProfileConfig,
      );
    }
  }

  if (!row) {
    return { baseUrl: "", variables: {}, secrets: {}, auth, authProfiles, defaultAuthProfile, datasets: [] };
  }
  return {
    baseUrl: row.base_url,
    variables: row.variables ?? {},
    secrets: decryptSecrets(row),
    auth,
    authProfiles,
    defaultAuthProfile,
    datasets: decryptDatasets(row),
  };
}

export function encryptEnvironmentFields(input: {
  secrets?: Record<string, string>;
  datasets?: DatasetSnapshot[];
}): { secretsEncrypted: string; datasetsEncrypted: string } {
  return {
    secretsEncrypted: encryptJson(input.secrets ?? {}),
    datasetsEncrypted: encryptJson(input.datasets ?? []),
  };
}

export function decryptAuthConfig(row: AuthProfileRow): AuthProfileConfig {
  const encrypted = row.config_encrypted;
  const decrypted = decryptText(encrypted);
  return JSON.parse(decrypted) as AuthProfileConfig;
}
