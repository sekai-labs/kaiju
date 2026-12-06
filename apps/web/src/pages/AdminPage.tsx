import { useEffect, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { api, errorMessage } from "../api/client";
import type {
  AdminUserDto,
  AuthProviderDto,
  AuthProviderInput,
  AuthProviderType,
  DefaultRole,
} from "../api/types";
import { useAuth } from "../auth/AuthContext";
import { useResource } from "../hooks/useResource";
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
} from "../components/ui";
import { Icon } from "../components/Icon";
import { Pagination, useDebouncedValue, usePagination } from "../components/Pagination";
import { PageHeader } from "./PageHeader";
import { ErrorState } from "./ErrorState";
import { formatDateTime } from "../lib/format";

type AdminSection = "overview" | "users" | "sso" | "config";

const SECTIONS: Array<{ id: AdminSection; label: string; icon: "grid" | "agents" | "shield" | "settings" }> = [
  { id: "overview", label: "Overview", icon: "grid" },
  { id: "users", label: "Users", icon: "agents" },
  { id: "sso", label: "Single sign-on", icon: "shield" },
  { id: "config", label: "Root config", icon: "settings" },
];

export function AdminPage() {
  const { user, project } = useAuth();
  const [section, setSection] = useState<AdminSection>("overview");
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

  const [createOpen, setCreateOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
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

  if (user?.role !== "admin") return <Navigate to="/runs" replace />;

  async function createUser() {
    setBusy(true);
    setActionError(null);
    try {
      await api.createAdminUser({ email: email.trim(), displayName: displayName.trim(), password, role });
      setCreateOpen(false);
      setEmail("");
      setDisplayName("");
      setPassword("");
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
    try {
      await api.updateSettings({ killSwitch, approvalVuThreshold: approvalThreshold, allowlistEnforced });
      await api.updateProject({
        name: projectName.trim() || undefined,
        maxVus,
        maxDurationSeconds: maxDuration,
        maxRatePerSecond: maxRate,
      });
      setInfo("Root configuration saved.");
      settings.reload();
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

  return (
    <div className="page">
      <PageHeader
        title="Administration"
        eyebrow="Workspace root"
        description="Manage project users, identity providers, and the global guardrails that apply to every plan and run."
        actions={
          <Link to="/settings?section=audit" className="btn btn-default btn-md">
            <Icon name="clock" size={14} />
            <span>Audit log</span>
          </Link>
        }
      />

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[210px_minmax(0,1fr)]">
        <nav aria-label="Admin sections" className="rounded-xl border border-white/10 bg-slate-950/40 p-2">
          <ul className="space-y-1">
            {SECTIONS.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => setSection(item.id)}
                  aria-current={section === item.id ? "page" : undefined}
                  className={
                    section === item.id
                      ? "flex w-full items-center gap-2 rounded-lg bg-amber-400/10 px-3 py-2 text-left text-xs font-semibold text-amber-300"
                      : "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-slate-400 hover:bg-white/5 hover:text-slate-200"
                  }
                >
                  <Icon name={item.icon} size={15} />
                  <span>{item.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>

        <div className="space-y-4">
          {actionError !== null && (
            <FormError>
              <p>{errorMessage(actionError)}</p>
            </FormError>
          )}
          {info && <InlineNotice tone="good">{info}</InlineNotice>}

          {section === "overview" && (
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
              {[
                { label: "Users", value: overview.data?.users },
                { label: "SSO providers", value: overview.data?.providers },
                { label: "Plans", value: overview.data?.plans },
                { label: "Runs", value: overview.data?.runs },
                { label: "Agents online", value: overview.data?.agentsOnline },
              ].map((card) => (
                <div key={card.label} className="rounded-xl border border-white/10 bg-slate-950/40 p-4">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">{card.label}</p>
                  <p className="mt-1 font-mono text-2xl tabular-nums text-slate-100">
                    {overview.loading && !overview.data ? "—" : card.value ?? 0}
                  </p>
                </div>
              ))}
              {overview.error !== null && <ErrorState error={overview.error} onRetry={overview.reload} />}
            </div>
          )}

          {section === "users" && (
            <Panel
              title="Project users"
              subtitle="Roles apply immediately. The API re-reads the user record on every request, so demotions and deletions invalidate existing sessions."
              actions={
                <Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} onClick={() => setCreateOpen(true)}>
                  Add user
                </Button>
              }
            >
              {users.error !== null && <ErrorState error={users.error} onRetry={users.reload} />}
              <div className="mb-3">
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
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[720px] text-left text-xs">
                    <thead className="text-[10px] uppercase tracking-[0.12em] text-slate-500">
                      <tr>
                        <th className="px-2 py-2 font-medium">User</th>
                        <th className="px-2 py-2 font-medium">Role</th>
                        <th className="px-2 py-2 font-medium">Created</th>
                        <th className="px-2 py-2 font-medium">Last login</th>
                        <th className="px-2 py-2 text-right font-medium">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {users.data?.items.map((item) => {
                        const self = item.id === user.id;
                        return (
                          <tr key={item.id}>
                            <td className="px-2 py-2">
                              <p className="font-medium text-slate-100">{item.displayName ?? item.email}</p>
                              <p className="text-[10px] text-slate-500">{item.email}</p>
                            </td>
                            <td className="px-2 py-2">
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
                              {self && <p className="mt-1 text-[10px] text-slate-500">current account</p>}
                            </td>
                            <td className="px-2 py-2 text-slate-400">{formatDateTime(item.createdAt)}</td>
                            <td className="px-2 py-2 text-slate-400">
                              {item.lastLoginAt ? formatDateTime(item.lastLoginAt) : "Never"}
                            </td>
                            <td className="px-2 py-2 text-right">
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
              ) : (providers.data?.items.length ?? 0) === 0 ? (
                <EmptyState
                  icon={<Icon name="shield" size={24} />}
                  title="No identity providers"
                  description="Add Google, GitHub or a custom OIDC provider here."
                />
              ) : (
                <ul className="space-y-2">
                  {providers.data?.items.map((provider) => (
                    <li key={provider.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-white/10 bg-slate-950/40 p-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-medium text-slate-100">{provider.name}</p>
                          <Badge tone={provider.enabled ? "good" : "neutral"}>{provider.enabled ? "enabled" : "disabled"}</Badge>
                          <Badge tone="neutral">{provider.type}</Badge>
                        </div>
                        <p className="mt-1 truncate font-mono text-[10px] text-slate-500">{provider.redirectUrl}</p>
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
              {settings.loading && !settings.data ? (
                <LoadingBlock rows={5} />
              ) : (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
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
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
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
                  <div className="flex justify-end">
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
              disabled={!email.trim() || !displayName.trim() || password.length < 8}
              onClick={() => void createUser()}
            >
              Create user
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="Email" htmlFor="admin-user-email" required>
            <Input id="admin-user-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} />
          </Field>
          <Field label="Display name" htmlFor="admin-user-name" required>
            <Input id="admin-user-name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Password" htmlFor="admin-user-password" hint="At least 8 characters." required>
              <Input
                id="admin-user-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </Field>
            <Field label="Role" htmlFor="admin-user-role">
              <Select id="admin-user-role" value={role} onChange={(event) => setRole(event.target.value as "admin" | "member" | "viewer")}>
                <option value="member">member</option>
                <option value="admin">admin</option>
                <option value="viewer">viewer</option>
              </Select>
            </Field>
          </div>
          <p className="text-xs text-slate-500">
            The password is hashed before storage. No invitation email is sent; share the credential through your normal secure channel.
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
