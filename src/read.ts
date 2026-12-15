// Stream a File through the CSV parser. Shared by the worker and its helpers.

import { CsvParser } from "./engine/csv";
import type { SideOptions } from "./messages";

export async function streamRows(
  file: File,
  opts: SideOptions,
  onRow: (r: string[], line: number) => void,
  progress: (bytes: number) => void,
) {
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
