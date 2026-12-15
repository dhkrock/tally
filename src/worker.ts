// All file reading and matching happens here, off the main thread, so the
// page stays responsive while a few hundred MB stream through.

import { CsvParser, sniffDelimiter } from "./engine/csv";
import { suggest, type SidePreview } from "./engine/profile";
import { Reconciler, type ReconConfig } from "./engine/reconcile";
import { makeSample } from "./engine/sample";
import { breaksCsv } from "./engine/report";
import type { FromWorker, Preview, SideOptions, ToWorker } from "./messages";

const post = (m: FromWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

const PEEK_BYTES = 512 * 1024;
const PEEK_ROWS = 2000;

async function preview(file: File, opts?: Partial<SideOptions>): Promise<Preview> {
  const buf = await file.slice(0, PEEK_BYTES).arrayBuffer();
  // stream:true leaves a multi-byte character cut by the slice for later
  const text = new TextDecoder("utf-8").decode(buf, { stream: file.size > PEEK_BYTES });
  const delimiter = opts?.delimiter ?? sniffDelimiter(text);
  const rows: string[][] = [];
  const p = new CsvParser(delimiter, (r) => rows.push(r));
  p.push(text);
  if (file.size <= PEEK_BYTES) p.end();
  const hasHeader = opts?.hasHeader ?? looksLikeHeader(rows);
  const width = Math.max(0, ...rows.slice(0, 50).map((r) => r.length));
  const headers = hasHeader && rows.length ? rows[0] : Array.from({ length: width }, (_, i) => `column ${i + 1}`);
  return {
    name: file.name,
    size: file.size,
    delimiter,
    hasHeader,
    headers,
    rows: rows.slice(hasHeader ? 1 : 0, (hasHeader ? 1 : 0) + PEEK_ROWS),
    // NUL bytes or lots of undecodable bytes: an image, a zip, an .xlsx...
    binary: text.includes("\0") || (text.match(/\ufffd/g)?.length ?? 0) > text.length / 50,
  };
}

/** A header row has no numbers or dates where the rows below do. */
function looksLikeHeader(rows: string[][]): boolean {
  if (rows.length < 2) return true;
  const numeric = (s: string) => /^[\s$(+-]*[\d.,]+[)-]?\s*$/.test(s) || /^\d{1,4}[-/]\d{1,2}[-/]\d{1,4}/.test(s);
  const [h, ...rest] = rows.slice(0, 20);
  for (let c = 0; c < h.length; c++) {
    if (numeric(h[c])) return false;
  }
  // all text both above and below: assume a header if its cells are distinct
  const distinct = new Set(h.map((s) => s.trim().toLowerCase())).size === h.length;
  return distinct || rest.length === 0;
}

async function stream(file: File, opts: SideOptions, onRow: (r: string[], line: number) => void, progress: (bytes: number) => void) {
  const reader = file.stream().getReader();
  const dec = new TextDecoder("utf-8");
  let first = opts.hasHeader;
  const p = new CsvParser(opts.delimiter, (rec, line) => {
    if (first) { first = false; return; }
    onRow(rec, line);
  });
  let bytes = 0, lastTick = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    p.push(dec.decode(value, { stream: true }));
    const now = performance.now();
    if (now - lastTick > 80) { lastTick = now; progress(bytes); }
  }
  p.push(dec.decode());
  p.end();
  progress(bytes);
}

let cancelled = false;
let lastResult: ReturnType<Reconciler["finish"]> | null = null;

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  try {
    switch (m.type) {
      case "preview": {
        const [left, right] = await Promise.all([preview(m.left, m.leftOpts), preview(m.right, m.rightOpts)]);
        const sug = suggest(asSide(left), asSide(right));
        post({ type: "preview", left, right, suggestion: sug });
        return;
      }
      case "sample": {
        const s = makeSample(m.rows);
        const left = new File(s.left, "ledger_trades.csv", { type: "text/csv" });
        const right = new File(s.right, "dealer_confirms.csv", { type: "text/csv" });
        post({ type: "sample", left, right });
        return;
      }
      case "run": {
        cancelled = false;
        const cfg: ReconConfig = m.config;
        const rc = new Reconciler(cfg);
        const total = m.left.size + m.right.size;
        const t0 = performance.now();
        let rows = 0;
        const report = (phase: "left" | "right", done: number) => post({ type: "progress", phase, done, total, rows });
        await stream(m.left, m.leftOpts, (r, l) => { rows++; rc.addLeft(r, l); }, (b) => { report("left", b); if (cancelled) throw new Cancel(); });
        await stream(m.right, m.rightOpts, (r, l) => { rows++; rc.addRight(r, l); }, (b) => { report("right", m.left.size + b); if (cancelled) throw new Cancel(); });
        const result = rc.finish();
        lastResult = result;
        post({ type: "done", result, ms: performance.now() - t0 });
        return;
      }
      case "cancel":
        cancelled = true;
        return;
      case "export": {
        if (!lastResult) return;
        const blob = new Blob(breaksCsv(lastResult), { type: "text/csv" });
        post({ type: "export", blob });
        return;
      }
    }
  } catch (err) {
    if (err instanceof Cancel) { post({ type: "cancelled" }); return; }
    post({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};

class Cancel extends Error {}

const asSide = (p: Preview): SidePreview => ({ headers: p.headers, rows: p.rows });
