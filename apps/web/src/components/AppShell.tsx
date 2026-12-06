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
  icon: IconName;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: "operate",
    label: "Operate",
    icon: "play",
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
    icon: "flask",
    items: [
      { to: "/import", label: "Import", icon: "upload" },
      { to: "/data", label: "Data", icon: "grid" },
      { to: "/environments", label: "Environments", icon: "environments" },
    ],
  },
  {
    id: "infrastructure",
    label: "Infrastructure",
    icon: "agents",
    items: [
      { to: "/agents", label: "Agents", icon: "agents" },
      { to: "/schedules", label: "Schedules", icon: "clock" },
      { to: "/exports", label: "Exports", icon: "download" },
    ],
  },
  {
    id: "account",
    label: "Account",
    icon: "settings",
    items: [
      { to: "/settings", label: "Settings", icon: "settings" },
      { to: "/admin", label: "Admin", icon: "shield", adminOnly: true },
    ],
  },
];

const COLLAPSE_STORAGE_KEY = "kaiju.nav.collapsed";

function itemMatches(pathname: string, item: NavItem): boolean {
  return [item.to, ...(item.match ?? [])].some(
    (target) => pathname === target || pathname.startsWith(`${target}/`),
  );
}

function groupForPath(pathname: string): NavGroup | undefined {
  return NAV_GROUPS.find((group) => group.items.some((item) => itemMatches(pathname, item)));
}

function readCollapsedState(): Record<string, boolean> | null {
  try {
    const raw = window.localStorage.getItem(COLLAPSE_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(([, value]) => typeof value === "boolean"),
    ) as Record<string, boolean>;
  } catch {
    return null;
  }
}

function useNarrowNav(): boolean {
  const query = "(max-width: 1180px)";
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);

  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setNarrow(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  return narrow;
}

export function AppShell() {
  const { user, project, logout } = useAuth();
  const location = useLocation();
  const narrow = useNarrowNav();
  const visibleGroups = useMemo(
    () =>
      NAV_GROUPS.map((group) => ({
        ...group,
        items: group.items.filter((item) => !item.adminOnly || user?.role === "admin"),
      })).filter((group) => group.items.length > 0),
    [user?.role],
  );

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    const active = groupForPath(location.pathname);
    const stored = readCollapsedState();
    // Wide navigation remembers the user's expanded sections; active routes open their section.
    const initial =
      stored ??
      Object.fromEntries(NAV_GROUPS.map((group) => [group.id, group.id !== active?.id]));
    return active ? { ...initial, [active.id]: false } : initial;
  });
  const [narrowOpen, setNarrowOpen] = useState<Record<string, boolean>>(() => {
    const active = groupForPath(location.pathname);
    return active ? { [active.id]: true } : {};
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(collapsed));
    } catch {
      // Storage can be unavailable in private/embedded contexts; collapsing is still in-memory.
    }
  }, [collapsed]);

  useEffect(() => {
    const active = groupForPath(location.pathname);
    if (!active) return;
    if (narrow) {
      setNarrowOpen((current) => current[active.id] ? current : { ...current, [active.id]: true });
    } else {
      setCollapsed((current) => current[active.id] ? { ...current, [active.id]: false } : current);
    }
  }, [location.pathname, narrow]);

  const activeGroup = groupForPath(location.pathname);
  const activeItem = activeGroup?.items.find((item) => itemMatches(location.pathname, item));
  // Nested settings routes keep the Settings label; the page itself identifies the section.
  const section = activeItem?.label ?? "kaiju";

  function toggleGroup(id: string) {
    if (narrow) {
      setNarrowOpen((current) => ({ ...current, [id]: !current[id] }));
      return;
    }
    setCollapsed((current) => ({ ...current, [id]: !current[id] }));
  }

  return (
    <div className="app-shell">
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
          {visibleGroups.map((group) => {
            const groupActive = activeGroup?.id === group.id;
            const open = narrow ? Boolean(narrowOpen[group.id]) : !collapsed[group.id];
            return (
              <div key={group.id} className="flex flex-col gap-0.5">
                {narrow ? (
                  <button
                    type="button"
                    className={classNames(
                      "flex w-full cursor-pointer items-center justify-center rounded-sm px-0 py-2 transition-colors hover:bg-white/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-400",
                      groupActive ? "text-amber-400" : "text-slate-500 hover:text-slate-200",
                    )}
                    aria-expanded={open}
                    aria-controls={`nav-group-${group.id}`}
                    aria-label={`${open ? "Collapse" : "Expand"} ${group.label} section`}
                    title={`${open ? "Collapse" : "Expand"} ${group.label}`}
                    onClick={() => toggleGroup(group.id)}
                  >
                    <span className="relative flex items-center justify-center">
                      <Icon name={group.icon} size={17} />
                      <Icon
                        name={open ? "chevronDown" : "chevronRight"}
                        size={9}
                        className="absolute -bottom-1 -right-1 text-slate-500"
                      />
                    </span>
                  </button>
                ) : groupActive ? (
                  <div className="flex items-center justify-between px-2.5 pb-1 pt-2 font-mono text-[9.5px] font-semibold uppercase tracking-[0.14em] text-amber-400">
                    <span>{group.label}</span>
                    <span className="h-1 w-1 rounded-full bg-amber-400" aria-hidden="true" />
                  </div>
                ) : (
                  <button
                    type="button"
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2.5 pb-1 pt-2 text-left font-mono text-[9.5px] font-semibold uppercase tracking-[0.14em] text-slate-500 transition-colors hover:text-slate-300"
                    aria-expanded={open}
                    aria-controls={`nav-group-${group.id}`}
                    title={`${open ? "Collapse" : "Expand"} ${group.label}`}
                    onClick={() => toggleGroup(group.id)}
                  >
                    <span className="flex items-center gap-1.5">
                      <span>{group.label}</span>
                      {!open && <span className="font-mono text-[9px] font-normal tracking-normal text-slate-600">{group.items.length}</span>}
                    </span>
                    <Icon name={open ? "chevronDown" : "chevronRight"} size={12} />
                  </button>
                )}
                {open && (
                  <div id={`nav-group-${group.id}`} className="flex flex-col gap-0.5">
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
                )}
              </div>
            );
          })}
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
