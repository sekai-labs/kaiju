import { useEffect, useMemo, useState, type FormEvent } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { api, errorMessage } from "../api/client";
import type { ProjectItem } from "../api/types";
import { useAuth } from "../auth/AuthContext";
import { Icon, type IconName } from "./Icon";
import { Badge, Button, Field, FormError, Input, Modal } from "./ui";
import { classNames } from "../lib/format";

interface NavItem {
  to: string;
  label: string;
  icon: IconName;
  /** Extra path prefixes that should highlight this item (e.g. /suite-runs/:id). */
  match?: string[];
  adminOnly?: boolean;
}

interface NavGroup {
  id: string;
  label: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: "operate",
    label: "Operate",
    items: [
      { to: "/runs", label: "Runs", icon: "runs" },
      { to: "/plans", label: "Plans", icon: "plans" },
      { to: "/campaigns", label: "Campaigns", icon: "grid" },
      { to: "/suites", label: "Suites", icon: "layers", match: ["/suite-runs"] },
    ],
  },
  {
    id: "build",
    label: "Build",
    items: [
      { to: "/import", label: "Import", icon: "upload" },
      { to: "/data", label: "Data", icon: "grid" },
      { to: "/environments", label: "Environments", icon: "environments" },
    ],
  },
  {
    id: "infrastructure",
    label: "Infrastructure",
    items: [
      { to: "/agents", label: "Agents", icon: "agents" },
      { to: "/schedules", label: "Schedules", icon: "clock" },
      { to: "/exports", label: "Exports", icon: "download" },
    ],
  },
  {
    id: "account",
    label: "Account",
    items: [
      { to: "/settings", label: "Settings", icon: "settings" },
      { to: "/teams", label: "Teams", icon: "users", adminOnly: true },
      { to: "/admin", label: "Admin", icon: "shield", adminOnly: true },
    ],
  },
];

const NAV_OPEN_STORAGE_KEY = "kaiju.nav.open";

function itemMatches(pathname: string, item: NavItem): boolean {
  return [item.to, ...(item.match ?? [])].some(
    (target) => pathname === target || pathname.startsWith(`${target}/`),
  );
}

function groupForPath(pathname: string): NavGroup | undefined {
  return NAV_GROUPS.find((group) => group.items.some((item) => itemMatches(pathname, item)));
}

function readSidebarOpen(): boolean {
  try {
    const raw = window.localStorage.getItem(NAV_OPEN_STORAGE_KEY);
    if (raw === "false") return false;
    return true;
  } catch {
    return true;
  }
}

export function AppShell() {
  const { user, project, switchProject, logout } = useAuth();
  const location = useLocation();
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [projectsList, setProjectsList] = useState<ProjectItem[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState<unknown>(null);
  const [newProjectName, setNewProjectName] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [apiDocsUrl, setApiDocsUrl] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api
      .getMeta(controller.signal)
      .then((meta) => {
        if (meta.apiDocsEnabled) {
          setApiDocsUrl(meta.docs || "/api/docs");
        } else {
          setApiDocsUrl(null);
        }
      })
      .catch(() => {
        // Keep API Docs hidden when metadata cannot be fetched.
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!projectsOpen) return;
    let cancelled = false;
    setProjectsLoading(true);
    setProjectsError(null);
    api
      .listProjects()
      .then((res) => {
        if (!cancelled) setProjectsList(res.items);
      })
      .catch((err) => {
        if (!cancelled) setProjectsError(err);
      })
      .finally(() => {
        if (!cancelled) setProjectsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectsOpen]);

  async function handleCreateProject(event: FormEvent) {
    event.preventDefault();
    const trimmed = newProjectName.trim();
    if (!trimmed) return;
    setCreatingProject(true);
    setProjectsError(null);
    try {
      const { project: created } = await api.createProject({ name: trimmed });
      setNewProjectName("");
      await switchProject(created.id);
    } catch (err) {
      setProjectsError(err);
      setCreatingProject(false);
    }
  }

  async function handleSwitchProject(projectId: string) {
    if (projectId === project?.id) {
      setProjectsOpen(false);
      return;
    }
    setSwitchingId(projectId);
    setProjectsError(null);
    try {
      await switchProject(projectId);
    } catch (err) {
      setProjectsError(err);
      setSwitchingId(null);
    }
  }
  const visibleGroups = useMemo(
    () =>
      NAV_GROUPS.map((group) => ({
        ...group,
        items: group.items.filter((item) => !item.adminOnly || user?.role === "admin"),
      })).filter((group) => group.items.length > 0),
    [user?.role],
  );

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(readSidebarOpen);

  useEffect(() => {
    try {
      window.localStorage.setItem(NAV_OPEN_STORAGE_KEY, String(sidebarOpen));
    } catch {
      // Storage can be unavailable in private/embedded contexts; toggle state remains in-memory.
    }
  }, [sidebarOpen]);

  const activeGroup = groupForPath(location.pathname);
  const activeItem = activeGroup?.items.find((item) => itemMatches(location.pathname, item));
  // Nested settings routes keep the Settings label; the page itself identifies the section.
  const section = activeItem?.label ?? "kaiju";

  return (
    <div className={classNames("app-shell", !sidebarOpen && "app-shell-collapsed")}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <aside className="sidebar overflow-hidden">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
            <span />
          </div>
          <div className="brand-text">
            <span className="brand-word">kaiju</span>
            <span className="brand-sub">load control</span>
          </div>
        </div>

        <nav className="nav flex-1 min-h-0 overflow-y-auto pr-0.5" aria-label="Primary">
          {visibleGroups.map((group) => (
            <div key={group.id} className="flex flex-col gap-0.5">
              <div className="nav-section-label">{group.label}</div>
              {group.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={({ isActive }) =>
                    classNames(
                      "nav-item",
                      (isActive || itemMatches(location.pathname, item)) && "nav-item-active",
                    )
                  }
                  title={item.label}
                  aria-label={item.label}
                >
                  <Icon name={item.icon} size={17} />
                  <span className="nav-label">{item.label}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>

        <div className="sidebar-foot">
          <button
            type="button"
            className="project-chip w-full cursor-pointer text-left"
            onClick={() => setProjectsOpen(true)}
            title={project ? `Project ${project.name} (${project.slug}) — click to switch or create` : "Projects"}
          >
            <span className="project-dot" aria-hidden="true" />
            <span className="project-name flex-1 truncate">{project?.name ?? "Loading project"}</span>
            <Icon name="chevronRight" size={13} />
          </button>
          <div className="user-row">
            <div className="user-avatar" aria-hidden="true">
              {(user?.displayName ?? user?.email ?? "?").slice(0, 1).toUpperCase()}
            </div>
            <div className="user-meta">
              <span className="user-name">{user?.displayName ?? user?.email ?? "—"}</span>
              <span className="user-role">{user?.role ?? ""}</span>
            </div>
            <button type="button" className="icon-btn" onClick={logout} title="Log out" aria-label="Log out">
              <Icon name="logout" size={15} />
            </button>
          </div>
        </div>
      </aside>

      <div className="workarea">
        <header className="topbar">
          <div className="topbar-title">
            <button
              type="button"
              className="icon-btn nav-toggle-btn"
              onClick={() => setSidebarOpen((open) => !open)}
              aria-expanded={sidebarOpen}
              aria-label={sidebarOpen ? "Close navigation" : "Open navigation"}
              title={sidebarOpen ? "Close navigation" : "Open navigation"}
            >
              <Icon name="sidebar" size={16} />
            </button>
            <span className="topbar-section">{section}</span>
          </div>
          <div className="topbar-right">
            {apiDocsUrl && (
              <a
                href={apiDocsUrl}
                target="_blank"
                rel="noreferrer"
                className="btn btn-ghost btn-sm"
                title="Open Swagger API documentation"
              >
                <Icon name="external" size={14} />
                <span>API Docs</span>
              </a>
            )}
            <a
              href="https://github.com/sekai-labs/kaiju"
              target="_blank"
              rel="noopener noreferrer"
              className="icon-btn"
              title="GitHub repository"
              aria-label="GitHub repository"
            >
              <Icon name="github" size={16} />
            </a>
            <a
              href="https://codeberg.org/sekai-labs/kaiju"
              target="_blank"
              rel="noopener noreferrer"
              className="icon-btn"
              title="Codeberg repository"
              aria-label="Codeberg repository"
            >
              <Icon name="codeberg" size={16} />
            </a>
            <span className="env-indicator">
              <span className="env-dot" aria-hidden="true" />
              api :4000
            </span>
          </div>
        </header>
        <main id="main" className="main" tabIndex={-1}>
          <Outlet />
        </main>
      </div>

      <Modal
        open={projectsOpen}
        onClose={() => setProjectsOpen(false)}
        title="Projects"
        footer={
          <Button variant="ghost" onClick={() => setProjectsOpen(false)}>
            Close
          </Button>
        }
      >
        <div className="space-y-4">
          <p className="text-xs text-[var(--text-2)]">
            Switch between all projects you belong to (including projects you were added to) or create a new project.
          </p>
          {projectsError !== null && <FormError>{errorMessage(projectsError)}</FormError>}
          <div className="space-y-1.5">
            {projectsLoading && projectsList.length === 0 ? (
              <p className="muted text-xs">Loading projects…</p>
            ) : (
              projectsList.map((item) => {
                const isCurrent = item.id === project?.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={switchingId !== null}
                    onClick={() => void handleSwitchProject(item.id)}
                    className={classNames(
                      "flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--radius)] border px-3 py-2 text-left transition-colors",
                      isCurrent
                        ? "border-[var(--accent)] bg-[var(--surface-3)]"
                        : "border-[var(--line)] bg-[var(--bg-elev)] hover:bg-[var(--surface-2)]",
                    )}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-[var(--text)]">{item.name}</div>
                      <div className="font-mono text-[11px] text-[var(--text-3)]">{item.slug}</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge tone={item.role === "admin" ? "accent" : "neutral"}>{item.role}</Badge>
                      {isCurrent && <Badge tone="good">active</Badge>}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {user?.role !== "viewer" && (
            <form onSubmit={handleCreateProject} className="space-y-2 border-t border-[var(--line)] pt-3">
              <Field label="Create new project" hint="You will be added as project admin and switched into it.">
                <div className="flex items-center gap-2">
                  <Input
                    value={newProjectName}
                    onChange={(event) => setNewProjectName(event.target.value)}
                    placeholder="e.g. Payments API"
                    maxLength={200}
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    loading={creatingProject}
                    disabled={!newProjectName.trim()}
                    icon={<Icon name="plus" size={14} />}
                  >
                    Create
                  </Button>
                </div>
              </Field>
            </form>
          )}
        </div>
      </Modal>
    </div>
  );
}
