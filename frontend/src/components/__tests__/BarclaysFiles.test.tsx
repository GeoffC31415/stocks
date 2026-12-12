import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BarclaysImport } from "../BarclaysImport";

// Minimal OLE signature + BIFF8 shared strings, not an importable account.
const holdings = ["Investment", "Identifier", "Quantity held"];
const orders = ["Investment", "Date", "Order status", "Buy/Sell"];
function workbook(name: string, time: number, cells: string[], wide = false) {
  const data = new Uint8Array(1536);
  data.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const view = new DataView(data.buffer);
  const start = 560;
  view.setUint16(start, 0xfc, true);
  view.setUint32(start + 4, cells.length, true);
  view.setUint32(start + 8, cells.length, true);
  let offset = start + 12;
  for (const text of cells) {
    view.setUint16(offset, text.length, true);
    data[offset + 2] = Number(wide);
    offset += 3;
    for (const ch of text) {
      data[offset] = ch.charCodeAt(0);
      offset += wide ? 2 : 1;
    }
  }
  view.setUint16(start + 2, offset - start - 4, true);
  return new File([data.buffer], name, { lastModified: Date.UTC(2026, 10, 11, time) });
}
function show() {
  render(<QueryClientProvider client={new QueryClient()}><BarclaysImport /></QueryClientProvider>);
}
const send = () => vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
  account: "Demo", order_label: "ISA", mapping_required: true, previous_date: "2026-11-03",
  valuation_date: "2026-11-11", snapshot: "imported", positions: 2, total_gbp: 100, cash_gbp: 3,
  completed: 1, orders_imported: 1, cancelled_orders: 0, other_links: 0, changes: [], unmatched: 0,
  applied: false, review_id: "reviewed",
})));
const batch = (files: File[]) => fireEvent.change(screen.getByLabelText("Choose XLS files"), { target: { files } });
const preview = () => screen.getByRole("button", { name: "Preview Barclays update" });
const valuation = () => fireEvent.change(screen.getByLabelText("Valuation date"), { target: { value: "2026-11-11" } });
beforeEach(() => { vi.setSystemTime(new Date("2026-12-12T12:00:00Z")); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("suggests the newest per type by workbook content, then sends just the reviewed pair on Preview", async () => {
  const post = send();
  show();
  const h = workbook("LoadDocstore (2).xls", 15, holdings);
  const o = workbook("LoadDocstore.xls", 8, orders, true);
  batch([workbook("orders.xls", 12, holdings), o, workbook("LoadDocstore (19).XLS", 6, orders), h]);
  expect(await screen.findByText(h.name)).toBeVisible();
  expect(screen.getByText(o.name)).toBeVisible();
  expect(screen.queryByText("orders.xls")).toBeNull();
  expect(screen.getByLabelText("Valuation date")).toHaveValue("2026-11-11");
  expect(screen.getByText("From holdings · UK")).toBeVisible();
  expect(preview()).toBeEnabled();
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(preview());
  await screen.findByText("Review · not saved");
  expect(post).toHaveBeenCalledOnce();
  const [url, init] = post.mock.calls[0];
  expect(url).toBe("/api/imports/barclays/preview");
  expect([...(init?.body as FormData).entries()]).toEqual([
    ["holdings", h], ["orders", o], ["as_of_date", "2026-11-11"], ["drip_threshold", "1000"],
  ]);
});

it("leaves a tied type unselected, permits either replacement, and never reuses an old review", async () => {
  const post = send();
  show();
  const h = workbook("holdings.xls", 12, holdings);
  const o = workbook("most recent.xls", 9, orders);
  batch([h, workbook("same time.xls", 12, holdings), o, workbook("older.xls", 4, holdings)]);
  expect(await screen.findByRole("alert")).toHaveTextContent(/same time/i);
  expect(screen.queryByText(h.name)).toBeNull();
  expect(screen.getByText(o.name)).toBeVisible();
  valuation();
  expect(preview()).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Holdings XLS"), { target: { files: [h] } });
  valuation();
  fireEvent.click(preview());
  fireEvent.click(await screen.findByRole("checkbox", { name: /Save the order mapping/ }));
  const override = workbook("earlier.xls", 1, orders);
  fireEvent.change(screen.getByLabelText("Orders XLS"), { target: { files: [override] } });
  expect(screen.queryByText("Apply Barclays update")).toBeNull();
  expect(screen.getByText(h.name)).toBeVisible();
  expect(screen.getByText(override.name)).toBeVisible();
  expect(post).toHaveBeenCalledOnce();
  batch([o]);
  expect(await screen.findByText(o.name)).toBeVisible();
  expect(screen.queryByText(h.name)).toBeNull();
  expect(preview()).toBeDisabled();
});

it("will not quietly substitute older exports for a new, unreadable or ambiguous Barclays file", async () => {
  const post = send();
  show();
  const h = workbook("old.xls", 1, holdings);
  const o = workbook("recent.xls", 7, orders);
  batch([h, o, workbook("LoadDocstore.xls", 9, [...holdings, ...orders]), new File(["<html>"], "LoadDocstore (4).xls")]);
  expect(await screen.findByRole("alert")).toHaveTextContent(/not identify/i);
  expect(screen.queryByText(h.name)).toBeNull();
  expect(screen.queryByText(o.name)).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it("warns when the orders file is newer but defaults to the holdings day", async () => {
  show();
  batch([workbook("h.xls", -8, holdings), workbook("o.xls", 1, orders)]);
  expect(await screen.findByRole("alert")).toHaveTextContent(/different days/i);
  expect(screen.getByLabelText("Valuation date")).toHaveValue("2026-11-10");
});

it("uses the UK summer day even abroad and keeps an override when only orders change", async () => {
  const post = send();
  show();
  const choose = (label: string, stamp: string) => fireEvent.change(screen.getByLabelText(label), {
    target: { files: [new File(["xls"], "LoadDocstore.xls", { lastModified: Date.parse(stamp) })] },
  });
  const field = screen.getByLabelText("Valuation date");
  choose("Orders XLS", "2026-06-01T23:30:00Z");
  expect(field).toHaveValue("");
  choose("Holdings XLS", "2026-06-02T00:30:00Z");
  expect(field).toHaveValue("2026-06-02");
  expect(screen.queryByRole("alert")).toBeNull();
  choose("Holdings XLS", "2026-06-01T23:10:00Z");
  expect(field).toHaveValue("2026-06-02");
  expect(screen.getByText(/2 Jun 2026, 00:10/)).toBeVisible();
  fireEvent.change(field, { target: { value: "2026-06-01" } });
  choose("Orders XLS", "2026-06-01T22:58:00Z");
  expect(screen.getByRole("alert")).toHaveTextContent(/different days/i);
  expect(field).toHaveValue("2026-06-01");
  fireEvent.change(field, { target: { value: "" } });
  expect(field).toHaveValue("");
  expect(preview()).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Use file date" }));
  expect(field).toHaveValue("2026-06-02");
  expect(preview()).toBeEnabled();
  expect(post).not.toHaveBeenCalled();
});

it.each([0, Date.UTC(2026, 11, 13)])("needs a manual valuation for an unusable holdings timestamp (%s)", stamp => {
  const post = send();
  show();
  fireEvent.change(screen.getByLabelText("Orders XLS"), { target: { files: [workbook("o.xls", 3, orders)] } });
  fireEvent.change(screen.getByLabelText("Holdings XLS"), {
    target: { files: [new File(["xls"], "holding.xls", { lastModified: stamp })] },
  });
  const field = screen.getByLabelText("Valuation date");
  expect(field).toHaveValue("");
  expect(screen.getByText(/enter the valuation date/i)).toBeVisible();
  expect(preview()).toBeDisabled();
  fireEvent.change(field, { target: { value: "2026-12-13" } });
  expect(preview()).toBeDisabled();
  valuation();
  expect(preview()).toBeEnabled();
  expect(post).not.toHaveBeenCalled();
});

function handle(file: File) {
  return { name: file.name, kind: "file", getFile: vi.fn(async () => file) };
}

it("only reads top-level original download names after permission and ignores partial downloads", async () => {
  const post = send();
  const h = handle(workbook("LoadDocstore (4).XLS", 9, holdings));
  const o = handle(workbook("LoadDocstore.xls", 17, orders));
  const other = handle(workbook("unrelated.xls", 19, holdings));
  const partial = handle(workbook("LoadDocstore (8).xls.crdownload", 20, holdings));
  const dir = { name: "LoadDocstore (9).xls", kind: "directory", values: vi.fn() };
  const picker = vi.fn(async () => ({ values: async function* () {
    yield dir; yield other; yield o; yield partial; yield h;
    yield handle(workbook("LoadDocstore (7).xls", 11, orders));
  } }));
  vi.stubGlobal("showDirectoryPicker", picker);
  show();
  expect(picker).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Scan folder" }));
  expect(await screen.findByText(h.name)).toBeVisible();
  expect(screen.getByText(o.name)).toBeVisible();
  expect(picker).toHaveBeenCalledWith(expect.objectContaining({ startIn: "downloads", mode: "read" }));
  for (const spy of [other.getFile, partial.getFile, dir.values, post]) expect(spy).not.toHaveBeenCalled();
});

it("offers a single Downloads file chooser after folder access is denied and never logs the path", async () => {
  const post = send();
  vi.stubGlobal("showDirectoryPicker", vi.fn().mockRejectedValue(new DOMException("private-path", "NotAllowedError")));
  const picker = vi.fn(async () => [handle(workbook("a.xls", 1, orders)), handle(workbook("b.xls", 2, holdings))]);
  vi.stubGlobal("showOpenFilePicker", picker);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Scan folder" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/choose xls files/i);
  expect(screen.queryByText(/private-path/)).toBeNull();
  fireEvent.click(screen.getByText("Choose XLS files"));
  expect(await screen.findByText("b.xls")).toBeVisible();
  expect(screen.getByText("a.xls")).toBeVisible();
  expect(picker).toHaveBeenCalledWith(expect.objectContaining({ startIn: "downloads", multiple: true }));
  expect(post).not.toHaveBeenCalled();
});

it("ignores text and link drops without losing the files, valuation or consent on a pending review", async () => {
  const post = send();
  show();
  batch([workbook("positions.xls", 9, holdings), workbook("trades.xls", 8, orders)]);
  await screen.findByText("positions.xls");
  valuation();
  fireEvent.click(preview());
  fireEvent.click(await screen.findByRole("checkbox", { name: /Save the order mapping/ }));
  for (const type of ["text/plain", "text/uri-list"]) {
    fireEvent.drop(screen.getByLabelText("Barclays update"), {
      dataTransfer: { items: [{ kind: "string", type }], files: [] },
    });
    expect(screen.getByText("Review · not saved")).toBeVisible();
    expect(screen.getByText("positions.xls")).toBeVisible();
    expect(screen.getByText("trades.xls")).toBeVisible();
    expect(screen.getByLabelText("Valuation date")).toHaveValue("2026-11-11");
    expect(screen.getByRole("button", { name: "Apply Barclays update" })).toBeEnabled();
  }
  expect(post).toHaveBeenCalledOnce();
});

it("reads every page of a dropped Downloads folder, never the subdirectories", async () => {
  const post = send();
  show();
  const entry = (f: File) => ({ isFile: true, name: f.name, file: (done: (v: File) => void) => done(f) });
  const folder = { isDirectory: true, name: "archive", createReader: vi.fn() };
  const ignore = { isFile: true, name: "notes.xls", file: vi.fn() };
  const pages = [[folder, ignore, entry(workbook("LoadDocstore.xls", 1, holdings))],
    [entry(workbook("LoadDocstore (2).xls", 4, orders)), entry(workbook("LoadDocstore (3).xls", 12, holdings))], []];
  const readEntries = vi.fn((cb: (entries: unknown[]) => void) => cb(pages.shift()!));
  const root = { isDirectory: true, createReader: () => ({ readEntries }) };
  fireEvent.drop(screen.getByLabelText("Barclays update"), { dataTransfer: {
    items: [{ kind: "file", webkitGetAsEntry: () => root }], files: [],
  } });
  expect(await screen.findByText("LoadDocstore (3).xls")).toBeVisible();
  expect(screen.getByText("LoadDocstore (2).xls")).toBeVisible();
  expect(readEntries).toHaveBeenCalledTimes(3);
  for (const spy of [ignore.file, folder.createReader, post]) expect(spy).not.toHaveBeenCalled();
});

it("keeps both selections if a file picker is dismissed and falls back when unavailable", async () => {
  const post = send();
  vi.stubGlobal("showOpenFilePicker", vi.fn().mockRejectedValue(new DOMException("cancel", "AbortError")));
  show();
  batch([workbook("one.xls", 2, holdings), workbook("two.xls", 4, orders)]);
  await screen.findByText("one.xls");
  valuation();
  fireEvent.click(screen.getByRole("button", { name: "Choose XLS files" }));
  await waitFor(() => expect(preview()).toBeEnabled());
  expect(screen.getByText("two.xls")).toBeVisible();
  expect(screen.getByText("one.xls")).toBeVisible();
  expect(post).not.toHaveBeenCalled();
});

it("stops reading at an unknown export instead of opening older candidates", async () => {
  show();
  const older = workbook("LoadDocstore.xls", 8, holdings);
  const stale = vi.spyOn(older, "slice");
  batch([older, workbook("LoadDocstore (2).xls", 10, orders), workbook("LoadDocstore (1).xls", 9, ["unrecognised"])]);
  expect(await screen.findByRole("alert")).toHaveTextContent(/not identify/i);
  expect(screen.getByText("LoadDocstore (2).xls")).toBeVisible();
  expect(screen.queryByText(older.name)).toBeNull();
  expect(stale).not.toHaveBeenCalled();
});

it("never reads older bodies once both newest types are known and ignores lock files", async () => {
  show();
  const older = workbook("earlier.xls", 1, orders);
  const lock = workbook("~$newer.xls", 13, orders);
  const stale = vi.spyOn(older, "slice");
  const locked = vi.spyOn(lock, "slice");
  batch([older, lock, workbook("h.xls", 8, holdings), workbook("o.xls", 9, orders)]);
  expect(await screen.findByText("h.xls")).toBeVisible();
  expect(screen.getByText("o.xls")).toBeVisible();
  expect(stale).not.toHaveBeenCalled();
  expect(locked).not.toHaveBeenCalled();
});

it("sends replacement holdings with their own date instead of a stale override", async () => {
  const post = send();
  show();
  batch([workbook("h.xls", 9, holdings), workbook("o.xls", 7, orders)]);
  await screen.findByText("h.xls");
  fireEvent.change(screen.getByLabelText("Valuation date"), { target: { value: "2026-11-07" } });
  const changed = workbook("corrected.xls", -5, holdings);
  fireEvent.change(screen.getByLabelText("Holdings XLS"), { target: { files: [changed] } });
  expect(screen.getByLabelText("Valuation date")).toHaveValue("2026-11-10");
  fireEvent.click(preview());
  await screen.findByText("Review · not saved");
  const data = post.mock.calls[0][1]?.body as FormData;
  expect((data.get("holdings") as File).name).toBe(changed.name);
  expect(data.get("as_of_date")).toBe("2026-11-10");
});
