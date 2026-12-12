import { useEffect, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { api, errorMessage } from "../../../shared/api/client";
import type {
  AdminUserDto,
  AuthProviderDto,
  AuthProviderInput,
  AuthProviderType,
  DefaultRole,
} from "../../../shared/api/types";
import { useAuth } from "../../../shared/auth/AuthContext";
import { useResource } from "../../../shared/hooks/useResource";
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  Field,
  FormError,
  InlineNotice,
  Input,
  LoadingBlock,
  Modal,
  Panel,
  Select,
} from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { Pagination, useDebouncedValue, usePagination } from "../../../shared/components/Pagination";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";
import { classNames, formatDateTime, formatInt } from "../../../shared/lib/format";

type AdminSection = "overview" | "users" | "team" | "sso" | "config";

const SECTIONS: Array<{ id: AdminSection; label: string; icon: "grid" | "agents" | "shield" | "settings" }> = [
  { id: "overview", label: "Overview", icon: "grid" },
  { id: "users", label: "Users", icon: "agents" },
  { id: "team", label: "Team", icon: "agents" },
  { id: "sso", label: "Single sign-on", icon: "shield" },
  { id: "config", label: "Root config", icon: "settings" },
];

function isAdminSection(value: string | null): value is AdminSection {
  return value === "overview" || value === "users" || value === "team" || value === "sso" || value === "config";
}

export function AdminPage() {
  const { user, project } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get("section");
  const section: AdminSection = isAdminSection(requested) ? requested : "overview";
  const setSection = (next: AdminSection) => {
    const params = new URLSearchParams(searchParams);
    if (next === "overview") params.delete("section");
    else params.set("section", next);
    setSearchParams(params, { replace: true });
  };
  const [userQuery, setUserQuery] = useState("");
  const debouncedUserQuery = useDebouncedValue(userQuery);
  const userPager = usePagination(debouncedUserQuery);
  const overview = useResource((signal) => api.getAdminOverview(signal), []);
  const users = useResource(
    (signal) =>
      api.listAdminUsersPage(
        { q: debouncedUserQuery.trim() || undefined, limit: userPager.limit, offset: userPager.offset },
        signal,
      ),
    [debouncedUserQuery, userPager.limit, userPager.offset],
  );
  const providers = useResource((signal) => api.listAuthProviders(signal), []);
  const settings = useResource((signal) => api.getSettings(signal), []);
  const systemSettings = useResource((signal) => api.getAdminSystem(signal), []);
  const teamMembers = useResource(
    (signal) => (project?.id ? api.listProjectMembers(project.id, signal) : Promise.resolve({ items: [] })),
    [project?.id],
  );
  const [memberEmail, setMemberEmail] = useState("");
  const [memberRole, setMemberRole] = useState<"admin" | "member" | "viewer">("member");
  const [teamBusy, setTeamBusy] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [authType, setAuthType] = useState<"password" | "sso">("sso");
  const [password, setPassword] = useState("");
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const [externalSubject, setExternalSubject] = useState("");
  const [role, setRole] = useState<"admin" | "member" | "viewer">("member");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [info, setInfo] = useState("");

  const [providerOpen, setProviderOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<AuthProviderDto | null>(null);
  const [providerName, setProviderName] = useState("");
  const [providerType, setProviderType] = useState<AuthProviderType>("google");
  const [providerIssuer, setProviderIssuer] = useState("");
  const [providerClientId, setProviderClientId] = useState("");
  const [providerSecret, setProviderSecret] = useState("");
  const [providerScopes, setProviderScopes] = useState("openid email profile");
  const [providerEnabled, setProviderEnabled] = useState(true);
  const [providerAutoCreate, setProviderAutoCreate] = useState(false);
  const [providerDefaultRole, setProviderDefaultRole] = useState<DefaultRole>("member");
  const [savingProvider, setSavingProvider] = useState(false);
  const [providerError, setProviderError] = useState<unknown>(null);

  const [killSwitch, setKillSwitch] = useState(false);
  const [approvalThreshold, setApprovalThreshold] = useState(100);
  const [allowlistEnforced, setAllowlistEnforced] = useState(true);
  const [projectName, setProjectName] = useState("");
  const [maxVus, setMaxVus] = useState(500);
  const [maxDuration, setMaxDuration] = useState(3600);
  const [maxRate, setMaxRate] = useState(1000);
  const [allowRegistration, setAllowRegistration] = useState(false);

  useEffect(() => {
    if (!systemSettings.data) return;
    setAllowRegistration(systemSettings.data.allowRegistration);
  }, [systemSettings.data]);

  useEffect(() => {
    if (!settings.data) return;
    setKillSwitch(settings.data.killSwitch);
    setApprovalThreshold(settings.data.approvalVuThreshold);
    setAllowlistEnforced(settings.data.allowlistEnforced);
    setMaxVus(settings.data.project.maxVus);
    setMaxDuration(settings.data.project.maxDurationSeconds);
    setMaxRate(settings.data.project.maxRatePerSecond);
  }, [settings.data]);

  useEffect(() => {
    if (project?.name) setProjectName(project.name);
  }, [project?.name]);

  useEffect(() => {
    const items = providers.data?.items ?? [];
    if (items.length > 0 && !items.some((p) => p.id === selectedProviderId)) {
      setSelectedProviderId(items[0].id);
    } else if (items.length === 0) {
      setSelectedProviderId("");
    }
  }, [providers.data, selectedProviderId]);

  if (user?.role !== "admin") return <Navigate to="/runs" replace />;

  function openCreateUserModal() {
    const hasProviders = (providers.data?.items.length ?? 0) > 0;
    setAuthType(hasProviders ? "sso" : "password");
    setEmail("");
    setDisplayName("");
    setPassword("");
    setExternalSubject("");
    setRole("member");
    setActionError(null);
    setCreateOpen(true);
  }

  async function createUser() {
    setBusy(true);
    setActionError(null);
    try {
      await api.createAdminUser({
        email: email.trim(),
        displayName: displayName.trim(),
        authType,
        password: authType === "password" ? password : undefined,
        providerId: authType === "sso" ? selectedProviderId : undefined,
        subject: authType === "sso" && externalSubject.trim() ? externalSubject.trim() : undefined,
        role,
      });
      setCreateOpen(false);
      setEmail("");
      setDisplayName("");
      setPassword("");
      setExternalSubject("");
      setRole("member");
      setInfo("User created.");
      users.reload();
      overview.reload();
    } catch (cause) {
      setActionError(cause);
    } finally {
      setBusy(false);
    }
  }

  async function updateRole(target: AdminUserDto, nextRole: "admin" | "member" | "viewer") {
    setBusy(true);
    setActionError(null);
    try {
      await api.updateAdminUser(target.id, { role: nextRole });
      setInfo(`${target.email} is now ${nextRole}.`);
      users.reload();
    } catch (cause) {
      setActionError(cause);
      users.reload();
    } finally {
      setBusy(false);
    }
  }

  async function deleteUser(target: AdminUserDto) {
    if (!window.confirm(`Delete ${target.email}? Their sessions and tokens stop working immediately.`)) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.deleteAdminUser(target.id);
      setInfo(`${target.email} deleted.`);
      const remainingOnPage = (users.data?.items.length ?? 0) - 1;
      if (remainingOnPage === 0 && userPager.offset > 0) {
        userPager.setOffset(Math.max(0, userPager.offset - userPager.limit));
      } else {
        users.reload();
      }
      overview.reload();
    } catch (cause) {
      setActionError(cause);
    } finally {
      setBusy(false);
    }
  }

  async function deleteProvider(provider: AuthProviderDto) {
    if (!window.confirm(`Delete the ${provider.name} identity provider? Users will no longer sign in through it.`)) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.deleteAuthProvider(provider.id);
      setInfo(`${provider.name} deleted.`);
      providers.reload();
      overview.reload();
    } catch (cause) {
      setActionError(cause);
    } finally {
      setBusy(false);
    }
  }

  async function saveConfig() {
    setBusy(true);
    setActionError(null);
    setInfo("");
    try {
      await api.updateSettings({ killSwitch, approvalVuThreshold: approvalThreshold, allowlistEnforced });
      await api.updateProject({
        name: projectName.trim() || undefined,
        maxVus,
        maxDurationSeconds: maxDuration,
        maxRatePerSecond: maxRate,
      });
      await api.updateAdminSystem({ allowRegistration });
      setInfo("Root configuration saved.");
      settings.reload();
      systemSettings.reload();
      overview.reload();
    } catch (cause) {
      setActionError(cause);
    } finally {
      setBusy(false);
    }
  }

  function resetProviderForm(type: AuthProviderType = "google") {
    setEditingProvider(null);
    setProviderName("");
    setProviderType(type);
    setProviderIssuer("");
    setProviderClientId("");
    setProviderSecret("");
    setProviderScopes(type === "github" ? "read:user user:email" : "openid email profile");
    setProviderEnabled(true);
    setProviderAutoCreate(false);
    setProviderDefaultRole("member");
    setProviderError(null);
  }

  function startNewProvider() {
    resetProviderForm();
    setProviderOpen(true);
  }

  function startEditProvider(provider: AuthProviderDto) {
    setEditingProvider(provider);
    setProviderName(provider.name);
    setProviderType(provider.type);
    setProviderIssuer(provider.issuer ?? "");
    setProviderClientId(provider.clientId);
    setProviderSecret("");
    setProviderScopes(provider.scopes.join(" "));
    setProviderEnabled(provider.enabled);
    setProviderAutoCreate(provider.autoCreateUsers);
    setProviderDefaultRole(provider.defaultRole);
    setProviderError(null);
    setProviderOpen(true);
  }

  function changeProviderType(type: AuthProviderType) {
    setProviderType(type);
    setProviderIssuer("");
    setProviderScopes(type === "github" ? "read:user user:email" : "openid email profile");
  }

  async function saveProvider() {
    setSavingProvider(true);
    setProviderError(null);
    const body: AuthProviderInput = {
      name: providerName.trim(),
      type: providerType,
      issuer: providerType === "oidc" ? providerIssuer.trim() : null,
      clientId: providerClientId.trim(),
      scopes: providerScopes.split(/[\s,]+/).map((scope) => scope.trim()).filter(Boolean),
      enabled: providerEnabled,
      autoCreateUsers: providerAutoCreate,
      defaultRole: providerDefaultRole,
    };
    if (providerSecret) body.clientSecret = providerSecret;
    try {
      if (editingProvider) {
        await api.updateAuthProvider(editingProvider.id, body);
        setInfo(`Updated ${body.name}.`);
      } else {
        await api.createAuthProvider(body);
        setInfo(`Added ${body.name}.`);
      }
      setProviderOpen(false);
      resetProviderForm();
      providers.reload();
      overview.reload();
    } catch (cause) {
      setProviderError(cause);
    } finally {
      setSavingProvider(false);
    }
  }

  const configuredProviders = providers.data?.items ?? [];
  const canCreateUser =
    Boolean(email.trim()) &&
    Boolean(displayName.trim()) &&
    (authType === "password" ? password.length >= 8 : Boolean(selectedProviderId));

  return (
    <div className="page">
      <PageHeader
        title="Administration"
        description="Manage project users, identity providers, and the global guardrails that apply to every plan and run."
        actions={
          <Link to="/settings?section=audit" className="btn btn-default btn-md" style={{ textDecoration: "none" }}>
            <Icon name="clock" size={14} />
            <span>Audit log</span>
          </Link>
        }
      />

      <div className="grid items-start gap-4 lg:grid-cols-[220px_minmax(0,1fr)]">
        <nav
          aria-label="Admin sections"
          className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--bg-elev)] p-2 lg:sticky lg:top-[calc(var(--topbar-h)+12px)]"
        >
          <div className="px-2 pb-1 pt-1 text-sm font-semibold text-[var(--text)]">Administration</div>
          <p className="px-2 pb-1 pt-2 font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--text-3)]">
            Workspace root
          </p>
          <ul className="space-y-0.5">
            {SECTIONS.map((item) => {
              const active = section === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => setSection(item.id)}
                    aria-current={active ? "page" : undefined}
                    className={classNames(
                      "flex w-full cursor-pointer items-center gap-2.5 rounded-[var(--radius)] border-0 px-2.5 py-2 text-left text-[12.5px] transition-colors",
                      active
                        ? "bg-[var(--surface-3)] text-[var(--text)] shadow-[inset_2px_0_0_var(--accent)]"
                        : "bg-transparent text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]",
                    )}
                  >
                    <Icon name={item.icon} size={15} />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="min-w-0 space-y-3">
          {actionError !== null && (
            <FormError>
              <p>{errorMessage(actionError)}</p>
            </FormError>
          )}
          {info && <InlineNotice tone="good">{info}</InlineNotice>}

          {section === "overview" && (
            <div className="space-y-4">
              {overview.error !== null && <ErrorState error={overview.error} onRetry={overview.reload} />}
              <div className="admin-metrics-grid" role="region" aria-label="Workspace overview metrics">
                {(
                  [
                    {
                      label: "Users",
                      value: overview.data?.users,
                      sub: "Project accounts",
                      icon: "agents" as const,
                      tone: "accent" as const,
                      onClick: () => setSection("users"),
                    },
                    {
                      label: "SSO providers",
                      value: overview.data?.providers,
                      sub: "Configured OAuth / OIDC",
                      icon: "shield" as const,
                      tone: (overview.data?.providers ?? 0) > 0 ? ("cyan" as const) : ("neutral" as const),
                      onClick: () => setSection("sso"),
                    },
                    {
                      label: "Plans",
                      value: overview.data?.plans,
                      sub: "Load test plans",
                      icon: "plans" as const,
                      tone: "neutral" as const,
                      to: "/plans",
                    },
                    {
                      label: "Runs",
                      value: overview.data?.runs,
                      sub: "Executed runs",
                      icon: "runs" as const,
                      tone: "neutral" as const,
                      to: "/runs",
                    },
                    {
                      label: "Agents online",
                      value: overview.data?.agentsOnline,
                      sub: "Connected workers",
                      icon: "grid" as const,
                      tone:
                        overview.loading && !overview.data
                          ? ("neutral" as const)
                          : (overview.data?.agentsOnline ?? 0) > 0
                            ? ("good" as const)
                            : ("warn" as const),
                      to: "/agents",
                    },
                  ] as const
                ).map((card) => {
                  const toneClass = card.tone !== "neutral" ? `admin-metric-${card.tone}` : "";
                  const content = (
                    <>
                      <div className="admin-metric-head">
                        <span className="admin-metric-label">{card.label}</span>
                        <span className="admin-metric-icon" aria-hidden="true">
                          <Icon name={card.icon} size={13} />
                        </span>
                      </div>
                      <div className="admin-metric-value">
                        {overview.loading && !overview.data ? "—" : formatInt(card.value ?? 0)}
                      </div>
                      <div className="admin-metric-foot">
                        <span className="admin-metric-sub">{card.sub}</span>
                        <Icon name="chevronRight" size={12} className="admin-metric-arrow" aria-hidden="true" />
                      </div>
                    </>
                  );
                  return "to" in card && card.to ? (
                    <Link key={card.label} to={card.to} className={classNames("admin-metric-card", toneClass)}>
                      {content}
                    </Link>
                  ) : (
                    <button
                      key={card.label}
                      type="button"
                      onClick={card.onClick}
                      className={classNames("admin-metric-card", toneClass)}
                    >
                      {content}
                    </button>
                  );
                })}
              </div>

              <Panel
                title="Guardrails & project caps"
                subtitle="Active runtime limits enforced across every plan, suite, and campaign."
                actions={
                  <Button size="sm" variant="ghost" icon={<Icon name="settings" size={14} />} onClick={() => setSection("config")}>
                    Configure
                  </Button>
                }
              >
                {settings.loading && !settings.data ? (
                  <LoadingBlock rows={2} compact />
                ) : settings.data ? (
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
                    <div className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg-elev)] px-3 py-2.5">
                      <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--text-3)]">Kill switch</div>
                      <div className="mt-1.5 flex items-center gap-2">
                        <Badge tone={settings.data.killSwitch ? "bad" : "good"}>
                          {settings.data.killSwitch ? "Armed (blocking runs)" : "Disarmed"}
                        </Badge>
                      </div>
                    </div>
                    <div className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg-elev)] px-3 py-2.5">
                      <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--text-3)]">Target allowlist</div>
                      <div className="mt-1.5 flex items-center gap-2">
                        <Badge tone={settings.data.allowlistEnforced ? "good" : "warn"}>
                          {settings.data.allowlistEnforced ? "Enforced" : "Open"}
                        </Badge>
                      </div>
                    </div>
                    <div className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg-elev)] px-3 py-2.5">
                      <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--text-3)]">Approval threshold</div>
                      <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-[var(--text)]">
                        {formatInt(settings.data.approvalVuThreshold)} VUs
                      </div>
                    </div>
                    <div className="rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg-elev)] px-3 py-2.5">
                      <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--text-3)]">Project caps</div>
                      <div className="mt-1 font-mono text-xs tabular-nums text-[var(--text-2)]">
                        {formatInt(settings.data.project.maxVus)} VUs · {formatInt(settings.data.project.maxDurationSeconds)}s · {formatInt(settings.data.project.maxRatePerSecond)}/s
                      </div>
                    </div>
                  </div>
                ) : null}
              </Panel>
            </div>
          )}

          {section === "users" && (
            <Panel
              title="Project users"
              subtitle="Roles apply immediately. The API re-reads the user record on every request, so demotions and deletions invalidate existing sessions."
              actions={
                <Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} onClick={openCreateUserModal}>
                  Add user
                </Button>
              }
            >
              {users.error !== null && <ErrorState error={users.error} onRetry={users.reload} />}
              <div className="table-toolbar mb-3">
                <Input
                  value={userQuery}
                  onChange={(event) => setUserQuery(event.target.value)}
                  placeholder="Search users by email or name…"
                  aria-label="Search users"
                />
              </div>
              {users.loading && !users.data ? (
                <LoadingBlock rows={5} compact />
              ) : users.data && users.data.items.length === 0 ? (
                <EmptyState
                  icon={<Icon name="agents" size={24} />}
                  title={debouncedUserQuery.trim() ? "No users match" : "No users yet"}
                  description={
                    debouncedUserQuery.trim()
                      ? `No users match “${debouncedUserQuery.trim()}”. Try a different email or name.`
                      : "Add the first project user to get started."
                  }
                />
              ) : (
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>User</th>
                        <th>Auth</th>
                        <th>2FA</th>
                        <th>Role</th>
                        <th>Created</th>
                        <th>Last login</th>
                        <th className="num">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {users.data?.items.map((item) => {
                        const self = item.id === user.id;
                        const providerLabel =
                          item.providers && item.providers.length > 0
                            ? item.providers.map((p) => p.name).join(", ")
                            : item.authType === "sso"
                              ? "SSO"
                              : "Password";
                        return (
                          <tr key={item.id}>
                            <td>
                              <p className="cell-strong">{item.displayName ?? item.email}</p>
                              <p className="text-[11px] text-[var(--text-3)]">{item.email}</p>
                            </td>
                            <td>
                              <Badge tone={item.authType === "sso" ? "info" : "neutral"}>{providerLabel}</Badge>
                            </td>
                            <td>
                              <Badge tone={item.totpEnabled ? "good" : "neutral"}>
                                {item.totpEnabled ? "TOTP" : "Off"}
                              </Badge>
                            </td>
                            <td>
                              <Select
                                value={item.role}
                                disabled={self || busy}
                                aria-label={`Role for ${item.email}`}
                                onChange={(event) => void updateRole(item, event.target.value as "admin" | "member" | "viewer")}
                              >
                                <option value="admin">admin</option>
                                <option value="member">member</option>
                                <option value="viewer">viewer</option>
                              </Select>
                              {self && <p className="mt-1 text-[10px] text-[var(--text-3)]">current account</p>}
                            </td>
                            <td className="mono text-xs">{formatDateTime(item.createdAt)}</td>
                            <td className="mono text-xs">
                              {item.lastLoginAt ? formatDateTime(item.lastLoginAt) : "Never"}
                            </td>
                            <td className="num">
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={self || busy}
                                onClick={() => void deleteUser(item)}
                              >
                                Delete
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              <Pagination
                total={users.data?.total ?? users.data?.items.length ?? 0}
                limit={userPager.limit}
                offset={userPager.offset}
                onOffsetChange={userPager.setOffset}
                onLimitChange={userPager.setLimit}
                loading={users.loading}
                itemLabel="users"
              />
            </Panel>
          )}

          {section === "team" && (
            <Panel
              title={`Team · ${project?.name ?? "Project"}`}
              subtitle="Add existing Kaiju users to this project team, adjust their project role, or remove access."
            >
              {teamMembers.error !== null && <ErrorState error={teamMembers.error} onRetry={teamMembers.reload} />}
              <form
                className="mb-4 flex flex-wrap items-end gap-2 border-b border-[var(--line)] pb-4"
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (!project?.id || !memberEmail.trim()) return;
                  setTeamBusy(true);
                  setActionError(null);
                  setInfo("");
                  try {
                    await api.addProjectMember(project.id, { email: memberEmail.trim(), role: memberRole });
                    setMemberEmail("");
                    setInfo("Member added to project team.");
                    teamMembers.reload();
                  } catch (err) {
                    setActionError(err);
                  } finally {
                    setTeamBusy(false);
                  }
                }}
              >
                <div className="min-w-[240px] flex-1">
                  <Field label="User email">
                    <Input
                      type="email"
                      value={memberEmail}
                      onChange={(event) => setMemberEmail(event.target.value)}
                      placeholder="teammate@example.com"
                      required
                    />
                  </Field>
                </div>
                <div className="w-36">
                  <Field label="Role">
                    <Select
                      value={memberRole}
                      onChange={(event) => setMemberRole(event.target.value as "admin" | "member" | "viewer")}
                    >
                      <option value="admin">admin</option>
                      <option value="member">member</option>
                      <option value="viewer">viewer</option>
                    </Select>
                  </Field>
                </div>
                <Button type="submit" variant="primary" loading={teamBusy} disabled={!memberEmail.trim()} icon={<Icon name="plus" size={14} />}>
                  Add to team
                </Button>
              </form>

              {teamMembers.loading && !teamMembers.data ? (
                <LoadingBlock rows={4} compact />
              ) : !teamMembers.data || teamMembers.data.items.length === 0 ? (
                <EmptyState
                  icon={<Icon name="agents" size={24} />}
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
                        <th>Role</th>
                        <th>Added</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {teamMembers.data.items.map((member) => (
                        <tr key={member.userId}>
                          <td className="mono">{member.email}</td>
                          <td>{member.displayName ?? "—"}</td>
                          <td>
                            <Select
                              value={member.role}
                              disabled={teamBusy}
                              aria-label={`Role for ${member.email}`}
                              onChange={async (event) => {
                                if (!project?.id) return;
                                const nextRole = event.target.value as "admin" | "member" | "viewer";
                                setTeamBusy(true);
                                setActionError(null);
                                try {
                                  await api.updateProjectMember(project.id, member.userId, nextRole);
                                  teamMembers.reload();
                                } catch (err) {
                                  setActionError(err);
                                } finally {
                                  setTeamBusy(false);
                                }
                              }}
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
                              disabled={teamBusy}
                              icon={<Icon name="trash" size={13} />}
                              onClick={async () => {
                                if (!project?.id) return;
                                setTeamBusy(true);
                                setActionError(null);
                                try {
                                  await api.removeProjectMember(project.id, member.userId);
                                  teamMembers.reload();
                                } catch (err) {
                                  setActionError(err);
                                } finally {
                                  setTeamBusy(false);
                                }
                              }}
                            >
                              Remove
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>
          )}

          {section === "sso" && (
            <Panel
              title="Single sign-on"
              subtitle="Identity providers are configured per project. Client secrets stay encrypted and are never returned."
              actions={
                <Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} onClick={startNewProvider}>
                  Add provider
                </Button>
              }
            >
              {providers.error !== null && <ErrorState error={providers.error} onRetry={providers.reload} />}
              {providers.loading && !providers.data ? (
                <LoadingBlock rows={3} compact />
              ) : configuredProviders.length === 0 ? (
                <EmptyState
                  icon={<Icon name="shield" size={24} />}
                  title="No identity providers"
                  description="Add Google, GitHub or a custom OIDC provider here."
                />
              ) : (
                <ul className="space-y-2">
                  {configuredProviders.map((provider) => (
                    <li
                      key={provider.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg-elev)] p-3"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-medium text-[var(--text)]">{provider.name}</p>
                          <Badge tone={provider.enabled ? "good" : "neutral"}>
                            {provider.enabled ? "enabled" : "disabled"}
                          </Badge>
                          <Badge tone="neutral">{provider.type}</Badge>
                        </div>
                        <p className="mt-1 truncate font-mono text-[11px] text-[var(--text-3)]">{provider.redirectUrl}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button size="sm" variant="ghost" onClick={() => startEditProvider(provider)}>Edit</Button>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void deleteProvider(provider)}>
                          Delete
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          )}

          {section === "config" && (
            <Panel title="Root configuration" subtitle="Guardrails and limits apply to every plan, suite and campaign in this project.">
              {settings.error !== null && <ErrorState error={settings.error} onRetry={settings.reload} />}
              {systemSettings.error !== null && (
                <ErrorState error={systemSettings.error} onRetry={systemSettings.reload} />
              )}
              {(settings.loading && !settings.data) || (systemSettings.loading && !systemSettings.data) ? (
                <LoadingBlock rows={5} />
              ) : (
                <div className="settings-form">
                  <div className="form-grid form-grid-3">
                    <Field label="Kill switch" hint="Blocks every new run immediately.">
                      <Checkbox label="Enabled" checked={killSwitch} onChange={setKillSwitch} />
                    </Field>
                    <Field label="Approval threshold" htmlFor="admin-approval" hint="Non-admin runs above this VU count require approval.">
                      <Input
                        id="admin-approval"
                        type="number"
                        min={1}
                        value={approvalThreshold}
                        onChange={(event) => setApprovalThreshold(Number(event.target.value))}
                      />
                    </Field>
                    <Field label="Allowlist enforcement" hint="When enabled, targets must match the project allowlist.">
                      <Checkbox label="Enforced" checked={allowlistEnforced} onChange={setAllowlistEnforced} />
                    </Field>
                  </div>
                  <Field
                    label="Account registration"
                    hint="When disabled, the Create account toggle on /login is hidden and self-registration is blocked."
                  >
                    <Checkbox
                      label="Allow account registration on login"
                      checked={allowRegistration}
                      onChange={setAllowRegistration}
                    />
                  </Field>
                  <div className="form-grid form-grid-4">
                    <Field label="Project name" htmlFor="admin-project-name">
                      <Input id="admin-project-name" value={projectName} onChange={(event) => setProjectName(event.target.value)} />
                    </Field>
                    <Field label="Max VUs" htmlFor="admin-max-vus">
                      <Input id="admin-max-vus" type="number" min={1} value={maxVus} onChange={(event) => setMaxVus(Number(event.target.value))} />
                    </Field>
                    <Field label="Max duration (s)" htmlFor="admin-max-duration">
                      <Input id="admin-max-duration" type="number" min={10} value={maxDuration} onChange={(event) => setMaxDuration(Number(event.target.value))} />
                    </Field>
                    <Field label="Max rate / s" htmlFor="admin-max-rate">
                      <Input id="admin-max-rate" type="number" min={1} value={maxRate} onChange={(event) => setMaxRate(Number(event.target.value))} />
                    </Field>
                  </div>
                  <div className="form-actions">
                    <Button variant="primary" loading={busy} onClick={() => void saveConfig()} icon={<Icon name="check" size={14} />}>
                      Save root config
                    </Button>
                  </div>
                </div>
              )}
            </Panel>
          )}
        </div>
      </div>

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Add project user"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              loading={busy}
              disabled={!canCreateUser}
              onClick={() => void createUser()}
            >
              Create user
            </Button>
          </>
        }
      >
        <div className="settings-form">
          <div className="form-grid form-grid-2">
            <Field label="Email" htmlFor="admin-user-email" required>
              <Input id="admin-user-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} />
            </Field>
            <Field label="Display name" htmlFor="admin-user-name" required>
              <Input id="admin-user-name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
            </Field>
          </div>
          <div className="form-grid form-grid-2">
            <Field label="Sign-in method" htmlFor="admin-user-auth-type">
              <Select
                id="admin-user-auth-type"
                value={authType}
                onChange={(event) => setAuthType(event.target.value as "password" | "sso")}
              >
                <option value="sso">SSO / OAuth provider</option>
                <option value="password">Password</option>
              </Select>
            </Field>
            <Field label="Role" htmlFor="admin-user-role">
              <Select id="admin-user-role" value={role} onChange={(event) => setRole(event.target.value as "admin" | "member" | "viewer")}>
                <option value="member">member</option>
                <option value="admin">admin</option>
                <option value="viewer">viewer</option>
              </Select>
            </Field>
          </div>

          {authType === "sso" ? (
            configuredProviders.length === 0 ? (
              <InlineNotice tone="warn">
                No identity providers are configured yet. Add a provider under Single sign-on first, or switch sign-in method to Password.
              </InlineNotice>
            ) : (
              <div className="form-grid form-grid-2">
                <Field label="Auth provider" htmlFor="admin-user-provider" required>
                  <Select
                    id="admin-user-provider"
                    value={selectedProviderId}
                    onChange={(event) => setSelectedProviderId(event.target.value)}
                  >
                    {configuredProviders.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.name} ({provider.type})
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field
                  label="External subject ID"
                  htmlFor="admin-user-subject"
                  hint="Optional. Leave blank to link automatically by email on first sign-in."
                >
                  <Input
                    id="admin-user-subject"
                    value={externalSubject}
                    onChange={(event) => setExternalSubject(event.target.value)}
                    placeholder="sub / provider user ID"
                  />
                </Field>
              </div>
            )
          ) : (
            <Field label="Password" htmlFor="admin-user-password" hint="At least 8 characters." required>
              <Input
                id="admin-user-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </Field>
          )}

          <p className="text-xs text-[var(--text-3)]">
            {authType === "sso"
              ? "Password sign-in is disabled for SSO users. They authenticate through the selected OAuth/OIDC provider."
              : "The password is hashed before storage. No invitation email is sent; share the credential through your normal secure channel."}
          </p>
        </div>
      </Modal>

      <Modal
        open={providerOpen}
        onClose={() => setProviderOpen(false)}
        title={editingProvider ? `Edit ${editingProvider.name}` : "Add identity provider"}
        width={720}
        footer={
          <>
            <Button variant="ghost" onClick={() => setProviderOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              loading={savingProvider}
              disabled={!providerName.trim() || !providerClientId.trim() || (!editingProvider && providerType !== "oidc" && !providerSecret) || (providerType === "oidc" && !providerIssuer.trim())}
              onClick={() => void saveProvider()}
            >
              {editingProvider ? "Save provider" : "Add provider"}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {providerError !== null && <FormError><p>{errorMessage(providerError)}</p></FormError>}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Name" htmlFor="admin-provider-name" required>
              <Input id="admin-provider-name" value={providerName} onChange={(event) => setProviderName(event.target.value)} />
            </Field>
            <Field label="Type" htmlFor="admin-provider-type">
              <Select id="admin-provider-type" value={providerType} onChange={(event) => changeProviderType(event.target.value as AuthProviderType)}>
                <option value="google">Google</option>
                <option value="github">GitHub</option>
                <option value="oidc">Custom OIDC</option>
              </Select>
            </Field>
          </div>
          {providerType === "oidc" && (
            <Field label="Issuer URL" htmlFor="admin-provider-issuer" hint="Discovery is read from {issuer}/.well-known/openid-configuration." required>
              <Input id="admin-provider-issuer" value={providerIssuer} onChange={(event) => setProviderIssuer(event.target.value)} />
            </Field>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Client ID" htmlFor="admin-provider-client-id" required>
              <Input id="admin-provider-client-id" value={providerClientId} onChange={(event) => setProviderClientId(event.target.value)} />
            </Field>
            <Field
              label="Client secret"
              htmlFor="admin-provider-secret"
              hint={
                editingProvider?.hasClientSecret
                  ? "Stored secret kept if left blank."
                  : providerType === "oidc"
                    ? "Required for confidential clients; leave blank for a public client."
                    : "Required for Google and GitHub."
              }
            >
              <Input
                id="admin-provider-secret"
                type="password"
                autoComplete="new-password"
                value={providerSecret}
                onChange={(event) => setProviderSecret(event.target.value)}
              />
            </Field>
          </div>
          <Field label="Scopes" htmlFor="admin-provider-scopes" hint="Space or comma separated.">
            <Input id="admin-provider-scopes" value={providerScopes} onChange={(event) => setProviderScopes(event.target.value)} />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Status">
              <Checkbox label="Enabled" checked={providerEnabled} onChange={setProviderEnabled} />
            </Field>
            <Field label="Provisioning">
              <Checkbox label="Auto-create users" checked={providerAutoCreate} onChange={setProviderAutoCreate} />
            </Field>
            <Field label="Default role" htmlFor="admin-provider-role">
              <Select id="admin-provider-role" value={providerDefaultRole} onChange={(event) => setProviderDefaultRole(event.target.value as DefaultRole)}>
                <option value="member">member</option>
                <option value="viewer">viewer</option>
                <option value="admin">admin</option>
              </Select>
            </Field>
          </div>
        </div>
      </Modal>
    </div>
  );
}
