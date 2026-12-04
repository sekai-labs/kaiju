import { useEffect, useState, type FormEvent } from "react";
import { api, errorMessage } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import type { AuthProviderDto, AuthProviderInput, AuthProviderType, DefaultRole } from "../api/types";
import { useResource } from "../hooks/useResource";
import { Badge, Button, Checkbox, Field, FormError, InlineNotice, Input, LoadingBlock, Panel, Select, Textarea } from "../components/ui";
import { Icon } from "../components/Icon";
import { PageHeader } from "./PageHeader";
import { ErrorState } from "./ErrorState";
import { classNames, formatDateTime, shortId } from "../lib/format";

export function SettingsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const settings = useResource((signal) => api.getSettings(signal), []);
  const audit = useResource((signal) => api.getAudit(100, signal), []);
  const providers = useResource(
    (signal) => (isAdmin ? api.listAuthProviders(signal) : Promise.resolve({ items: [] as AuthProviderDto[] })),
    [isAdmin],
  );

  const [killSwitch, setKillSwitch] = useState(false);
  const [approvalThreshold, setApprovalThreshold] = useState(100);
  const [allowlistEnforced, setAllowlistEnforced] = useState(true);
  const [maxVus, setMaxVus] = useState(500);
  const [maxDuration, setMaxDuration] = useState(1800);
  const [maxRate, setMaxRate] = useState(5000);
  const [allowlist, setAllowlist] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingProject, setSavingProject] = useState(false);
  const [settingsError, setSettingsError] = useState<unknown>(null);
  const [projectError, setProjectError] = useState<unknown>(null);
  const [settingsInfo, setSettingsInfo] = useState<string | null>(null);
  const [projectInfo, setProjectInfo] = useState<string | null>(null);
  const [confirmKill, setConfirmKill] = useState(false);

  const [providerFormOpen, setProviderFormOpen] = useState(false);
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
  const [providerInfo, setProviderInfo] = useState<string | null>(null);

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
    setProviderInfo(null);
    setProviderFormOpen(true);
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
    setProviderInfo(null);
    setProviderFormOpen(true);
  }

  function changeProviderType(type: AuthProviderType) {
    setProviderType(type);
    setProviderIssuer("");
    setProviderScopes(type === "github" ? "read:user user:email" : "openid email profile");
  }

  async function saveProvider(event: FormEvent) {
    event.preventDefault();
    setSavingProvider(true);
    setProviderError(null);
    setProviderInfo(null);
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
        setProviderInfo(`Updated ${body.name}.`);
      } else {
        await api.createAuthProvider(body);
        setProviderInfo(`Added ${body.name}.`);
      }
      setProviderFormOpen(false);
      resetProviderForm();
      providers.reload();
    } catch (cause) {
      setProviderError(cause);
    } finally {
      setSavingProvider(false);
    }
  }

  async function deleteProvider(provider: AuthProviderDto) {
    if (!window.confirm(`Delete the "${provider.name}" identity provider? Linked identities will be removed.`)) {
      return;
    }
    setProviderError(null);
    setProviderInfo(null);
    try {
      await api.deleteAuthProvider(provider.id);
      setProviderInfo(`Deleted ${provider.name}.`);
      if (editingProvider?.id === provider.id) {
        setProviderFormOpen(false);
        resetProviderForm();
      }
      providers.reload();
    } catch (cause) {
      setProviderError(cause);
    }
  }

  useEffect(() => {
    if (!settings.data) return;
    setKillSwitch(settings.data.killSwitch);
    setApprovalThreshold(settings.data.approvalVuThreshold);
    setAllowlistEnforced(settings.data.allowlistEnforced);
    setMaxVus(settings.data.project.maxVus);
    setMaxDuration(settings.data.project.maxDurationSeconds);
    setMaxRate(settings.data.project.maxRatePerSecond);
    setAllowlist(settings.data.project.targetAllowlist.join("\n"));
  }, [settings.data]);

  async function saveSettings() {
    if (killSwitch && !settings.data?.killSwitch) {
      setConfirmKill(true);
      return;
    }
    await applySettings();
  }

  async function applySettings() {
    setSavingSettings(true);
    setSettingsError(null);
    setSettingsInfo(null);
    try {
      const result = await api.updateSettings({
        killSwitch,
        approvalVuThreshold: approvalThreshold,
        allowlistEnforced,
      });
      settings.setData(result);
      setSettingsInfo("Run guardrails saved.");
      setConfirmKill(false);
      audit.reload();
    } catch (cause) {
      setSettingsError(cause);
    } finally {
      setSavingSettings(false);
    }
  }

  async function saveProject() {
    setSavingProject(true);
    setProjectError(null);
    setProjectInfo(null);
    try {
      await api.updateProject({
        maxVus,
        maxDurationSeconds: maxDuration,
        maxRatePerSecond: maxRate,
        targetAllowlist: allowlist.split(/[\s,\n]+/).map((host) => host.trim()).filter(Boolean),
      });
      setProjectInfo("Project limits and allowlist saved.");
      settings.reload();
      audit.reload();
    } catch (cause) {
      setProjectError(cause);
    } finally {
      setSavingProject(false);
    }
  }

  const auditItems = audit.data?.items ?? [];

  return (
    <div className="page">
      <PageHeader
        title="Settings"
        eyebrow="Guardrails & audit"
        description="Global kill switch, target allowlist, project ceilings, and the immutable audit trail for this project."
        actions={
          <Button
            variant="ghost"
            icon={<Icon name="refresh" size={14} />}
            onClick={() => { settings.reload(); audit.reload(); }}
          >
            Refresh
          </Button>
        }
      />

      {settings.error !== null && <ErrorState error={settings.error} onRetry={settings.reload} />}

      <div className="settings-grid">
        <Panel
          title="Run guardrails"
          subtitle="Applied by the API before any run is queued."
          actions={
            <span className={classNames("kill-indicator", killSwitch ? "kill-armed" : "kill-safe")}>
              <span className="kill-dot" aria-hidden="true" />
              {killSwitch ? "KILL SWITCH ARMED" : "runs permitted"}
            </span>
          }
        >
          {settings.loading && !settings.data ? (
            <LoadingBlock rows={4} compact />
          ) : (
            <div className="settings-form">
              {settingsError !== null && <FormError>{errorMessage(settingsError)}</FormError>}
              {settingsInfo && <InlineNotice tone="good">{settingsInfo}</InlineNotice>}
              <div className={classNames("kill-row", killSwitch && "kill-row-armed")}>
                <Checkbox
                  label="Global kill switch"
                  hint="Blocks all run creation with 403 until disabled. Existing runs continue."
                  checked={killSwitch}
                  onChange={setKillSwitch}
                />
                <Icon name="shield" size={22} />
              </div>
              <div className="form-grid form-grid-2">
                <Field label="Approval VU threshold" htmlFor="approval-threshold" hint="Runs above this demand require approval in the API workflow.">
                  <Input
                    id="approval-threshold"
                    type="number"
                    min={1}
                    value={approvalThreshold}
                    onChange={(event) => setApprovalThreshold(Number(event.target.value))}
                    className="mono"
                  />
                </Field>
                <div className="field checkbox-field">
                  <span className="field-label">Host allowlist</span>
                  <Checkbox
                    label="Enforce allowlist"
                    hint="Reject target hosts outside the project allowlist when non-empty."
                    checked={allowlistEnforced}
                    onChange={setAllowlistEnforced}
                  />
                </div>
              </div>
              <div className="form-actions">
                <Button variant="primary" onClick={saveSettings} loading={savingSettings} icon={<Icon name="check" size={14} />}>
                  Save guardrails
                </Button>
              </div>
              {confirmKill && (
                <div className="notice notice-warn" role="alert">
                  <Icon name="alert" size={16} />
                  <div className="notice-body">
                    <strong>Arm the global kill switch?</strong>
                    <p>Every new run in this project will be rejected until the switch is turned off.</p>
                    <div className="form-actions">
                      <Button variant="danger" size="sm" loading={savingSettings} onClick={applySettings}>
                        Arm kill switch
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setConfirmKill(false)}>Cancel</Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </Panel>

        <Panel title="Project limits" subtitle="Hard ceilings enforced at run creation.">
          {settings.loading && !settings.data ? (
            <LoadingBlock rows={4} compact />
          ) : (
            <div className="settings-form">
              {projectError !== null && <FormError>{errorMessage(projectError)}</FormError>}
              {projectInfo && <InlineNotice tone="good">{projectInfo}</InlineNotice>}
              <div className="form-grid form-grid-3">
                <Field label="Max VUs" htmlFor="max-vus">
                  <Input id="max-vus" type="number" min={1} value={maxVus} onChange={(event) => setMaxVus(Number(event.target.value))} className="mono" />
                </Field>
                <Field label="Max duration (s)" htmlFor="max-duration">
                  <Input id="max-duration" type="number" min={10} value={maxDuration} onChange={(event) => setMaxDuration(Number(event.target.value))} className="mono" />
                </Field>
                <Field label="Max rate (req/s)" htmlFor="max-rate">
                  <Input id="max-rate" type="number" min={1} value={maxRate} onChange={(event) => setMaxRate(Number(event.target.value))} className="mono" />
                </Field>
              </div>
              <Field
                label="Project target allowlist"
                htmlFor="project-allowlist"
                hint="One host or *.suffix per line. Empty disables host filtering for run creation."
              >
                <Textarea
                  id="project-allowlist"
                  rows={5}
                  value={allowlist}
                  onChange={(event) => setAllowlist(event.target.value)}
                  placeholder={"localhost\n*.staging.example.com"}
                  className="mono"
                />
              </Field>
              <div className="form-actions">
                <Button variant="primary" onClick={saveProject} loading={savingProject} icon={<Icon name="check" size={14} />}>
                  Save project limits
                </Button>
              </div>
            </div>
          )}
        </Panel>
      </div>

      {isAdmin && (
        <Panel
          title="Single sign-on"
          subtitle="OAuth 2.0 / OIDC providers for this project. Client secrets are encrypted and never returned."
          actions={
            <Button variant="ghost" icon={<Icon name="plus" size={14} />} onClick={startNewProvider}>
              Add provider
            </Button>
          }
        >
          {providers.error !== null && <ErrorState error={providers.error} onRetry={providers.reload} />}
          {providerError !== null && <FormError>{errorMessage(providerError)}</FormError>}
          {providerInfo && <InlineNotice tone="good">{providerInfo}</InlineNotice>}
          {providers.loading && !providers.data ? (
            <LoadingBlock rows={3} compact />
          ) : (providers.data?.items.length ?? 0) === 0 && !providerFormOpen ? (
            <p className="muted">No identity providers configured. Add one to enable SSO on the login page.</p>
          ) : (
            <div className="sso-provider-list">
              {(providers.data?.items ?? []).map((provider) => (
                <article className="sso-provider" key={provider.id}>
                  <div className="sso-provider-head">
                    <div className="sso-provider-title">
                      <span className="sso-provider-name">{provider.name}</span>
                      <Badge tone={provider.enabled ? "good" : "neutral"}>
                        {provider.enabled ? "enabled" : "disabled"}
                      </Badge>
                      <Badge tone="neutral">{provider.type}</Badge>
                    </div>
                    <div className="sso-provider-actions">
                      <Button size="sm" variant="ghost" onClick={() => startEditProvider(provider)}>
                        Edit
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Icon name="trash" size={13} />}
                        onClick={() => deleteProvider(provider)}
                      >
                        Delete
                      </Button>
                    </div>
                  </div>
                  <div className="sso-provider-meta">
                    <span>client <code>{provider.clientId}</code></span>
                    <span>role <code>{provider.defaultRole}</code></span>
                    <span>{provider.autoCreateUsers ? "auto-creates users" : "existing users only"}</span>
                    <span>{provider.hasClientSecret ? "secret stored" : "no secret"}</span>
                  </div>
                  <div>
                    <span className="field-label">Redirect URL</span>
                    <code className="sso-redirect">{provider.redirectUrl}</code>
                  </div>
                  <div className="sso-provider-meta">
                    <span>scopes <code>{provider.scopes.join(" ")}</code></span>
                  </div>
                </article>
              ))}
            </div>
          )}

          {providerFormOpen && (
            <form className="settings-form sso-form" onSubmit={saveProvider}>
              <div className="sso-provider-head">
                <strong>{editingProvider ? `Edit ${editingProvider.name}` : "New identity provider"}</strong>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setProviderFormOpen(false);
                    resetProviderForm();
                  }}
                >
                  Cancel
                </Button>
              </div>
              <div className="form-grid form-grid-2">
                <Field label="Display name" htmlFor="sso-name" required>
                  <Input
                    id="sso-name"
                    value={providerName}
                    onChange={(event) => setProviderName(event.target.value)}
                    placeholder="Acme SSO"
                    required
                  />
                </Field>
                <Field label="Provider type" htmlFor="sso-type">
                  <Select
                    id="sso-type"
                    value={providerType}
                    onChange={(event) => changeProviderType(event.target.value as AuthProviderType)}
                  >
                    <option value="google">Google</option>
                    <option value="github">GitHub</option>
                    <option value="oidc">Custom OIDC</option>
                  </Select>
                </Field>
              </div>
              {providerType === "oidc" ? (
                <Field
                  label="Issuer URL"
                  htmlFor="sso-issuer"
                  hint="Discovery is read from {issuer}/.well-known/openid-configuration."
                  required
                >
                  <Input
                    id="sso-issuer"
                    type="url"
                    value={providerIssuer}
                    onChange={(event) => setProviderIssuer(event.target.value)}
                    placeholder="https://auth.example.com"
                    className="mono"
                    required
                  />
                </Field>
              ) : (
                <p className="field-hint">
                  {providerType === "google"
                    ? "Google uses https://accounts.google.com and OpenID Connect discovery."
                    : "GitHub uses its OAuth2 authorize, token, user and email endpoints."}
                </p>
              )}
              <div className="form-grid form-grid-2">
                <Field label="Client ID" htmlFor="sso-client-id" required>
                  <Input
                    id="sso-client-id"
                    value={providerClientId}
                    onChange={(event) => setProviderClientId(event.target.value)}
                    placeholder="client id"
                    className="mono"
                    required
                  />
                </Field>
                <Field
                  label="Client secret"
                  htmlFor="sso-client-secret"
                  hint={
                    editingProvider
                      ? "Leave blank to keep the stored secret."
                      : "Stored encrypted; never returned by the API."
                  }
                >
                  <Input
                    id="sso-client-secret"
                    type="password"
                    autoComplete="new-password"
                    value={providerSecret}
                    onChange={(event) => setProviderSecret(event.target.value)}
                    placeholder={editingProvider?.hasClientSecret ? "••••••••" : "client secret"}
                    className="mono"
                  />
                </Field>
              </div>
              <Field label="Scopes" htmlFor="sso-scopes" hint="Space- or comma-separated OAuth scopes.">
                <Input
                  id="sso-scopes"
                  value={providerScopes}
                  onChange={(event) => setProviderScopes(event.target.value)}
                  className="mono"
                />
              </Field>
              <div className="form-grid form-grid-2">
                <Field label="Default role for new users" htmlFor="sso-role">
                  <Select
                    id="sso-role"
                    value={providerDefaultRole}
                    onChange={(event) => setProviderDefaultRole(event.target.value as DefaultRole)}
                  >
                    <option value="member">member</option>
                    <option value="viewer">viewer</option>
                    <option value="admin">admin</option>
                  </Select>
                </Field>
                <div className="field">
                  <span className="field-label">Options</span>
                  <Checkbox
                    label="Enabled on login page"
                    checked={providerEnabled}
                    onChange={setProviderEnabled}
                  />
                  <Checkbox
                    label="Auto-create users"
                    hint="When off, only existing email matches can sign in."
                    checked={providerAutoCreate}
                    onChange={setProviderAutoCreate}
                  />
                </div>
              </div>
              <div className="form-actions">
                <Button type="submit" variant="primary" loading={savingProvider} icon={<Icon name="check" size={14} />}>
                  {editingProvider ? "Save provider" : "Add provider"}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setProviderFormOpen(false);
                    resetProviderForm();
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </Panel>
      )}

      <Panel
        title="Audit log"
        subtitle="Newest first. Up to 100 most recent actions."
        actions={
          <Button size="sm" variant="ghost" icon={<Icon name="refresh" size={13} />} onClick={audit.reload}>
            Refresh
          </Button>
        }
        bodyClassName="table-panel-body"
      >
        {audit.error !== null && <ErrorState error={audit.error} onRetry={audit.reload} />}
        {audit.loading && auditItems.length === 0 ? (
          <LoadingBlock rows={6} />
        ) : auditItems.length === 0 ? (
          <p className="muted">No audit entries recorded.</p>
        ) : (
          <div className="table-scroll">
            <table className="data-table audit-table">
              <caption className="sr-only">Audit log</caption>
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Actor</th>
                  <th scope="col">Action</th>
                  <th scope="col">Target</th>
                  <th scope="col">Detail</th>
                  <th scope="col">IP</th>
                </tr>
              </thead>
              <tbody>
                {auditItems.map((entry) => (
                  <tr key={entry.id}>
                    <td className="mono">{formatDateTime(entry.createdAt)}</td>
                    <td>{entry.email ?? (entry.agentId ? `agent ${shortId(entry.agentId)}` : entry.userId ? shortId(entry.userId) : "system")}</td>
                    <td><span className="badge badge-neutral mono">{entry.action}</span></td>
                    <td>
                      {entry.targetType ? (
                        <span className="mono">{entry.targetType} · {shortId(entry.targetId)}</span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td><code className="snippet" title={JSON.stringify(entry.detail)}>{JSON.stringify(entry.detail)}</code></td>
                    <td className="mono">{entry.ip ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
