import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { useAuth } from "../shared/auth/AuthContext";
import { AppShell } from "../shared/components/AppShell";
import { LoginPage } from "../features/auth/pages/LoginPage";
import { RunsPage } from "../features/runs/pages/RunsPage";
import { RunDetailPage } from "../features/runs/pages/RunDetailPage";
import { PlansPage } from "../features/plans/pages/PlansPage";
import { EnvironmentsPage } from "../features/environments/pages/EnvironmentsPage";
import { DataPage } from "../features/data-sheets/pages/DataPage";
import { AgentsPage } from "../features/agents/pages/AgentsPage";
import { AgentDetailPage } from "../features/agents/pages/AgentDetailPage";
import { CampaignsPage } from "../features/campaigns/pages/CampaignsPage";
import { CampaignCreatePage } from "../features/campaigns/pages/CampaignCreatePage";
import { CampaignDetailPage } from "../features/campaigns/pages/CampaignDetailPage";
import { SuitesPage } from "../features/suites/pages/SuitesPage";
import { SuiteCreatePage } from "../features/suites/pages/SuiteCreatePage";
import { SuiteDetailPage } from "../features/suites/pages/SuiteDetailPage";
import { SuiteRunDetailPage } from "../features/suites/pages/SuiteRunDetailPage";
import { ImportPage } from "../features/openapi/pages/ImportPage";
import { ExportsPage } from "../features/exports/pages/ExportsPage";
import { SchedulesPage } from "../features/schedules/pages/SchedulesPage";

const PlanEditorPage = lazy(async () => ({ default: (await import("../features/plans/pages/PlanEditorPage")).PlanEditorPage }));
const SettingsPage = lazy(async () => ({ default: (await import("../features/admin/pages/SettingsPage")).SettingsPage }));
const McpPage = lazy(async () => ({ default: (await import("../features/mcp/pages/McpPage")).McpPage }));
const AdminPage = lazy(async () => ({ default: (await import("../features/admin/pages/AdminPage")).AdminPage }));
const TeamsPage = lazy(async () => ({ default: (await import("../features/admin/pages/TeamsPage")).TeamsPage }));

function Splash() {
  return (
    <div className="splash" role="status" aria-live="polite">
      <div className="brand-mark brand-mark-lg" aria-hidden="true">
        <span /><span /><span /><span /><span />
      </div>
      <p>Connecting to kaiju…</p>
    </div>
  );
}

function RequireAuth() {
  const { status } = useAuth();
  const location = useLocation();
  if (status === "loading") return <Splash />;
  if (status !== "authenticated") return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <AppShell />;
}

function RequireAdmin({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  if (user?.role !== "admin") return <Navigate to="/runs" replace />;
  return <>{children}</>;
}

function LoginRoute() {
  const { status } = useAuth();
  if (status === "loading") return <Splash />;
  if (status === "authenticated") return <Navigate to="/runs" replace />;
  return <LoginPage />;
}

function NotFound() {
  return (
    <div className="page">
      <div className="empty-state">
        <h1>404</h1>
        <p>No route matches {useLocation().pathname}.</p>
      </div>
    </div>
  );
}

export default function App() {
  useEffect(() => {
    document.title = "kaiju — load testing control plane";
  }, []);

  return (
    <Suspense fallback={<div className="p-8 text-sm text-slate-400">Loading…</div>}>
      <Routes>
      <Route path="/login" element={<LoginRoute />} />
      <Route element={<RequireAuth />}>
        <Route index element={<Navigate to="/runs" replace />} />
        <Route path="runs" element={<RunsPage />} />
        <Route path="runs/:runId" element={<RunDetailPage />} />
        <Route path="plans" element={<PlansPage />} />
        <Route path="plans/new" element={<PlanEditorPage />} />
        <Route path="plans/:planId" element={<PlanEditorPage />} />
        <Route path="campaigns" element={<CampaignsPage />} />
        <Route path="campaigns/new" element={<CampaignCreatePage />} />
        <Route path="campaigns/:campaignId" element={<CampaignDetailPage />} />
        <Route path="suites" element={<SuitesPage />} />
        <Route path="suites/new" element={<SuiteCreatePage />} />
        <Route path="suites/:suiteId" element={<SuiteDetailPage />} />
        <Route path="suite-runs/:suiteRunId" element={<SuiteRunDetailPage />} />
        <Route path="import" element={<ImportPage />} />
        <Route path="import/:sourceId" element={<ImportPage />} />
        <Route path="exports" element={<ExportsPage />} />
        <Route path="schedules" element={<SchedulesPage />} />
        <Route path="environments" element={<EnvironmentsPage />} />
        <Route path="data" element={<DataPage />} />
        <Route path="agents" element={<AgentsPage />} />
        <Route path="agents/:agentId" element={<AgentDetailPage />} />
        <Route path="teams" element={<RequireAdmin><TeamsPage /></RequireAdmin>} />
        <Route path="admin" element={<RequireAdmin><AdminPage /></RequireAdmin>} />
        <Route path="settings" element={<SettingsPage />}>
          {/* Settings renders the section subnav and Outlet; MCP lives at /settings/mcp. */}
          <Route path="mcp" element={<McpPage embedded />} />
        </Route>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
    </Suspense>
  );
}
