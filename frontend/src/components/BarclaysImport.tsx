import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { requestJson, formatSnapshotDateIso } from "../lib/api";
import { toGbpExact } from "../lib/formatters";
import { droppedExports, latestBarclays, pickers, pickExports, pickFolder } from "../lib/barclaysFiles";
import { usePreferences } from "../state/usePreferences";

// Use the same calendar as the Barclays service, including when travelling.
const timeZone = "Europe/London";
const modified = new Intl.DateTimeFormat("en-GB", { timeZone, dateStyle: "medium", timeStyle: "short" });
const ukDay = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });

function dayIso(timestamp: number) {
  if (!(timestamp > 0) || !Number.isFinite(new Date(timestamp).getTime())) return "";
  const parts = Object.fromEntries(ukDay.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

type Review = {
  account: string; order_label: string | null; mapping_required: boolean; other_links: number;
  previous_date: string; valuation_date: string; positions: number; cash_gbp: number; total_gbp: number;
  completed: number; orders_imported: number; cancelled_orders: number; unmatched: number;
  changes: Array<{ identifier: string; name: string; new: boolean; before_gbp: number | null;
    after_gbp: number; before_qty: number | null; after_qty: number | null }>;
  snapshot: "unchanged" | "imported"; review_id: string; applied: boolean;
};

export function BarclaysImport() {
  const client = useQueryClient();
  const { dripThreshold } = usePreferences();
  const [holdings, setHoldings] = useState<File>();
  const [orders, setOrders] = useState<File>();
  const [override, setOverride] = useState<string>();
  const holdingsDay = holdings ? dayIso(holdings.lastModified) : "";
  const ordersDay = orders ? dayIso(orders.lastModified) : "";
  const today = dayIso(Date.now());
  const suggestion = holdingsDay.length === 10 && holdingsDay <= today ? holdingsDay : "";
  // Keep an explicitly cleared field empty. Changing orders must not reset a correction.
  const date = override ?? suggestion;
  const validDate = date.length === 10 && date <= today;
  const [confirm, setConfirm] = useState(false);
  const request = useMutation({
    retry: false,
    mutationFn: async (review?: Review) => {
      if (!holdings || !orders || !validDate) throw new Error("Choose both files and a valid valuation date.");
      const form = new FormData();
      form.append("holdings", holdings);
      form.append("orders", orders);
      form.append("as_of_date", date);
      form.append("drip_threshold", String(dripThreshold));
      if (review) {
        form.append("review_id", review.review_id);
        form.append("confirm_mapping", String(confirm));
      }
      return requestJson<Review>(`/api/imports/barclays/${review ? "apply" : "preview"}`, {
        method: "POST", body: form,
      });
    },
    onSettled: (_result, _error, review) => {
      if (review) void client.invalidateQueries();
    },
  });
  const reset = () => { request.reset(); setConfirm(false); };
  const report = request.data;
  const changes = report && (report.snapshot === "imported" || report.orders_imported > 0 || report.mapping_required);
  const [scanning, setScanning] = useState(false);
  const busy = request.isPending || scanning;
  const [notice, setNotice] = useState("");
  const batchInput = useRef<HTMLInputElement>(null);
  async function scan(getFiles: () => Promise<File[]>) {
    if (busy) return;
    setScanning(true);
    setNotice("");
    try {
      const result = await latestBarclays(await getFiles());
      reset();
      setHoldings(result.holdings);
      setOrders(result.orders);
      setOverride(undefined);
      setNotice(result.notice);
    } catch (error) {
      // Dismissing a picker is not an edit. A failed read must not leave an
      // older pair available for a new valuation or a stale Apply action.
      if (error instanceof DOMException && error.name === "AbortError") {
        setNotice("Selection cancelled. If the folder is blocked, use Choose XLS files.");
        return;
      }
      reset();
      setHoldings(undefined);
      setOrders(undefined);
      setOverride(undefined);
      setNotice(error instanceof RangeError ? "Too many files. Select a smaller group of XLS files."
        : "Selection unavailable. Try Choose XLS files or select each file below.");
    } finally {
      setScanning(false);
    }
  }
  const fileInput = (label: string, value: File | undefined, choose: (file: File) => void) => (
    <label className="block min-w-0 cursor-pointer border-t tufte-rule py-1 focus-within:ring-1">
      <span className="flex min-h-9 items-center justify-between gap-2 font-medium">{label}
        <span className="text-sky-200">{value ? "Replace" : "Choose"}</span>
      </span>
      <input aria-label={label} type="file" accept=".xls" disabled={busy} className="sr-only"
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!file) return;
          reset();
          setNotice("");
          choose(file);
        }} />
      {value && <><bdi className="block text-white [overflow-wrap:anywhere]">{value.name}</bdi>
        <span className="block text-slate-400">{dayIso(value.lastModified)
          ? `Modified ${modified.format(value.lastModified)} UK` : "Modified date unavailable"}</span></>}
    </label>
  );
  return <section aria-label="Barclays update" className="mt-4 min-w-0 space-y-3 text-xs text-slate-300"
    onDragOver={event => { event.preventDefault(); }}
    onDrop={event => {
      event.preventDefault();
      const transfer = event.dataTransfer;
      if (!transfer.files.length && !Array.from(transfer.items ?? []).some(item => item.kind === "file")) return;
      void scan(() => droppedExports(transfer));
    }}>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <button type="button" className="min-h-10 rounded-sm bg-sky-400/10 px-3 text-sky-200" disabled={busy}
        onClick={() => pickers.showOpenFilePicker ? void scan(pickExports) : batchInput.current?.click()}>
        Choose XLS files
      </button>
      <input ref={batchInput} aria-label="Choose XLS files" hidden type="file" accept=".xls" multiple disabled={busy}
        onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length) void scan(async () => files);
        }} />
      {pickers.showDirectoryPicker && <button type="button" className="min-h-10 text-sky-200" disabled={busy}
        onClick={() => void scan(pickFolder)}>Scan folder</button>}
      <span className="text-slate-400">Or drop files or a folder here</span>
    </div>
    {(!report || scanning) && <p role="status">{scanning ? "Checking files on this device…" :
      "Newest of each type by modified time. Files stay on this device until Preview."}</p>}
    <p className="text-slate-400">Folder scans: LoadDocstore XLS files only, no subfolders. Choose renamed files directly.</p>
    {notice && <p role="alert" className="text-amber-200">{notice}</p>}
    <div className="grid min-w-0 gap-2 sm:grid-cols-2">
      {fileInput("Holdings XLS", holdings, file => { setHoldings(file); setOverride(undefined); })}
      {fileInput("Orders XLS", orders, setOrders)}
    </div>
    {holdingsDay && ordersDay && holdingsDay !== ordersDay &&
      <p role="alert" className="text-amber-200">Modified on different days. Check both exports cover the update.</p>}
    <div className="flex flex-wrap items-center gap-x-3">
      <label className="flex flex-wrap items-center gap-2">Valuation date
        <input type="date" value={date} max={today} disabled={busy} className="min-h-10 min-w-0 rounded-sm border border-white/15 bg-transparent px-2"
          onChange={event => { reset(); setOverride(event.target.value); }} />
      </label>
      {suggestion && (date === suggestion
        ? <span className="text-slate-400">From holdings · UK</span>
        : <button type="button" disabled={busy} className="min-h-10 text-sky-200"
            onClick={() => { reset(); setOverride(undefined); }}>Use file date</button>)}
    </div>
    {date && !validDate ? <p role="alert" className="text-amber-200">Choose today or an earlier date (UK).</p>
      : holdings && !suggestion && !date && <p role="alert" className="text-amber-200">Check the holdings file and enter the valuation date.</p>}
    {!report && <button type="button" className="btn-primary min-h-10 w-full"
      disabled={busy || !holdings || !orders || !validDate} onClick={() => request.mutate(undefined)}>
      {scanning ? "Finding exports…" : busy ? request.variables ? "Saving…" : "Checking…" : "Preview Barclays update"}
    </button>}
    {request.isError && <p role="alert" className="text-amber-200">{request.error.message}
      {request.variables && " Check import history and preview again before retrying."}</p>}
    {!scanning && report && <div className="min-w-0 space-y-2 border-t tufte-rule pt-3 [overflow-wrap:anywhere]">
      <p role="status" className="font-semibold text-sky-200">{report.applied ? "Barclays update saved" : changes ? "Review · not saved" : "Already up to date"}</p>
      <p className="text-sm text-white">{report.account}</p>
      <p>{formatSnapshotDateIso(report.previous_date)} → {formatSnapshotDateIso(report.valuation_date)} · {report.snapshot === "unchanged" ? "Valuation unchanged" : report.applied ? "Valuation saved" : "New valuation"}</p>
      <p className="num">{report.positions} holdings · {toGbpExact(report.total_gbp)} total · {toGbpExact(report.cash_gbp)} cash</p>
      <p>{report.orders_imported} new of {report.completed} completed orders · {report.cancelled_orders} cancelled</p>
      <p className="text-amber-200">Order history coverage is unverified. Check the export range.</p>
      {report.unmatched > 0 && <p className="text-amber-200">{report.unmatched} new orders need matching.</p>}
      {report.changes.length > 0 && <details className="border-y tufte-rule py-1">
        <summary className="cursor-pointer py-2 text-sky-200">Position changes ({report.changes.length})</summary>
        {report.changes.map(row => <div key={row.identifier} className="flex flex-wrap justify-between gap-x-2 border-t tufte-rule py-2">
          <span>{row.name} {row.new && "· new"}</span>
          <span className="num">{toGbpExact(row.before_gbp)} → {toGbpExact(row.after_gbp)}</span>
          {row.before_qty !== row.after_qty && <span className="w-full text-slate-400">Units: {row.before_qty ?? "—"} → {row.after_qty ?? "—"}</span>}
        </div>)}
      </details>}
      {report.other_links > 0 && <p className="text-amber-200">{report.other_links} historical orders under this label link to another account. Existing links will not change.</p>}
      {report.mapping_required && !report.applied && <label className="flex min-h-11 cursor-pointer items-center gap-3 text-slate-100">
        <input type="checkbox" checked={confirm} onChange={event => setConfirm(event.target.checked)} />
        Save the order mapping “{report.order_label}” → “{report.account}”. I’ve checked this against Barclays.
      </label>}
      {changes && !report.applied && <button type="button" className="btn-primary min-h-11 w-full"
        disabled={busy || (report.mapping_required && !confirm)} onClick={() => request.mutate(report)}>Apply Barclays update</button>}
    </div>}
  </section>;
}
