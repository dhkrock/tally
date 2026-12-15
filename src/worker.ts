// All file reading and matching happens here, off the main thread, so the
// page stays responsive while a few hundred MB stream through.

import { CsvParser, sniffDelimiter } from "./engine/csv";
import { detectEncoding } from "./engine/encoding";
import { suggest, type SidePreview } from "./engine/profile";
import { mergeResults, Reconciler, type PartExtra, type ReconResult } from "./engine/reconcile";
import { blockCount, HEADER_LEFT, HEADER_RIGHT, makeSample } from "./engine/sample";
import { streamRows } from "./read";
import type { FromWorker, GenFrom, GenTo, PartFrom, PartTo, Preview, SideOptions, ToWorker } from "./messages";

const post = (m: FromWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

const PEEK_BYTES = 512 * 1024;
const PEEK_ROWS = 2000;

async function preview(file: File, opts?: Partial<SideOptions>): Promise<Preview> {
  // read more when the first two rows don't fit (a very wide header, a huge first cell)
  for (let want = PEEK_BYTES; ; want *= 4) {
    const pv = await peek(file, want, opts);
    if (pv.complete || pv.rows.length >= 2 || want >= 64e6) return pv.preview;
  }
}

async function peek(file: File, bytes: number, opts?: Partial<SideOptions>) {
  const buf = new Uint8Array(await file.slice(0, bytes).arrayBuffer());
  const complete = file.size <= bytes;
  const encoding = detectEncoding(buf);
  // stream:true leaves a multi-byte character cut by the slice for later
  const text = new TextDecoder(encoding).decode(buf, { stream: !complete });
  const delimiter = opts?.delimiter ?? sniffDelimiter(text);
  const rows: string[][] = [];
  const p = new CsvParser(delimiter, (r) => rows.push(r));
  p.push(text);
  if (complete) p.end();
  const hasHeader = opts?.hasHeader ?? looksLikeHeader(rows);
  const width = Math.max(0, ...rows.slice(0, 50).map((r) => r.length));
  const headers = hasHeader && rows.length ? rows[0] : Array.from({ length: width }, (_, i) => `column ${i + 1}`);
  const preview: Preview = {
    name: file.name,
    size: file.size,
    delimiter,
    hasHeader,
    encoding,
    headers,
    rows: rows.slice(hasHeader ? 1 : 0, (hasHeader ? 1 : 0) + PEEK_ROWS),
    binary: looksBinary(text),
  };
  return { preview, complete, rows };
}

/** NUL bytes, or more than a sprinkling of control characters: an image, a zip, an .xlsx... */
function looksBinary(text: string) {
  if (text.includes("\0")) return true;
  let odd = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 0xfffd || (c >= 0x7f && c < 0xa0)) odd++;
  }
  return odd > text.length / 100;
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

/**
 * How many helpers to split a run over. Below ~8 MB starting them costs more
 * than it saves. One per core, up to 6: every helper re-reads both files, so
 * past four or so an extra core buys little and costs memory (phones too).
 */
function partsFor(bytes: number, cap?: number) {
  if (typeof Worker === "undefined" || bytes < 8e6) return 1;
  const cores = (self.navigator as Navigator | undefined)?.hardwareConcurrency || 2;
  return Math.max(1, Math.min(6, cores, cap ?? Infinity));
}

/** The sample's two files as parts for a Blob, made on several cores when it's big. */
async function sampleParts(rows: number, cap?: number): Promise<[BlobPart[], BlobPart[]]> {
  const blocks = blockCount(rows);
  const count = Math.min(blocks, partsFor(rows * 120, cap));
  if (count > 1 && blocks >= 4) {
    try {
      const [left, right] = await generateOnCores(rows, blocks, count);
      return [[HEADER_LEFT, ...left], [HEADER_RIGHT, ...right]];
    } catch {
      // fall through and make it here
    }
  }
  const s = makeSample(rows);
  return [s.left, s.right];
}

function generateOnCores(rows: number, blocks: number, count: number): Promise<[Uint8Array<ArrayBuffer>[], Uint8Array<ArrayBuffer>[]]> {
  const left: Uint8Array<ArrayBuffer>[] = new Array(blocks), right: Uint8Array<ArrayBuffer>[] = new Array(blocks);
  const workers: Worker[] = [];
  const end = () => workers.forEach((w) => w.terminate());
  return new Promise((resolve, reject) => {
    let got = 0;
    try {
      for (let i = 0; i < count; i++) {
        const w = new Worker(new URL("./gen.ts", import.meta.url), { type: "module" });
        workers.push(w);
        w.onmessage = (e: MessageEvent<GenFrom>) => {
          left[e.data.block] = e.data.left as Uint8Array<ArrayBuffer>;
          right[e.data.block] = e.data.right as Uint8Array<ArrayBuffer>;
          if (++got === blocks) { end(); resolve([left, right]); }
        };
        w.onerror = () => { end(); reject(new HelperFailed()); };
        // deal the blocks out in turn so every core finishes at about the same time
        const job: GenTo = { rows, blocks: Array.from({ length: blocks }, (_, b) => b).filter((b) => b % count === i) };
        w.postMessage(job);
      }
    } catch {
      end();
      reject(new HelperFailed());
    }
  });
}

type Run = Extract<ToWorker, { type: "run" }>;

/** The whole run in this worker, one row at a time. */
async function runHere(m: Run, report: (phase: "left" | "right", done: number, rows: number) => void) {
  const rc = new Reconciler(m.config);
  let rows = 0;
  const L = await streamRows(m.left, m.leftOpts, (r, l) => { rows++; rc.addLeft(r, l); }, (b) => report("left", b, rows));
  const R = await streamRows(m.right, m.rightOpts, (r, l) => { rows++; rc.addRight(r, l); }, (b) => report("right", m.left.size + b, rows));
  const res = rc.finish();
  res.openQuote = { left: L.openQuoteLine, right: R.openQuoteLine };
  return res;
}

/** The run split by key over `count` helpers, then merged. */
function runSplit(m: Run, count: number, report: (phase: "left" | "right", done: number, rows: number) => void): Promise<ReconResult> {
  return new Promise((resolve, reject) => {
    const workers: Worker[] = [];
    const done = new Array<number>(count).fill(0), rows = new Array<number>(count).fill(0);
    const results: ReconResult[] = new Array(count), extras: PartExtra[] = new Array(count);
    let finished = 0, over = false;
    const end = () => { over = true; workers.forEach((w) => w.terminate()); };
    let lastTick = 0;
    for (let i = 0; i < count; i++) {
      let w: Worker;
      try {
        w = new Worker(new URL("./part.ts", import.meta.url), { type: "module" });
      } catch {
        end();
        reject(new HelperFailed());
        return;
      }
      workers.push(w);
      w.onmessage = (e: MessageEvent<PartFrom>) => {
        if (over) return;
        const msg = e.data;
        if (msg.type === "progress") {
          done[i] = msg.done; rows[i] = msg.rows;
          const now = performance.now();
          if (now - lastTick > 80) {
            lastTick = now;
            // the slowest helper is how far along the run really is
            let slow = 0;
            for (let k = 1; k < count; k++) if (done[k] < done[slow]) slow = k;
            report(done[slow] < m.left.size ? "left" : "right", done[slow], rows[slow]);
          }
        } else if (msg.type === "done") {
          results[i] = msg.result; extras[i] = msg.extra;
          if (++finished === count) { end(); resolve(mergeResults(results, extras, m.config.keepRows ?? 50_000)); }
        } else {
          end();
          reject(new Error(msg.message));
        }
      };
      w.onerror = () => { if (!over) { end(); reject(new HelperFailed()); } };
      const job: PartTo = { left: m.left, right: m.right, leftOpts: m.leftOpts, rightOpts: m.rightOpts, config: m.config, index: i, count };
      w.postMessage(job);
    }
  });
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  try {
    switch (m.type) {
      case "preview": {
        const [left, right] = await Promise.all([preview(m.left, m.leftOpts), preview(m.right, m.rightOpts)]);
        const sug = suggest(asSide(left), asSide(right));
        post({ type: "preview", id: m.id, left, right, suggestion: sug });
        return;
      }
      case "sample": {
        const [l, r] = await sampleParts(m.rows, m.cores);
        const left = new File(l, "ledger_trades.csv", { type: "text/csv" });
        const right = new File(r, "dealer_confirms.csv", { type: "text/csv" });
        post({ type: "sample", id: m.id, left, right });
        return;
      }
      case "run": {
        const total = m.left.size + m.right.size;
        const t0 = performance.now();
        const report = (phase: "left" | "right", done: number, rows: number) => post({ type: "progress", id: m.id, phase, done, total, rows });
        const count = partsFor(total, m.cores);
        let result: ReconResult;
        try {
          result = count > 1 ? await runSplit(m, count, report) : await runHere(m, report);
        } catch (err) {
          // a browser that won't start workers from a worker: do it all here
          if (count === 1 || !(err instanceof HelperFailed)) throw err;
          result = await runHere(m, report);
        }
        post({ type: "done", id: m.id, result, ms: performance.now() - t0 });
        return;
      }
    }
  } catch (err) {
    post({ type: "error", id: m.id, message: err instanceof Error ? err.message : String(err) });
  }
};

class HelperFailed extends Error {}

const asSide = (p: Preview): SidePreview => ({ headers: p.headers, rows: p.rows });
