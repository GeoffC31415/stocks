import { lazy, Suspense, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AppShell } from "./layout/AppShell";
import { LegacyRedirect } from "./routing";
import { useAuth } from "./auth/AuthProvider";

const ActivityWorkspace = lazy(() => import("./routes/ActivityWorkspace").then(module => ({default: module.ActivityWorkspace})));
const CGT = lazy(() => import("./routes/CGT").then(module => ({default: module.CGT})));
const DataWorkspace = lazy(() => import("./routes/DataWorkspace").then(module => ({default: module.DataWorkspace})));
const Help = lazy(() => import("./routes/Help").then(module => ({default: module.Help})));
const Security = lazy(() => import("./auth/Security").then(module => ({default: module.Security})));
const Overview = lazy(() => import("./routes/Overview").then(module => ({default: module.Overview})));
const PortfolioWorkspace = lazy(() => import("./routes/PortfolioWorkspace").then(module => ({default: module.PortfolioWorkspace})));

function RouteFallback() {
  return (
    <div role="status" aria-label="Loading workspace" className="min-h-[560px] animate-pulse rounded-2xl bg-white/[0.02] p-5">
      Loading workspace…
    </div>
  );
}

function withSuspense(node: ReactNode) {
  return <Suspense fallback={<RouteFallback />}>{node}</Suspense>;
}

function SecurityRoute() {
  const { session } = useAuth();
  return session?.mode === "local" ? <Navigate to="/" replace /> : <Security />;
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/" element={withSuspense(<Overview />)} />
          <Route path="/portfolio" element={withSuspense(<PortfolioWorkspace />)} />
          <Route path="/activity" element={withSuspense(<ActivityWorkspace />)} />
          <Route path="/tax" element={withSuspense(<CGT />)} />
          <Route path="/data" element={withSuspense(<DataWorkspace />)} />
          <Route path="/help" element={withSuspense(<Help />)} />
          <Route path="/security" element={withSuspense(<SecurityRoute />)} />

          <Route path="/holdings" element={<LegacyRedirect target="/portfolio" tab="holdings" />} />
          <Route path="/positions" element={<LegacyRedirect target="/portfolio" tab="returns" />} />
          <Route path="/groups" element={<LegacyRedirect target="/portfolio" tab="groups" />} />
          <Route path="/orders" element={<LegacyRedirect target="/activity" tab="orders" />} />
          <Route path="/diff" element={<LegacyRedirect target="/activity" tab="changes" />} />
          <Route path="/import" element={<LegacyRedirect target="/data" tab="import" />} />
          <Route path="/matching" element={<LegacyRedirect target="/data" tab="matching" />} />
          <Route path="/cgt" element={<LegacyRedirect target="/tax" />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
