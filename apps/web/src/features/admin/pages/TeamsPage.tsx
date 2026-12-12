import { useState, type FormEvent } from "react";
import { api, errorMessage } from "../../../shared/api/client";
import type { ProjectMemberDto } from "../../../shared/api/types";
import { useAuth } from "../../../shared/auth/AuthContext";
import { DeleteModal } from "../../../shared/components/DeleteModal";
import { Icon } from "../../../shared/components/Icon";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  FormError,
  InlineNotice,
  Input,
  LoadingBlock,
  Panel,
  Select,
} from "../../../shared/components/ui";
import { useResource } from "../../../shared/hooks/useResource";
import { formatDateTime } from "../../../shared/lib/format";
import { ErrorState } from "../../../shared/components/ErrorState";
import { PageHeader } from "../../../shared/components/PageHeader";

type ProjectRole = "admin" | "member" | "viewer";

const ROLE_DESCRIPTIONS: Array<{
  role: ProjectRole;
  tone: "accent" | "info" | "neutral";
  summary: string;
}> = [
  {
    role: "admin",
    tone: "accent",
    summary:
      "Full project control: manage team members and RBAC roles, configure project settings, SSO providers, API tokens, environments, plans, campaigns, suites, and runs.",
  },
  {
    role: "member",
    tone: "info",
    summary:
      "Standard operator: create and edit plans, environments, data sheets, schedules, campaigns, and suites, and start or cancel load test runs.",
  },
  {
    role: "viewer",
    tone: "neutral",
    summary:
      "Read-only access: inspect runs, live telemetry, metrics, plans, campaigns, suites, and exports without modifying project resources.",
  },
];

export function TeamsPage() {
  const { user, project } = useAuth();
  const [memberEmail, setMemberEmail] = useState("");
  const [memberRole, setMemberRole] = useState<ProjectRole>("member");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [info, setInfo] = useState("");
  const [removingMember, setRemovingMember] = useState<ProjectMemberDto | null>(null);
  const [removeError, setRemoveError] = useState<unknown>(null);

  const members = useResource(
    (signal) => {
      if (!project?.id) return Promise.resolve({ items: [] as ProjectMemberDto[] });
      return api.listProjectMembers(project.id, signal);
    },
    [project?.id],
  );

  async function handleAddMember(event: FormEvent) {
    event.preventDefault();
    if (!project?.id || !memberEmail.trim()) return;
    setBusy(true);
    setActionError(null);
    setInfo("");
    try {
      await api.addProjectMember(project.id, {
        email: memberEmail.trim(),
        role: memberRole,
      });
      setMemberEmail("");
      setInfo("Member added to project team.");
      members.reload();
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(false);
    }
  }

  async function handleRoleChange(member: ProjectMemberDto, nextRole: ProjectRole) {
    if (!project?.id || member.role === nextRole) return;
    setBusy(true);
    setActionError(null);
    setInfo("");
    try {
      await api.updateProjectMember(project.id, member.userId, nextRole);
      setInfo(`Updated ${member.email} to ${nextRole}.`);
      members.reload();
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmRemove() {
    if (!project?.id || !removingMember) return;
    setBusy(true);
    setRemoveError(null);
    setActionError(null);
    setInfo("");
    try {
      await api.removeProjectMember(project.id, removingMember.userId);
      setInfo(`Removed ${removingMember.email} from ${project.name}.`);
      setRemovingMember(null);
      members.reload();
    } catch (err) {
      setRemoveError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow="Access control"
        title="Teams"
        description={`Manage project members and RBAC permissions for ${project?.name ?? "this project"}.`}
        meta={
          project && (
            <>
              <Badge tone="accent">{project.slug}</Badge>
              {members.data && <Badge tone="neutral">{members.data.items.length} members</Badge>}
            </>
          )
        }
      />

      {actionError !== null && (
        <FormError>
          <strong>Team update failed</strong>
          <p>{errorMessage(actionError)}</p>
        </FormError>
      )}

      {info && <InlineNotice tone="good">{info}</InlineNotice>}

      <div className="grid gap-4">
        <Panel
          title={`Project members · ${project?.name ?? "Project"}`}
          subtitle="Add an existing Kaiju user by email, adjust their RBAC role, or revoke project access."
        >
          {members.error !== null && <ErrorState error={members.error} onRetry={members.reload} />}

          <form
            className="mb-4 flex flex-wrap items-end gap-2 border-b border-[var(--line)] pb-4"
            onSubmit={handleAddMember}
          >
            <div className="min-w-[240px] flex-1">
              <Field label="User email" htmlFor="team-member-email">
                <Input
                  id="team-member-email"
                  type="email"
                  value={memberEmail}
                  onChange={(event) => setMemberEmail(event.target.value)}
                  placeholder="teammate@example.com"
                  required
                />
              </Field>
            </div>
            <div className="w-40">
              <Field label="RBAC role" htmlFor="team-member-role">
                <Select
                  id="team-member-role"
                  value={memberRole}
                  onChange={(event) => setMemberRole(event.target.value as ProjectRole)}
                >
                  <option value="admin">admin</option>
                  <option value="member">member</option>
                  <option value="viewer">viewer</option>
                </Select>
              </Field>
            </div>
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              disabled={!memberEmail.trim() || !project?.id}
              icon={<Icon name="plus" size={14} />}
            >
              Add member
            </Button>
          </form>

          {members.loading && !members.data ? (
            <LoadingBlock rows={4} compact />
          ) : !members.data || members.data.items.length === 0 ? (
            <EmptyState
              icon={<Icon name="users" size={24} />}
              title="No team members"
              description="Add an existing user by email above to grant them access to this project."
            />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Display name</th>
                    <th>RBAC role</th>
                    <th>Added</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {members.data.items.map((member) => {
                    const isSelf = member.userId === user?.id;
                    return (
                      <tr key={member.userId}>
                        <td className="mono">
                          <span>{member.email}</span>
                          {isSelf && (
                            <Badge tone="neutral" className="ml-2">
                              you
                            </Badge>
                          )}
                        </td>
                        <td>{member.displayName ?? "—"}</td>
                        <td>
                          <Select
                            value={member.role}
                            disabled={busy}
                            aria-label={`Role for ${member.email}`}
                            onChange={(event) =>
                              void handleRoleChange(member, event.target.value as ProjectRole)
                            }
                          >
                            <option value="admin">admin</option>
                            <option value="member">member</option>
                            <option value="viewer">viewer</option>
                          </Select>
                        </td>
                        <td className="muted mono">{formatDateTime(member.createdAt)}</td>
                        <td className="text-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy || isSelf}
                            title={isSelf ? "You cannot remove yourself from the active project" : "Remove member"}
                            icon={<Icon name="trash" size={13} />}
                            onClick={() => {
                              setRemoveError(null);
                              setRemovingMember(member);
                            }}
                          >
                            Remove
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel
          title="RBAC roles"
          subtitle="Permissions are scoped per project. Users can belong to multiple projects with different roles."
        >
          <div className="grid gap-3 md:grid-cols-3">
            {ROLE_DESCRIPTIONS.map((item) => (
              <div
                key={item.role}
                className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg-elev)] p-3"
              >
                <div className="mb-1.5 flex items-center gap-2">
                  <Badge tone={item.tone}>{item.role}</Badge>
                </div>
                <p className="text-xs leading-relaxed text-[var(--text-2)]">{item.summary}</p>
              </div>
            ))}
          </div>
        </Panel>
      </div>

      <DeleteModal
        open={removingMember !== null}
        title="Remove team member"
        description={
          removingMember
            ? `Remove ${removingMember.email} from ${project?.name ?? "this project"}? They will immediately lose access to this project.`
            : ""
        }
        confirmLabel="Remove member"
        busy={busy}
        error={removeError}
        onCancel={() => {
          setRemovingMember(null);
          setRemoveError(null);
        }}
        onConfirm={() => void handleConfirmRemove()}
      />
    </div>
  );
}
