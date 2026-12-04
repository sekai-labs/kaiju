import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { useEffect } from "react";
import { useAuth } from "./auth/AuthContext";
import { AppShell } from "./components/AppShell";
import { LoginPage } from "./pages/LoginPage";
import { RunsPage } from "./pages/RunsPage";
import { RunDetailPage } from "./pages/RunDetailPage";
import { PlansPage } from "./pages/PlansPage";
import { PlanEditorPage } from "./pages/PlanEditorPage";
import { EnvironmentsPage } from "./pages/EnvironmentsPage";
import { SettingsPage } from "./pages/SettingsPage";
import { AgentsPage } from "./pages/AgentsPage";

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
    <Routes>
      <Route path="/login" element={<LoginRoute />} />
      <Route element={<RequireAuth />}>
        <Route index element={<Navigate to="/runs" replace />} />
        <Route path="runs" element={<RunsPage />} />
        <Route path="runs/:runId" element={<RunDetailPage />} />
        <Route path="plans" element={<PlansPage />} />
        <Route path="plans/new" element={<PlanEditorPage />} />
        <Route path="plans/:planId" element={<PlanEditorPage />} />
        <Route path="environments" element={<EnvironmentsPage />} />
        <Route path="agents" element={<AgentsPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
