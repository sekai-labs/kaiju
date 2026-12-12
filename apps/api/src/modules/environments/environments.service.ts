import { decryptJson, decryptText, encryptJson } from "../../shared/crypto.js";
import { many, one } from "../../shared/db.js";
import { badRequest, notFound } from "../../shared/errors.js";
import type { AuthProfileConfig } from "@kaiju/schema";

export type AuthProfileOwnerType = "project" | "environment" | "plan";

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
  owner_type: "project" | "environment";
  owner_id: string | null;
  is_public: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface PlanAuthProfileRow {
  id: string;
  project_id: string;
  plan_id: string;
  name: string;
  config_encrypted: string;
  created_at: Date;
  updated_at: Date;
}

/** Normalized shape shared by project, environment and plan-owned profiles. */
export interface VisibleAuthProfileRow {
  id: string;
  project_id: string;
  name: string;
  config_encrypted: string;
  owner_type: AuthProfileOwnerType;
  owner_id: string | null;
  is_public: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface DatasetSnapshot {
  name: string;
  filename: string;
  content: string;
}

export interface EnvironmentAuthProfileSummary {
  id: string;
  name: string;
  shareGlobally: boolean;
  isDefault: boolean;
  updatedAt: string;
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
  /** Metadata for profiles owned by this environment. Config values are never included. */
  authProfiles: EnvironmentAuthProfileSummary[];
  timeout: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuthProfileDto {
  id: string;
  projectId: string;
  name: string;
  ownerType: AuthProfileOwnerType;
  ownerId: string | null;
  /** Project profiles are always shared. Environment profiles opt in explicitly. */
  shareGlobally: boolean;
  config: Record<string, unknown>;
  bodyRedacted: boolean;
  createdAt: string;
  updatedAt: string;
}

function planProfileRow(row: PlanAuthProfileRow): VisibleAuthProfileRow {
  return {
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    config_encrypted: row.config_encrypted,
    owner_type: "plan",
    owner_id: row.plan_id,
    is_public: false,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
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

export async function getPlanAuthProfileRow(
  projectId: string,
  planId: string,
  profileId: string,
): Promise<PlanAuthProfileRow> {
  const row = await one<PlanAuthProfileRow>(
    "select * from plan_auth_profiles where id = $1 and plan_id = $2 and project_id = $3",
    [profileId, planId, projectId],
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

export function environmentToDto(
  row: EnvironmentRow,
  ownedProfiles: AuthProfileRow[] = [],
): EnvironmentDto {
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
    authProfiles: ownedProfiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      shareGlobally: profile.is_public,
      isDefault: profile.id === row.auth_profile_id,
      updatedAt: profile.updated_at.toISOString(),
    })),
    timeout: row.timeout,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function authProfileToDto(row: VisibleAuthProfileRow): AuthProfileDto {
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
    ownerType: row.owner_type,
    ownerId: row.owner_id,
    shareGlobally: row.owner_type === "project" ? true : row.is_public,
    config: safeConfig,
    bodyRedacted,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function planAuthProfileToDto(row: PlanAuthProfileRow): AuthProfileDto {
  return authProfileToDto(planProfileRow(row));
}

/** True when an environment's default profile may reference this profile. */
export function isAuthProfileUsableByEnvironment(
  row: AuthProfileRow,
  environmentId: string | null | undefined,
): boolean {
  if (row.owner_type === "project") return true;
  if (row.owner_type !== "environment") return false;
  return row.is_public || (environmentId !== null && environmentId !== undefined && row.owner_id === environmentId);
}

/**
 * Auth profiles visible in a project for an optional environment/plan scope.
 *
 * Without a scope, only legacy project-wide profiles are returned; environment
 * profiles are never listed arbitrarily. Selecting an environment exposes that
 * environment's profiles plus globally shared environment profiles. Selecting a
 * plan adds its local profiles.
 *
 * Precedence when names collide: plan-local > selected environment > globally
 * shared environment > project. Only the highest-precedence row is returned for
 * a name so selectors always resolve unambiguously.
 */
export async function listVisibleAuthProfileRows(
  projectId: string,
  scope: { environmentId?: string | null; planId?: string | null } = {},
): Promise<VisibleAuthProfileRow[]> {
  const environmentId = scope.environmentId ?? null;
  const planId = scope.planId ?? null;
  const environmentRows = await many<AuthProfileRow>(
    `select * from auth_profiles
     where project_id = $1
       and (
         owner_type = 'project'
         or (
           $2::uuid is not null
           and owner_type = 'environment'
           and (is_public = true or owner_id = $2::uuid)
         )
       )
     order by
       case
         when owner_type = 'environment' and owner_id = $2::uuid then 0
         when owner_type = 'environment' and is_public then 1
         else 2
       end asc,
       name asc`,
    [projectId, environmentId],
  );
  const rows: VisibleAuthProfileRow[] = environmentRows;
  if (planId) {
    const planRows = await many<PlanAuthProfileRow>(
      "select * from plan_auth_profiles where project_id = $1 and plan_id = $2 order by name asc",
      [projectId, planId],
    );
    rows.unshift(...planRows.map(planProfileRow));
  }
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.name)) return false;
    seen.add(row.name);
    return true;
  });
}

export async function listEnvironmentAuthProfiles(
  projectId: string,
  environmentIds: string[],
): Promise<Map<string, AuthProfileRow[]>> {
  const grouped = new Map<string, AuthProfileRow[]>();
  if (environmentIds.length === 0) return grouped;
  const rows = await many<AuthProfileRow>(
    `select * from auth_profiles
     where project_id = $1 and owner_type = 'environment' and owner_id = any($2::uuid[])
     order by name asc`,
    [projectId, environmentIds],
  );
  for (const row of rows) {
    const owner = row.owner_id;
    if (!owner) continue;
    const list = grouped.get(owner) ?? [];
    list.push(row);
    grouped.set(owner, list);
  }
  return grouped;
}

/** Decrypt the named profiles visible to a run. First (highest precedence) name wins. */
async function resolveAuthProfileConfigs(
  projectId: string,
  environmentId: string | null | undefined,
  planId: string | null | undefined,
  names: Set<string>,
): Promise<Record<string, AuthProfileConfig>> {
  const rows = await listVisibleAuthProfileRows(projectId, { environmentId, planId });
  const profiles: Record<string, AuthProfileConfig> = {};
  for (const row of rows) {
    if (!names.has(row.name)) continue;
    profiles[row.name] = decryptJson<AuthProfileConfig>(row.config_encrypted, {} as AuthProfileConfig);
  }
  return profiles;
}

/**
 * Build the immutable environment snapshot a run executes against. Loads the
 * environment's default auth profile plus every profile named in the effective
 * plan. Names resolve against the selected environment, project-wide profiles,
 * globally shared environment profiles and profiles owned by this plan.
 */
export async function loadEnvSnapshot(
  projectId: string,
  environmentId: string | null | undefined,
  profileNames: string[] = [],
  planId: string | null | undefined = null,
): Promise<EnvSnapshot> {
  const requestedNames = new Set(profileNames.filter(Boolean));
  const authProfiles = await resolveAuthProfileConfigs(projectId, environmentId, planId, requestedNames);
  let defaultAuthProfile: string | null = null;
  let auth: AuthProfileConfig | null = null;
  let row: EnvironmentRow | null = null;

  if (environmentId) {
    row = await getEnvironmentRow(projectId, environmentId);
    if (row.auth_profile_id) {
      const profile = await getAuthProfileRow(projectId, row.auth_profile_id);
      if (!isAuthProfileUsableByEnvironment(profile, environmentId)) {
        throw badRequest("Environment auth profile is not accessible from this environment");
      }
      auth = decryptJson<AuthProfileConfig>(profile.config_encrypted, {} as AuthProfileConfig);
      if (!authProfiles[profile.name]) authProfiles[profile.name] = auth;
      defaultAuthProfile = profile.name;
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
