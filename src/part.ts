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
    let rows = 0;
    await streamRows(m.left, m.leftOpts, (r, l) => { rows++; rc.addLeft(r, l); }, (b) => post({ type: "progress", done: b, rows }));
    await streamRows(m.right, m.rightOpts, (r, l) => { rows++; rc.addRight(r, l); }, (b) => post({ type: "progress", done: m.left.size + b, rows }));
    post({ type: "done", result: rc.finish(), extra: rc.extra() });
  } catch (err) {
    post({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
