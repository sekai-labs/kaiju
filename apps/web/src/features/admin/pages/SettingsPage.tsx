import { useEffect, useState, type FormEvent } from "react";
import { Link, Navigate, Outlet, useLocation, useSearchParams } from "react-router-dom";
import { api, errorMessage, request } from "../../../shared/api/client";
import { useAuth } from "../../../shared/auth/AuthContext";
import type {
  AuditEntry,
  Paginated,
  TotpSetupResponse,
  User,
} from "../../../shared/api/types";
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
  Panel,
  Select,
  Textarea,
} from "../../../shared/components/ui";
import { Icon, type IconName } from "../../../shared/components/Icon";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";
import { classNames, formatDateTime, formatInt, shortId } from "../../../shared/lib/format";

type SettingsSection =
  | "profile"
  | "security"
  | "audit"
  | "environments"
  | "mcp"
  | "guardrails";

interface SettingsSectionMeta {
  id: SettingsSection;
  label: string;
  description: string;
  icon: IconName;
  adminOnly?: boolean;
}

const SETTINGS_GROUPS: Array<{ label: string; items: SettingsSectionMeta[] }> = [
  {
    label: "Personal",
    items: [
      { id: "profile", label: "Profile", description: "Your identity and project membership.", icon: "agents" },
      {
        id: "security",
        label: "Account security",
        description: "How this account signs in and what it can access.",
        icon: "shield",
      },
    ],
  },
  {
    label: "Access & audit",
    items: [
      {
        id: "audit",
        label: "Audit logs",
        description: "Searchable, immutable record of project actions.",
        icon: "clock",
      },
    ],
  },
  {
    label: "Platform",
    items: [
      {
        id: "environments",
        label: "Environments",
        description: "Targets, datasets, and environment-scoped auth profiles.",
        icon: "environments",
      },
      {
        id: "mcp",
        label: "MCP",
        description: "Model Context Protocol tools, resources, and access tokens.",
        icon: "code",
      },
      {
        id: "guardrails",
        label: "Guardrails & project",
        description: "Global run guardrails, allowlists, and project ceilings.",
        icon: "settings",
      },
    ],
  },
];

const SETTINGS_SECTIONS = SETTINGS_GROUPS.flatMap((group) => group.items);
const DEFAULT_SETTINGS_SECTION: SettingsSection = "profile";

function isSettingsSection(value: string | null): value is SettingsSection {
  return value !== null && SETTINGS_SECTIONS.some((section) => section.id === value);
}

function settingsSectionHref(id: SettingsSection): string {
  return id === "mcp" ? "/settings/mcp" : `/settings?section=${id}`;
}

const noUnderline = { textDecoration: "none" } as const;

interface ProfileUpdateResponse {
  user: User;
}

export function SettingsPage() {
  const { user, project, refreshUser } = useAuth();
  const isAdmin = user?.role === "admin";
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const isMcpRoute =
    location.pathname === "/settings/mcp" || location.pathname.startsWith("/settings/mcp/");
  const isChildRoute = location.pathname.startsWith("/settings/");
  const requestedSection = searchParams.get("section");
  const section: SettingsSection = isMcpRoute
    ? "mcp"
    : isSettingsSection(requestedSection)
      ? requestedSection
      : DEFAULT_SETTINGS_SECTION;
  const activeSection = SETTINGS_SECTIONS.find((entry) => entry.id === section) ?? SETTINGS_SECTIONS[0];

  const settings = useResource((signal) => api.getSettings(signal), []);
  const authMethods = useResource((signal) => api.getAuthMethods(signal), []);

  const [auditQuery, setAuditQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [auditOffset, setAuditOffset] = useState(0);
  const [auditPageSize, setAuditPageSize] = useState(25);
  const audit = useResource<Paginated<AuditEntry>>(
    (signal) =>
      api.getAuditPage(
        { limit: auditPageSize, offset: auditOffset, q: appliedQuery || undefined },
        signal,
      ),
    [auditPageSize, auditOffset, appliedQuery],
  );

  const [profileName, setProfileName] = useState("");
  const [profileEmail, setProfileEmail] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<unknown>(null);
  const [profileInfo, setProfileInfo] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<unknown>(null);
  const [passwordInfo, setPasswordInfo] = useState<string | null>(null);

  const [totpSetup, setTotpSetup] = useState<TotpSetupResponse | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [totpDisableOpen, setTotpDisableOpen] = useState(false);
  const [totpBusy, setTotpBusy] = useState(false);
  const [totpError, setTotpError] = useState<unknown>(null);
  const [totpInfo, setTotpInfo] = useState<string | null>(null);
  const [totpCopied, setTotpCopied] = useState(false);

  const [identityBusy, setIdentityBusy] = useState<string | null>(null);
  const [identityError, setIdentityError] = useState<unknown>(null);
  const [identityInfo, setIdentityInfo] = useState<string | null>(null);

  useEffect(() => {
    const linked = searchParams.get("sso_linked");
    const ssoErr = searchParams.get("sso_error");
    if (!linked && !ssoErr) return;
    if (linked === "1") {
      setIdentityInfo("SSO provider linked to your account.");
      setIdentityError(null);
      authMethods.reload();
    } else if (ssoErr) {
      setIdentityError(
        ssoErr === "identity_in_use"
          ? new Error("That external account is already linked to another user.")
          : new Error("Could not link the SSO provider. Please try again."),
      );
    }
    const next = new URLSearchParams(searchParams);
    next.delete("sso_linked");
    next.delete("sso_error");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, authMethods.reload]);

  const [killSwitch, setKillSwitch] = useState(false);
  const [approvalThreshold, setApprovalThreshold] = useState(100);
  const [allowlistEnforced, setAllowlistEnforced] = useState(true);
  const [maxVus, setMaxVus] = useState(500);
  const [maxDuration, setMaxDuration] = useState(1800);
  const [maxRate, setMaxRate] = useState(5000);
  const [allowlist, setAllowlist] = useState("");
  const [hostUrl, setHostUrl] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingProject, setSavingProject] = useState(false);
  const [settingsError, setSettingsError] = useState<unknown>(null);
  const [projectError, setProjectError] = useState<unknown>(null);
  const [settingsInfo, setSettingsInfo] = useState<string | null>(null);
  const [projectInfo, setProjectInfo] = useState<string | null>(null);
  const [confirmKill, setConfirmKill] = useState(false);

  useEffect(() => {
    if (!settings.data) return;
    setKillSwitch(settings.data.killSwitch);
    setApprovalThreshold(settings.data.approvalVuThreshold);
    setAllowlistEnforced(settings.data.allowlistEnforced);
    setMaxVus(settings.data.project.maxVus);
    setMaxDuration(settings.data.project.maxDurationSeconds);
    setMaxRate(settings.data.project.maxRatePerSecond);
    setAllowlist(settings.data.project.targetAllowlist.join("\n"));
    setHostUrl(settings.data.project.publicUrl ?? "");
  }, [settings.data]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAppliedQuery(auditQuery.trim());
      setAuditOffset(0);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [auditQuery]);

  useEffect(() => {
    if (!user) return;
    setProfileName(user.displayName ?? "");
    setProfileEmail(user.email);
  }, [user]);

  async function saveProfile() {
    setProfileError(null);
    setProfileInfo(null);
    if (!profileEmail.trim()) {
      setProfileError(new Error("Email is required."));
      return;
    }
    setSavingProfile(true);
    try {
      const result = await request<ProfileUpdateResponse>("/api/me/profile", {
        method: "PATCH",
        body: {
          displayName: profileName.trim() || null,
          email: profileEmail.trim(),
        },
      });
      setProfileName(result.user.displayName ?? "");
      setProfileEmail(result.user.email);
      await refreshUser();
      setProfileInfo("Profile saved.");
    } catch (cause) {
      setProfileError(cause);
    } finally {
      setSavingProfile(false);
    }
  }

  async function changePassword(event: FormEvent) {
    event.preventDefault();
    setPasswordError(null);
    setPasswordInfo(null);
    const hasExisting = user?.hasPassword !== false;
    if (newPassword.length < 8) {
      setPasswordError(new Error("New password must be at least 8 characters."));
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError(new Error("New password and confirmation do not match."));
      return;
    }
    setSavingPassword(true);
    try {
      const result = await api.changePassword({
        ...(hasExisting ? { currentPassword } : {}),
        newPassword,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      await refreshUser();
      authMethods.reload();
      setPasswordInfo(
        !hasExisting
          ? "Local password set. You can now sign in with email and password or any linked SSO provider."
          : result.sessionsRevoked
            ? "Password changed and other sessions were revoked."
            : "Password changed. Existing sessions and tokens are not revoked by the current auth model.",
      );
    } catch (cause) {
      setPasswordError(cause);
    } finally {
      setSavingPassword(false);
    }
  }

  async function linkIdentity(providerId: string) {
    setIdentityBusy(providerId);
    setIdentityError(null);
    setIdentityInfo(null);
    try {
      const { authorizeUrl } = await api.startLinkIdentity(providerId);
      window.location.assign(authorizeUrl);
    } catch (cause) {
      setIdentityError(cause);
      setIdentityBusy(null);
    }
  }

  async function unlinkIdentity(identityId: string, providerName: string) {
    if (!window.confirm(`Unlink ${providerName} from your account?`)) return;
    setIdentityBusy(identityId);
    setIdentityError(null);
    setIdentityInfo(null);
    try {
      await api.unlinkIdentity(identityId);
      setIdentityInfo(`Unlinked ${providerName}.`);
      authMethods.reload();
    } catch (cause) {
      setIdentityError(cause);
    } finally {
      setIdentityBusy(null);
    }
  }

  async function startTotpSetup() {
    setTotpBusy(true);
    setTotpError(null);
    setTotpInfo(null);
    try {
      const setup = await api.setupTotp();
      setTotpSetup(setup);
      setTotpCode("");
      setTotpCopied(false);
    } catch (cause) {
      setTotpError(cause);
    } finally {
      setTotpBusy(false);
    }
  }

  async function confirmEnableTotp(event: FormEvent) {
    event.preventDefault();
    setTotpBusy(true);
    setTotpError(null);
    setTotpInfo(null);
    try {
      await api.enableTotp(totpCode.trim());
      await refreshUser();
      setTotpSetup(null);
      setTotpCode("");
      setTotpInfo("Two-factor authentication is now enabled for your account.");
    } catch (cause) {
      setTotpError(cause);
    } finally {
      setTotpBusy(false);
    }
  }

  async function confirmDisableTotp(event: FormEvent) {
    event.preventDefault();
    setTotpBusy(true);
    setTotpError(null);
    setTotpInfo(null);
    try {
      await api.disableTotp(totpCode.trim());
      await refreshUser();
      setTotpDisableOpen(false);
      setTotpCode("");
      setTotpInfo("Two-factor authentication has been turned off.");
    } catch (cause) {
      setTotpError(cause);
    } finally {
      setTotpBusy(false);
    }
  }

  async function copyTotpSecret() {
    if (!totpSetup) return;
    try {
      await navigator.clipboard.writeText(totpSetup.secret);
      setTotpCopied(true);
      setTimeout(() => setTotpCopied(false), 2000);
    } catch {
      // Clipboard may be unavailable in non-HTTPS contexts.
    }
  }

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
        publicUrl: hostUrl.trim(),
      });
      setProjectInfo("Project limits, host URL and allowlist saved.");
      settings.reload();
      audit.reload();
    } catch (cause) {
      setProjectError(cause);
    } finally {
      setSavingProject(false);
    }
  }

  function changeAuditPageSize(value: number) {
    setAuditPageSize(value);
    setAuditOffset(0);
  }

  function clearAuditSearch() {
    setAuditQuery("");
    setAppliedQuery("");
    setAuditOffset(0);
  }

  const auditItems = audit.data?.items ?? [];
  const auditTotal = audit.data?.total ?? 0;
  const auditResultOffset = audit.data?.offset ?? auditOffset;
  const auditResultLimit = audit.data?.limit ?? auditPageSize;
  const auditPage = Math.floor(auditResultOffset / auditResultLimit) + 1;
  const auditPages = Math.max(1, Math.ceil(auditTotal / auditResultLimit));
  const auditFrom = auditItems.length > 0 ? auditResultOffset + 1 : 0;
  const auditTo =
    auditItems.length > 0 ? Math.min(auditResultOffset + auditItems.length, auditTotal) : 0;
  const roleTone: "accent" | "neutral" | "info" =
    user?.role === "admin" ? "accent" : user?.role === "viewer" ? "neutral" : "info";
  const profileDisplayName =
    profileName.trim() || user?.displayName || profileEmail || user?.email || "Unknown user";
  const profileEmailValue = profileEmail || user?.email || "";

  if (!isMcpRoute && requestedSection === "sso") {
    return <Navigate to={isAdmin ? "/admin?section=sso" : "/settings?section=security"} replace />;
  }

  return (
    <div className="page">
      <PageHeader
        title="Settings"
        eyebrow="Workspace"
        description={activeSection.description}
        actions={
          section === "guardrails" ? (
            <Button
              variant="ghost"
              icon={<Icon name="refresh" size={14} />}
              onClick={() => settings.reload()}
            >
              Refresh
            </Button>
          ) : undefined
        }
      />

      <div className="grid items-start gap-4 lg:grid-cols-[220px_minmax(0,1fr)]">
        <nav
          className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--bg-elev)] p-2 lg:sticky lg:top-[calc(var(--topbar-h)+12px)]"
          aria-label="Settings sections"
        >
          <div className="px-2 pb-1 pt-1 text-sm font-semibold text-[var(--text)]">Settings</div>
          {SETTINGS_GROUPS.map((group) => (
            <div key={group.label} className="mb-2 last:mb-0">
              <p className="px-2 pb-1 pt-2 font-mono text-[10px] uppercase tracking-[0.14em] text-[var(--text-3)]">
                {group.label}
              </p>
              <ul className="space-y-0.5">
                {group.items.map((item) => {
                  const active = section === item.id;
                  return (
                    <li key={item.id}>
                      <Link
                        to={settingsSectionHref(item.id)}
                        aria-current={active ? "page" : undefined}
                        style={noUnderline}
                        className={classNames(
                          "flex items-center gap-2.5 rounded-[var(--radius)] px-2.5 py-2 text-[12.5px] transition-colors",
                          active
                            ? "bg-[var(--surface-3)] text-[var(--text)] shadow-[inset_2px_0_0_var(--accent)]"
                            : "text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]",
                        )}
                      >
                        <Icon name={item.icon} size={15} />
                        <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        {item.id === "audit" && audit.data && audit.data.total > 0 ? (
                          <span className="font-mono text-[10px] text-[var(--text-3)]">
                            {formatInt(audit.data.total)}
                          </span>
                        ) : item.adminOnly ? (
                          <span className="font-mono text-[9px] uppercase tracking-wide text-[var(--text-3)]">
                            admin
                          </span>
                        ) : null}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>

        <div className="min-w-0 space-y-3">
          {isChildRoute ? (
            <Outlet />
          ) : (
            <>
              {section === "profile" && (
                <Panel title="Profile" subtitle="Your identity and membership in this project.">
                  <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
                    <div
                      className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-[var(--line-strong)] bg-[var(--accent-dim)] text-base font-semibold text-[var(--accent)]"
                      aria-hidden="true"
                    >
                      {profileDisplayName.slice(0, 1).toUpperCase()}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-base font-semibold text-[var(--text)]">{profileDisplayName}</h2>
                        <Badge tone={roleTone}>{user?.role ?? "unknown"}</Badge>
                      </div>
                      <p className="mt-0.5 break-all text-xs text-[var(--text-3)]">
                        {profileEmailValue || "—"}
                      </p>
                      <dl className="mt-4 grid gap-x-6 gap-y-3 sm:grid-cols-2">
                        <div>
                          <dt className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-3)]">
                            Project
                          </dt>
                          <dd className="mt-0.5 text-sm text-[var(--text-2)]">
                            {project ? `${project.name} (${project.slug})` : "—"}
                          </dd>
                        </div>
                        <div>
                          <dt className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-3)]">
                            Account scope
                          </dt>
                          <dd className="mt-0.5 text-sm text-[var(--text-2)]">Project-scoped user</dd>
                        </div>
                        <div>
                          <dt className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-3)]">
                            User ID
                          </dt>
                          <dd className="mt-0.5 text-sm text-[var(--text-2)]">
                            <code className="mono text-xs" title={user?.id}>
                              {user?.id ? shortId(user.id) : "—"}
                            </code>
                          </dd>
                        </div>
                        <div>
                          <dt className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-3)]">
                            Role
                          </dt>
                          <dd className="mt-0.5 text-sm text-[var(--text-2)]">{user?.role ?? "—"}</dd>
                        </div>
                      </dl>
                      <div className="mt-4 border-t border-[var(--line)] pt-4">
                        <div className="settings-form">
                          {profileError !== null && <FormError>{errorMessage(profileError)}</FormError>}
                          {profileInfo && <InlineNotice tone="good">{profileInfo}</InlineNotice>}
                          <div className="form-grid form-grid-2">
                            <Field
                              label="Display name"
                              htmlFor="profile-display-name"
                              hint="Shown in the sidebar and audit actor labels."
                            >
                              <Input
                                id="profile-display-name"
                                value={profileName}
                                onChange={(event) => setProfileName(event.target.value)}
                                maxLength={200}
                                disabled={savingProfile}
                              />
                            </Field>
                            <Field
                              label="Email"
                              htmlFor="profile-email"
                              hint="Used for sign-in. Existing sessions keep their current token until re-authentication."
                              required
                            >
                              <Input
                                id="profile-email"
                                type="email"
                                value={profileEmail}
                                onChange={(event) => setProfileEmail(event.target.value)}
                                maxLength={320}
                                required
                                disabled={savingProfile}
                              />
                            </Field>
                          </div>
                          <div className="form-actions">
                            <Button
                              variant="primary"
                              onClick={saveProfile}
                              loading={savingProfile}
                              disabled={!profileEmail.trim()}
                              icon={<Icon name="check" size={14} />}
                            >
                              Save profile
                            </Button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </Panel>
              )}

              {section === "security" && (
                <Panel title="Account security" subtitle="Authentication and access for this account.">
                  <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
                    <div>
                      <dt className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-3)]">
                        Sign-in methods
                      </dt>
                      <dd className="mt-1 flex flex-wrap gap-1.5">
                        {user?.hasPassword !== false && <Badge tone="good">Password</Badge>}
                        {(authMethods.data?.linkedIdentities ?? []).map((identity) => (
                          <Badge key={identity.id} tone="info">
                            {identity.providerName}
                          </Badge>
                        ))}
                        {user?.hasPassword === false && (authMethods.data?.linkedIdentities.length ?? 0) === 0 && (
                          <span className="text-sm text-[var(--text-2)]">Configured SSO provider</span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-3)]">
                        Role
                      </dt>
                      <dd className="mt-0.5 text-sm text-[var(--text-2)]">{user?.role ?? "—"}</dd>
                    </div>
                    <div>
                      <dt className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-3)]">
                        Project scope
                      </dt>
                      <dd className="mt-0.5 text-sm text-[var(--text-2)]">
                        {project ? `${project.name} (${project.slug})` : "—"}
                      </dd>
                    </div>
                    <div>
                      <dt className="font-mono text-[10px] uppercase tracking-[0.12em] text-[var(--text-3)]">
                        Two-factor (TOTP)
                      </dt>
                      <dd className="mt-0.5">
                        <Badge tone={user?.totpEnabled ? "good" : "neutral"}>
                          {user?.totpEnabled ? "Enabled" : "Disabled"}
                        </Badge>
                      </dd>
                    </div>
                  </dl>

                  <div className="mt-4 border-t border-[var(--line)] pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-semibold text-[var(--text)]">Two-factor authentication (TOTP)</h3>
                        <p className="text-xs text-[var(--text-3)]">
                          Require a 6-digit code from an authenticator app whenever you sign in.
                        </p>
                      </div>
                      {user?.totpEnabled ? (
                        !totpDisableOpen && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setTotpDisableOpen(true);
                              setTotpCode("");
                              setTotpError(null);
                            }}
                          >
                            Turn off TOTP
                          </Button>
                        )
                      ) : (
                        !totpSetup && (
                          <Button
                            variant="primary"
                            size="sm"
                            loading={totpBusy}
                            icon={<Icon name="shield" size={14} />}
                            onClick={() => void startTotpSetup()}
                          >
                            Enable TOTP
                          </Button>
                        )
                      )}
                    </div>

                    <div className="settings-form mt-3">
                      {totpError !== null && <FormError>{errorMessage(totpError)}</FormError>}
                      {totpInfo && <InlineNotice tone="good">{totpInfo}</InlineNotice>}

                      {!user?.totpEnabled && totpSetup && (
                        <form
                          className="space-y-3 rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg-elev)] p-3"
                          onSubmit={confirmEnableTotp}
                        >
                          <p className="text-xs text-[var(--text-2)]">
                            Add this account to your authenticator app (Google Authenticator, 1Password, Authy) using the setup key below, then enter the 6-digit code to enable TOTP.
                          </p>
                          <div className="flex flex-wrap items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--line)] bg-[var(--surface)] px-3 py-2">
                            <code className="mono flex-1 break-all text-xs text-[var(--text)]">
                              {totpSetup.secret}
                            </code>
                            <Button type="button" size="sm" variant="ghost" onClick={() => void copyTotpSecret()}>
                              {totpCopied ? "Copied" : "Copy key"}
                            </Button>
                          </div>
                          <details className="text-xs text-[var(--text-3)]">
                            <summary className="cursor-pointer hover:text-[var(--text-2)]">Show otpauth:// URI</summary>
                            <p className="mono mt-1 break-all text-[11px] text-[var(--text-2)]">
                              {totpSetup.otpauthUri}
                            </p>
                          </details>
                          <div className="form-grid form-grid-2 items-end">
                            <Field label="Verification code" htmlFor="totp-enable-code" required>
                              <Input
                                id="totp-enable-code"
                                type="text"
                                inputMode="numeric"
                                autoComplete="one-time-code"
                                maxLength={6}
                                value={totpCode}
                                onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, ""))}
                                placeholder="000000"
                                required
                                disabled={totpBusy}
                              />
                            </Field>
                            <div className="form-actions">
                              <Button
                                type="button"
                                variant="ghost"
                                onClick={() => {
                                  setTotpSetup(null);
                                  setTotpCode("");
                                  setTotpError(null);
                                }}
                              >
                                Cancel
                              </Button>
                              <Button
                                type="submit"
                                variant="primary"
                                loading={totpBusy}
                                disabled={totpCode.trim().length !== 6}
                                icon={<Icon name="check" size={14} />}
                              >
                                Verify and enable
                              </Button>
                            </div>
                          </div>
                        </form>
                      )}

                      {user?.totpEnabled && totpDisableOpen && (
                        <form
                          className="space-y-3 rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg-elev)] p-3"
                          onSubmit={confirmDisableTotp}
                        >
                          <p className="text-xs text-[var(--text-2)]">
                            Enter a current 6-digit code from your authenticator app to turn off two-factor authentication.
                          </p>
                          <div className="form-grid form-grid-2 items-end">
                            <Field label="Current TOTP code" htmlFor="totp-disable-code" required>
                              <Input
                                id="totp-disable-code"
                                type="text"
                                inputMode="numeric"
                                autoComplete="one-time-code"
                                maxLength={6}
                                value={totpCode}
                                onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, ""))}
                                placeholder="000000"
                                required
                                disabled={totpBusy}
                              />
                            </Field>
                            <div className="form-actions">
                              <Button
                                type="button"
                                variant="ghost"
                                onClick={() => {
                                  setTotpDisableOpen(false);
                                  setTotpCode("");
                                  setTotpError(null);
                                }}
                              >
                                Cancel
                              </Button>
                              <Button
                                type="submit"
                                variant="danger"
                                loading={totpBusy}
                                disabled={totpCode.trim().length !== 6}
                              >
                                Turn off TOTP
                              </Button>
                            </div>
                          </div>
                        </form>
                      )}
                    </div>
                  </div>

                  <div className="mt-4 border-t border-[var(--line)] pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-semibold text-[var(--text)]">Linked SSO providers</h3>
                        <p className="text-xs text-[var(--text-3)]">
                          Link multiple OAuth / OIDC providers so you can sign in with any of them or your password.
                        </p>
                      </div>
                    </div>

                    <div className="settings-form mt-3">
                      {identityError !== null && <FormError>{errorMessage(identityError)}</FormError>}
                      {identityInfo && <InlineNotice tone="good">{identityInfo}</InlineNotice>}
                      {authMethods.error !== null && <ErrorState error={authMethods.error} onRetry={authMethods.reload} />}

                      {authMethods.loading && !authMethods.data ? (
                        <LoadingBlock rows={2} compact />
                      ) : (
                        <div className="space-y-2">
                          {(authMethods.data?.linkedIdentities ?? []).map((identity) => {
                            const hasPassword = authMethods.data?.hasPassword ?? user?.hasPassword !== false;
                            const isLastMethod = !hasPassword && (authMethods.data?.linkedIdentities.length ?? 0) <= 1;
                            return (
                              <div
                                key={identity.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg-elev)] px-3 py-2.5"
                              >
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-sm font-medium text-[var(--text)]">{identity.providerName}</span>
                                    <Badge tone="good">Linked</Badge>
                                    <Badge tone="neutral">{identity.providerType}</Badge>
                                  </div>
                                  <p className="mt-0.5 truncate text-xs text-[var(--text-3)]">
                                    {identity.email ? `Linked as ${identity.email}` : "External SSO identity"}
                                  </p>
                                </div>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={isLastMethod || identityBusy !== null}
                                  loading={identityBusy === identity.id}
                                  title={
                                    isLastMethod
                                      ? "Set a local password or link another SSO provider before unlinking your only sign-in method."
                                      : undefined
                                  }
                                  onClick={() => void unlinkIdentity(identity.id, identity.providerName)}
                                >
                                  Unlink
                                </Button>
                              </div>
                            );
                          })}

                          {(authMethods.data?.availableProviders ?? [])
                            .filter(
                              (provider) =>
                                !(authMethods.data?.linkedIdentities ?? []).some((id) => id.providerId === provider.id),
                            )
                            .map((provider) => (
                              <div
                                key={provider.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius)] border border-dashed border-[var(--line)] bg-[var(--bg-elev)] px-3 py-2.5"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-medium text-[var(--text-2)]">{provider.name}</span>
                                  <Badge tone="neutral">{provider.type}</Badge>
                                  <span className="text-xs text-[var(--text-3)]">Not linked</span>
                                </div>
                                <Button
                                  size="sm"
                                  variant="default"
                                  disabled={identityBusy !== null}
                                  loading={identityBusy === provider.id}
                                  icon={<Icon name="plus" size={13} />}
                                  onClick={() => void linkIdentity(provider.id)}
                                >
                                  Link {provider.name}
                                </Button>
                              </div>
                            ))}

                          {(authMethods.data?.linkedIdentities.length ?? 0) === 0 &&
                            (authMethods.data?.availableProviders.length ?? 0) === 0 && (
                              <p className="text-xs text-[var(--text-3)]">
                                No SSO providers are enabled for this project yet.
                              </p>
                            )}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="mt-4 border-t border-[var(--line)] pt-4">
                    <h3 className="text-sm font-semibold text-[var(--text)]">
                      {user?.hasPassword === false ? "Set local password" : "Change password"}
                    </h3>
                    {user?.hasPassword === false && (
                      <p className="mt-1 text-xs text-[var(--text-3)]">
                        Add a local password so you can sign in with email and password in addition to SSO.
                      </p>
                    )}
                    <form className="settings-form mt-2" onSubmit={changePassword}>
                      {passwordError !== null && <FormError>{errorMessage(passwordError)}</FormError>}
                      {passwordInfo && <InlineNotice tone="good">{passwordInfo}</InlineNotice>}
                      <div className={user?.hasPassword === false ? "form-grid form-grid-2" : "form-grid form-grid-3"}>
                        {user?.hasPassword !== false && (
                          <Field label="Current password" htmlFor="current-password" required>
                            <Input
                              id="current-password"
                              type="password"
                              autoComplete="current-password"
                              value={currentPassword}
                              onChange={(event) => setCurrentPassword(event.target.value)}
                              required
                              disabled={savingPassword}
                            />
                          </Field>
                        )}
                        <Field
                          label="New password"
                          htmlFor="new-password"
                          hint="At least 8 characters."
                          required
                        >
                          <Input
                            id="new-password"
                            type="password"
                            autoComplete="new-password"
                            minLength={8}
                            maxLength={200}
                            value={newPassword}
                            onChange={(event) => setNewPassword(event.target.value)}
                            required
                            disabled={savingPassword}
                          />
                        </Field>
                        <Field label="Confirm new password" htmlFor="confirm-password" required>
                          <Input
                            id="confirm-password"
                            type="password"
                            autoComplete="new-password"
                            minLength={8}
                            maxLength={200}
                            value={confirmPassword}
                            onChange={(event) => setConfirmPassword(event.target.value)}
                            required
                            disabled={savingPassword}
                          />
                        </Field>
                      </div>
                      <div className="form-actions">
                        <Button
                          type="submit"
                          variant="primary"
                          loading={savingPassword}
                          disabled={
                            (user?.hasPassword !== false && !currentPassword) || !newPassword || !confirmPassword
                          }
                          icon={<Icon name="check" size={14} />}
                        >
                          {user?.hasPassword === false ? "Set password" : "Change password"}
                        </Button>
                      </div>
                      <InlineNotice tone="info">
                        {user?.hasPassword === false
                          ? "Setting a password keeps your linked SSO providers active so either method works."
                          : "Changing your password updates the stored credential. Existing tokens and signed-in sessions are not revoked by the current auth model; sign out on shared devices."}
                      </InlineNotice>
                    </form>
                  </div>
                </Panel>
              )}

              {section === "audit" && (
                <Panel
                  title="Audit log"
                  subtitle="Server-paginated, newest first. Search covers actions, actors, targets, identifiers, and detail text."
                  actions={
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Icon name="refresh" size={13} />}
                      onClick={audit.reload}
                    >
                      Refresh
                    </Button>
                  }
                  bodyClassName="table-panel-body"
                >
                  <div className="table-toolbar">
                    <div className="search-field">
                      <Icon name="search" size={14} />
                      <Input
                        id="audit-search"
                        type="search"
                        value={auditQuery}
                        onChange={(event) => setAuditQuery(event.target.value)}
                        placeholder="Search action, actor, target, or detail…"
                        aria-label="Search audit log"
                        autoComplete="off"
                      />
                    </div>
                    {auditQuery && (
                      <Button size="sm" variant="ghost" onClick={clearAuditSearch}>
                        Clear
                      </Button>
                    )}
                    <div className="ml-auto flex items-center gap-2 text-[11px] text-[var(--text-3)]">
                      <label htmlFor="audit-page-size">Rows</label>
                      <span className="inline-block w-[78px]">
                        <Select
                          id="audit-page-size"
                          value={auditPageSize}
                          onChange={(event) => changeAuditPageSize(Number(event.target.value))}
                        >
                          {[10, 25, 50, 100].map((size) => (
                            <option key={size} value={size}>
                              {size}
                            </option>
                          ))}
                        </Select>
                      </span>
                    </div>
                  </div>

                  {audit.error !== null && audit.data !== null && (
                    <div className="p-2">
                      <FormError>{errorMessage(audit.error)}</FormError>
                    </div>
                  )}

                  {audit.error !== null && audit.data === null ? (
                    <div className="p-3">
                      <ErrorState error={audit.error} onRetry={audit.reload} />
                    </div>
                  ) : audit.loading && audit.data === null ? (
                    <LoadingBlock rows={6} />
                  ) : auditItems.length === 0 ? (
                    <EmptyState
                      title={
                        appliedQuery
                          ? "No matching audit entries"
                          : auditOffset > 0
                            ? "No entries on this page"
                            : "No audit entries yet"
                      }
                      description={
                        appliedQuery
                          ? `Nothing matches “${appliedQuery}”. Try a broader search.`
                          : auditOffset > 0
                            ? "This page is past the end of the log."
                            : "Project actions will appear here as they happen."
                      }
                      icon={<Icon name="clock" size={20} />}
                      action={
                        auditOffset > 0 ? (
                          <Button size="sm" variant="ghost" onClick={() => setAuditOffset(0)}>
                            Go to first page
                          </Button>
                        ) : undefined
                      }
                    />
                  ) : (
                    <div
                      className={classNames("table-scroll", audit.loading && "opacity-60")}
                      aria-busy={audit.loading || undefined}
                    >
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
                              <td>
                                {entry.email ??
                                  (entry.agentId
                                    ? `agent ${shortId(entry.agentId)}`
                                    : entry.userId
                                      ? shortId(entry.userId)
                                      : "system")}
                              </td>
                              <td>
                                <span className="badge badge-neutral mono">{entry.action}</span>
                              </td>
                              <td>
                                {entry.targetType ? (
                                  <span className="mono">
                                    {entry.targetType} · {shortId(entry.targetId)}
                                  </span>
                                ) : (
                                  <span className="muted">—</span>
                                )}
                              </td>
                              <td>
                                <code className="snippet" title={JSON.stringify(entry.detail)}>
                                  {JSON.stringify(entry.detail)}
                                </code>
                              </td>
                              <td className="mono">{entry.ip ?? "—"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {audit.data && auditTotal > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] px-3 py-2">
                      <span className="font-mono text-[11px] text-[var(--text-3)]">
                        {auditItems.length > 0
                          ? `${formatInt(auditFrom)}–${formatInt(auditTo)} of ${formatInt(auditTotal)}`
                          : `0 of ${formatInt(auditTotal)}`}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={auditOffset === 0 || audit.loading}
                          onClick={() => setAuditOffset(Math.max(0, auditOffset - auditPageSize))}
                        >
                          Previous
                        </Button>
                        <span className="font-mono text-[11px] text-[var(--text-3)]">
                          Page {formatInt(auditPage)} / {formatInt(auditPages)}
                        </span>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={auditOffset + auditPageSize >= auditTotal || audit.loading}
                          onClick={() => setAuditOffset(auditOffset + auditPageSize)}
                        >
                          Next
                        </Button>
                      </div>
                    </div>
                  )}
                </Panel>
              )}

              {section === "environments" && (
                <Panel
                  title="Environments"
                  subtitle="Targets, datasets, and environment-scoped auth profiles."
                >
                  <p className="muted">
                    Environment configuration lives in the Environments workspace so edits stay close to the
                    targets and datasets they affect.
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Link to="/environments" style={noUnderline} className="btn btn-default btn-sm">
                      <Icon name="environments" size={14} />
                      Open environments
                    </Link>
                  </div>
                </Panel>
              )}

              {section === "mcp" && (
                <Panel title="MCP" subtitle="Model Context Protocol tools, resources, and access tokens.">
                  <p className="muted">
                    The MCP console manages transport details, tool discovery, resources, and MCP access tokens.
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Link to="/settings/mcp" style={noUnderline} className="btn btn-default btn-sm">
                      <Icon name="code" size={14} />
                      Open MCP console
                    </Link>
                  </div>
                </Panel>
              )}

              {section === "guardrails" && (
                <>
                  {settings.error !== null && <ErrorState error={settings.error} onRetry={settings.reload} />}
                  {!isAdmin && (
                    <InlineNotice tone="info">
                      Read-only: only project admins can change guardrails and project limits.
                    </InlineNotice>
                  )}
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
                              disabled={!isAdmin}
                            />
                            <Icon name="shield" size={22} />
                          </div>
                          <div className="form-grid form-grid-2">
                            <Field
                              label="Approval VU threshold"
                              htmlFor="approval-threshold"
                              hint="Runs above this demand require approval in the API workflow."
                            >
                              <Input
                                id="approval-threshold"
                                type="number"
                                min={1}
                                value={approvalThreshold}
                                onChange={(event) => setApprovalThreshold(Number(event.target.value))}
                                className="mono"
                                disabled={!isAdmin}
                              />
                            </Field>
                            <div className="field checkbox-field">
                              <span className="field-label">Host allowlist</span>
                              <Checkbox
                                label="Enforce allowlist"
                                hint="Reject target hosts outside the project allowlist when non-empty."
                                checked={allowlistEnforced}
                                onChange={setAllowlistEnforced}
                                disabled={!isAdmin}
                              />
                            </div>
                          </div>
                          <div className="form-actions">
                            <Button
                              variant="primary"
                              onClick={saveSettings}
                              loading={savingSettings}
                              disabled={!isAdmin}
                              icon={<Icon name="check" size={14} />}
                            >
                              Save guardrails
                            </Button>
                          </div>
                          {confirmKill && (
                            <div className="notice notice-warn" role="alert">
                              <Icon name="alert" size={16} />
                              <div className="notice-body">
                                <strong>Arm the global kill switch?</strong>
                                <p>
                                  Every new run in this project will be rejected until the switch is turned off.
                                </p>
                                <div className="form-actions">
                                  <Button
                                    variant="danger"
                                    size="sm"
                                    loading={savingSettings}
                                    onClick={applySettings}
                                  >
                                    Arm kill switch
                                  </Button>
                                  <Button variant="ghost" size="sm" onClick={() => setConfirmKill(false)}>
                                    Cancel
                                  </Button>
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
                              <Input
                                id="max-vus"
                                type="number"
                                min={1}
                                value={maxVus}
                                onChange={(event) => setMaxVus(Number(event.target.value))}
                                className="mono"
                                disabled={!isAdmin}
                              />
                            </Field>
                            <Field label="Max duration (s)" htmlFor="max-duration">
                              <Input
                                id="max-duration"
                                type="number"
                                min={10}
                                value={maxDuration}
                                onChange={(event) => setMaxDuration(Number(event.target.value))}
                                className="mono"
                                disabled={!isAdmin}
                              />
                            </Field>
                            <Field label="Max rate (req/s)" htmlFor="max-rate">
                              <Input
                                id="max-rate"
                                type="number"
                                min={1}
                                value={maxRate}
                                onChange={(event) => setMaxRate(Number(event.target.value))}
                                className="mono"
                                disabled={!isAdmin}
                              />
                            </Field>
                          </div>
                          <Field
                            label="Host URL"
                            htmlFor="project-host-url"
                            hint="Public origin used in generated MCP and agent setup, e.g. https://kaiju.example.com. Empty uses the browser origin."
                          >
                            <Input
                              id="project-host-url"
                              value={hostUrl}
                              onChange={(event) => setHostUrl(event.target.value)}
                              placeholder="https://kaiju.example.com"
                              className="mono"
                              inputMode="url"
                              disabled={!isAdmin}
                            />
                          </Field>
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
                              disabled={!isAdmin}
                            />
                          </Field>
                          <div className="form-actions">
                            <Button
                              variant="primary"
                              onClick={saveProject}
                              loading={savingProject}
                              disabled={!isAdmin}
                              icon={<Icon name="check" size={14} />}
                            >
                              Save project limits
                            </Button>
                          </div>
                        </div>
                      )}
                    </Panel>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
