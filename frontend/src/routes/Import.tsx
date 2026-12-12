import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { ImportPanel } from "../components/ImportPanel";
import { ImportHistory } from "../components/ImportHistory";

export function ImportPage() {
  const importsQ = useQuery({
    queryKey: ["imports"],
    queryFn: api.getImports,
  });

  return (
    <div className="space-y-5">
      <h1 className="sr-only">Import &amp; refresh</h1>

      <div className="grid gap-5 lg:grid-cols-5">
        <div className="min-w-0 lg:col-span-3">
          <ImportPanel />
        </div>
        <div className="min-w-0 lg:col-span-2">
          <ImportHistory imports={importsQ.data ?? []} />
        </div>
      </div>
    </div>
  );
}
