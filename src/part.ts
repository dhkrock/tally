// One of several helpers started by the worker for a big run. Each reads both
// files in full (reading is the cheap part) but only matches the keys that
// hash to it, so the expensive part is split across the machine's cores.
// The worker merges what they send back.

import { Reconciler } from "./engine/reconcile";
import { streamRows } from "./read";
import type { PartFrom, PartTo } from "./messages";

const post = (m: PartFrom) => (self as unknown as Worker).postMessage(m);

self.onmessage = async (e: MessageEvent<PartTo>) => {
  const m = e.data;
  try {
    const rc = new Reconciler(m.config, { index: m.index, count: m.count });
    // rows whose key belongs to another helper are dropped after reading just the key
    const only = (side: "left" | "right") => ({ cols: rc.keyWidth(side), keep: (f: string[]) => rc.ownsRow(f, side) });
    const header = (o: { hasHeader: boolean }) => (o.hasHeader ? 1 : 0);
    let leftRows = 0;
    const L = await streamRows(m.left, m.leftOpts, (r, l) => rc.addLeft(r, l), (b, n) => post({ type: "progress", done: b, rows: (leftRows = n - header(m.leftOpts)) }), only("left"));
    const R = await streamRows(m.right, m.rightOpts, (r, l) => rc.addRight(r, l), (b, n) => post({ type: "progress", done: m.left.size + b, rows: leftRows + n - header(m.rightOpts) }), only("right"));
    const result = rc.finish();
    result.openQuote = { left: L.openQuoteLine, right: R.openQuoteLine };
    post({ type: "done", result, extra: rc.extra() });
  } catch (err) {
    post({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
