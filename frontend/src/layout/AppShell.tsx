import { useEffect, useRef, useState } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { MotionConfig, motion, useReducedMotion } from "framer-motion";
import { AuroraBackground } from "../components/AuroraBackground";
import { MobileNav } from "./MobileNav";
import { Topbar } from "./Topbar";
import { PreferencesContext } from "../state/usePreferences";
import { DRIP_DEFAULT } from "../lib/formatters";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { AnalysisScopeContext, useAnalysisScopeUrl } from "../state/useAnalysisScope";
import { useRouteFocus } from "../state/useRouteFocus";
import { WorkspaceErrorBoundary } from "./WorkspaceErrorBoundary";
import { summaryCatalogKey } from "../lib/queryKeys";

const DRIP_STORAGE_KEY = "portfolio.dripThreshold";

const storedNumber = (key: string, fallback: number): number => {
  const raw = window.localStorage.getItem(key);
  if (raw == null) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

export function AppShell() {
  const location = useLocation();
  const reducedMotion = useReducedMotion();
  const main = useRef<HTMLElement>(null);
  const routeKey = `${location.pathname}:${new URLSearchParams(location.search).get("tab") ?? ""}`;
  useRouteFocus(main, routeKey);
  const [dripThreshold, setDripThreshold] = useState(() =>
    storedNumber(DRIP_STORAGE_KEY, DRIP_DEFAULT),
  );
  // Catalog lookup: only used to enumerate accounts for scope validation,
  // not to render account-scoped figures.
  const accountsQ = useQuery({ queryKey: summaryCatalogKey, queryFn: () => api.getSummary() });
  const scope = useAnalysisScopeUrl(accountsQ.data ? Object.keys(accountsQ.data.by_account) : undefined);
  const accountFilter = scope.account;
  const setAccountFilter = scope.setAccount;

  useEffect(() => {
    window.localStorage.setItem(DRIP_STORAGE_KEY, String(dripThreshold));
  }, [dripThreshold]);

  return (
    <PreferencesContext.Provider
      value={{ dripThreshold, setDripThreshold, accountFilter, setAccountFilter }}
    >
      <AnalysisScopeContext.Provider value={scope}>
        <MotionConfig reducedMotion="user">
          <a href="#main-content" onClick={() => main.current?.focus()} className="skip-link">
            Skip to main content
          </a>
          <AuroraBackground />
          <div className="flex min-h-screen flex-col">
            <Topbar />
            <main
              id="main-content"
              ref={main}
              tabIndex={-1}
              className="flex-1 px-3 pb-20 pt-4 sm:px-5 lg:px-6 lg:pb-8 lg:pt-4"
            >
              <div className="mx-auto max-w-[1560px]">
                <motion.div
                  data-testid="route-content"
                  key={routeKey}
                  initial={reducedMotion ? false : { opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ duration: reducedMotion ? 0 : 0.14 }}
                >
                  {scope.errors.length > 0 ? (
                    <section role="alert" className="surface-card space-y-3 p-4">
                      <h1 className="text-base font-semibold">Invalid analysis scope</h1>
                      {scope.errors.map((error) => (
                        <p key={error}>{error}</p>
                      ))}
                      <button type="button" className="btn-primary" onClick={scope.reset}>
                        Reset account and period
                      </button>
                    </section>
                  ) : accountFilter !== "all" && !accountsQ.data ? (
                    <section role="status">
                      {accountsQ.isError ? (
                        <>
                          <p>Unable to validate the selected account. No analysis is shown.</p>
                          <button type="button" onClick={() => void accountsQ.refetch()}>
                            Retry
                          </button>
                        </>
                      ) : (
                        <p>Checking selected account…</p>
                      )}
                    </section>
                  ) : (
                    <WorkspaceErrorBoundary>
                      <Outlet />
                    </WorkspaceErrorBoundary>
                  )}
                </motion.div>
              </div>
            </main>
            <MobileNav />
          </div>
        </MotionConfig>
      </AnalysisScopeContext.Provider>
    </PreferencesContext.Provider>
  );
}
