import { useSearchParams } from "react-router-dom";
import { WorkspaceTabs } from "../components/WorkspaceTabs";
import { AllocationAnalysisPanel } from "../components/AllocationAnalysisPanel";
import { IncomeAnalysisPanel } from "../components/IncomeAnalysisPanel";
import { Groups } from "./Groups";
import { Holdings } from "./Holdings";
import { Positions } from "./Positions";
import { PerformanceWorkspace } from "./PerformanceWorkspace";

const TABS = [
  { key: "holdings", label: "Holdings" },
  { key: "performance", label: "Performance" },
  { key: "returns", label: "Returns" },
  { key: "allocation", label: "Allocation" },
  { key: "income", label: "Income" },
  { key: "groups", label: "Groups" },
];

export function PortfolioWorkspace() {
  const [params] = useSearchParams();
  const tab = TABS.some((t) => t.key === params.get("tab")) ? params.get("tab")! : "holdings";

  return (
    <div className="space-y-4">
      <WorkspaceTabs label="Portfolio views" tabs={TABS} />
      <div
        role="tabpanel"
        id="workspace-panel"
        aria-labelledby={`workspace-tab-${tab}`}
        tabIndex={0}
        className="space-y-4"
      >
        {tab !== "performance" && <p className="text-xs text-slate-400">
          {tab === "income" ? "Year to date · reinvestment proxy, not all dividends"
            : tab === "returns" ? "Lifetime transactions · current values" : "Latest snapshots · independent of performance period"}
        </p>}
        {tab === "performance" ? (
          <PerformanceWorkspace />
        ) : tab === "returns" ? (
          <Positions />
        ) : tab === "allocation" ? (
          <AllocationAnalysisPanel />
        ) : tab === "income" ? (
          <IncomeAnalysisPanel />
        ) : tab === "groups" ? (
          <Groups />
        ) : (
          <Holdings />
        )}
      </div>
    </div>
  );
}
