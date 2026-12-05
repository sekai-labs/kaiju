import { NavLink, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";
import { Icon, type IconName } from "./Icon";
import { classNames } from "../lib/format";

const NAV: Array<{ to: string; label: string; icon: IconName; end?: boolean }> = [
  { to: "/runs", label: "Runs", icon: "runs" },
  { to: "/plans", label: "Plans", icon: "plans" },
  { to: "/campaigns", label: "Campaigns", icon: "grid" },
  { to: "/suites", label: "Suites", icon: "layers" },
  { to: "/import", label: "Import", icon: "upload" },
  { to: "/exports", label: "Exports", icon: "download" },
  { to: "/schedules", label: "Schedules", icon: "clock" },
  { to: "/environments", label: "Environments", icon: "environments" },
  { to: "/data", label: "Data", icon: "grid" },
  { to: "/agents", label: "Agents", icon: "agents" },
  { to: "/mcp-console", label: "MCP", icon: "code" },
  { to: "/settings", label: "Settings", icon: "settings" },
];

export function AppShell() {
  const { user, project, logout } = useAuth();
  const location = useLocation();
  const section = NAV.find((item) => location.pathname.startsWith(item.to))?.label ?? "kaiju";

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <aside className="sidebar">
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

        <nav className="nav" aria-label="Primary">
          <div className="nav-section-label">Operate</div>
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) => classNames("nav-item", isActive && "nav-item-active")}
              title={item.label}
            >
              <Icon name={item.icon} size={17} />
              <span className="nav-label">{item.label}</span>
            </NavLink>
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
