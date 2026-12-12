// Suggestions only. Preview remains authoritative for the workbook, account and rows.
// Both original exports use the same filename and lack a reliable valuation timestamp.
type Kind = "holdings" | "orders";
type Selection = Partial<Record<Kind, File>>;

// Read only the first BIFF8 shared-string labels in a bounded prefix. Don't open
// formulas, follow OLE pointers or inflate files. Unfamiliar layouts stay manual.
function headerType(data: DataView, start: number): Kind | undefined {
  const size = data.getUint16(start + 2, true);
  const end = start + 4 + size;
  const count = data.getUint32(start + 8, true);
  if (size < 8 || size > 8224 || end > data.byteLength || !count || count > data.getUint32(start + 4, true)) return;
  let at = start + 12;
  const labels = new Set<string>();
  for (let i = 0; i < Math.min(count, 32) && at + 3 <= end; i++) {
    const length = data.getUint16(at, true);
    const flags = data.getUint8(at + 2);
    at += 3;
    const width = 1 + flags;
    if (flags > 1 || at + length * width > end) break;
    if (length <= 48) {
      let label = "";
      for (let j = 0; j < length; ++j) {
        const offset = at + j * width;
        label += String.fromCharCode(width === 1 ? data.getUint8(offset) : data.getUint16(offset, true));
      }
      labels.add(label.trim().toLowerCase());
    }
    at += length * width;
  }
  if (!labels.has("investment")) return;
  const positions = labels.has("identifier") && labels.has("quantity held");
  const trades = labels.has("date") && labels.has("order status") && labels.has("buy/sell");
  if (positions !== trades) return positions ? "holdings" : "orders";
}

async function classify(file: File): Promise<Kind | undefined> {
  if (file.size < 1024 || file.size % 512 || file.size > 4 * 1024 * 1024) return;
  const data = new DataView(await file.slice(0, 65536).arrayBuffer());
  if (data.getUint32(0) !== 0xd0cf11e0 || data.getUint32(4) !== 0xa1b11ae1) return;
  for (let i = 512; i + 12 <= data.byteLength; ++i) {
    if (data.getUint16(i, true) === 0xfc) {
      const kind = headerType(data, i);
      if (kind) return kind;
    }
  }
}

export async function latestBarclays(files: File[]): Promise<Selection & { notice: string }> {
  if (files.length > maxFiles) throw new RangeError();
  const result: Selection = {};
  const tied = new Set<Kind>();
  let unknown = -Infinity;
  // Whole-folder selection can include older duplicates. Only inspect the first
  // time group of each type, not just the two most recent files overall.
  const candidates = files.filter(file => /\.xls$/i.test(file.name) && !file.name.startsWith("~$"));
  candidates.sort((a, b) => b.lastModified - a.lastModified);
  for (const file of candidates) {
    const time = file.lastModified;
    if (result.holdings && result.orders && time < Math.min(result.holdings.lastModified, result.orders.lastModified)) break;
    const kind = await classify(file);
    if (!kind) {
      // No remaining candidate is newer than this unidentified export.
      unknown = time;
      break;
    }
    if (!result[kind]) result[kind] = file;
    else if (result[kind].lastModified === time) tied.add(kind);
  }
  for (const key of ["holdings", "orders"] as const) {
    if (tied.has(key) || (result[key] && result[key].lastModified <= unknown)) delete result[key];
  }
  const notice = unknown > -Infinity ? "Could not identify every recent XLS. Choose the missing files manually."
    : tied.size ? "Several files have the same time. Choose the missing type manually."
    : !result.holdings && !result.orders ? "No original Barclays XLS exports found."
    : !result.holdings ? "No holdings found. Choose the holdings file below."
    : !result.orders ? "No orders found. Choose the orders file below." : "";
  return { ...result, notice };
}

// The browser grants access only via a gesture. Never cache a directory handle,
// look in subfolders, or request File objects for unrelated folder entries.
const download = /^LoadDocstore(?: ?\(\d+\))?\.xls$/i;
const maxFiles = 256;
const maxEntries = 20000;
type Directory = { values(): AsyncIterable<FileSystemFileHandle | FileSystemDirectoryHandle> };
export const pickers = globalThis as typeof globalThis & {
  showDirectoryPicker?: (options: { startIn: "downloads"; mode: "read" }) => Promise<Directory>;
  showOpenFilePicker?: (options: {
    startIn: "downloads"; multiple: true; types: { description: string; accept: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle[]>;
};

export async function pickExports() {
  const handles = await pickers.showOpenFilePicker!({
    startIn: "downloads", multiple: true,
    types: [{ description: "Barclays XLS", accept: { "application/vnd.ms-excel": [".xls"] } }],
  });
  if (handles.length > maxFiles) throw new RangeError();
  return Promise.all(handles.map(handle => handle.getFile()));
}

export async function pickFolder() {
  const directory = await pickers.showDirectoryPicker!({ startIn: "downloads", mode: "read" });
  const files: File[] = [];
  let count = 0;
  for await (const handle of directory.values()) {
    if (++count > maxEntries) throw new RangeError();
    if (handle.kind !== "file" || !download.test(handle.name)) continue;
    if (files.length >= maxFiles) throw new RangeError();
    files.push(await handle.getFile());
  }
  return files;
}

async function droppedFolder(folder: FileSystemDirectoryEntry) {
  const reader = folder.createReader();
  const files: File[] = [];
  let count = 0;
  // Chrome delivers directory entries in pages, with an empty final page.
  while (true) {
    const page = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
    if (!page.length) return files;
    count += page.length;
    if (count > maxEntries) throw new RangeError();
    for (const entry of page) {
      if (!entry.isFile || !download.test(entry.name)) continue;
      if (files.length >= maxFiles) throw new RangeError();
      files.push(await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail)));
    }
  }
}

export async function droppedExports(transfer: DataTransfer) {
  // Get the entries while the drop event still owns the drag data store.
  const items = Array.from(transfer.items ?? []).filter(item => item.kind === "file");
  const folder = items.map(item => item.webkitGetAsEntry?.()).find(entry => entry?.isDirectory);
  if (!folder) return Array.from(transfer.files);
  if (items.length !== 1) throw new Error("Choose one folder or individual files.");
  return droppedFolder(folder as FileSystemDirectoryEntry);
}
