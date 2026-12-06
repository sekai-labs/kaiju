import { useEffect, useMemo, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { Icon, type IconName } from "./Icon";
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
  const { user, project, logout } = useAuth();
  const location = useLocation();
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
          <div className="project-chip" title={project ? `Project ${project.name} (${project.slug})` : "Project"}>
            <span className="project-dot" aria-hidden="true" />
            <span className="project-name">{project?.name ?? "Loading project"}</span>
          </div>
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
    </div>
  );
}
