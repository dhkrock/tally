// Stream a File through the CSV parser. Shared by the worker and its helpers.

import { CsvParser } from "./engine/csv";
import type { SideOptions } from "./messages";

export async function streamRows(
  file: File,
  opts: SideOptions,
  onRow: (r: string[], line: number) => void,
  progress: (bytes: number, records: number) => void,
  /** skip rows early: keep() sees the first `cols` fields of a row (see CsvParser.setFilter) */
  filter?: { cols: number; keep: (fields: string[]) => boolean },
) {
  const reader = file.stream().getReader();
  const dec = new TextDecoder(opts.encoding);
  let first = opts.hasHeader;
  const p = new CsvParser(opts.delimiter, (rec, line) => {
    if (first) { first = false; return; }
    onRow(rec, line);
  });
  // the header always gets through, or the first data row would be taken for it
  if (filter) p.setFilter(filter.cols, (f) => p.records === 0 || filter.keep(f));
  let bytes = 0, lastTick = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    p.push(dec.decode(value, { stream: true }));
    const now = performance.now();
    if (now - lastTick > 80) { lastTick = now; progress(bytes, p.records); }
  }
  p.push(dec.decode());
  p.end();
  progress(bytes, p.records);
  return { openQuoteLine: p.openQuoteLine };
}
