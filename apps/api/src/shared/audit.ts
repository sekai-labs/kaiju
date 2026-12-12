import { query } from "./db.js";

export interface AuditEntry {
  projectId: string;
  userId?: string | null;
  agentId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  detail?: unknown;
  ip?: string | null;
}

/** Append-only audit trail. Never put secrets in `detail`. */
export async function audit(entry: AuditEntry): Promise<void> {
  await query(
    `insert into audit_log (project_id, user_id, agent_id, action, target_type, target_id, detail, ip)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      entry.projectId,
      entry.userId ?? null,
      entry.agentId ?? null,
      entry.action,
      entry.targetType ?? null,
      entry.targetId ?? null,
      JSON.stringify(entry.detail ?? {}),
      entry.ip ?? null,
    ],
  ).catch(() => {
    // Auditing must never break the request path.
  });
}
