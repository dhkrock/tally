// Makes some blocks of the sample data for the worker, so a big sample is
// generated on every core at once. Sends each block back as UTF-8 bytes.

import { makeBlock } from "./engine/sample";
import type { GenFrom, GenTo } from "./messages";

self.onmessage = (e: MessageEvent<GenTo>) => {
  const { rows, blocks } = e.data;
  const enc = new TextEncoder();
  for (const b of blocks) {
    const blk = makeBlock(rows, b);
    const left = enc.encode(blk.left.join("")), right = enc.encode(blk.right.join(""));
    const msg: GenFrom = { block: b, left, right };
    (self as unknown as Worker).postMessage(msg, [left.buffer, right.buffer]);
  }
};
