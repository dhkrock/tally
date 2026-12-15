// Read a whole delimited file from a stream of text, header first.

import { CsvParser } from "./csv";

export interface ReadOptions {
  delimiter: string;
  hasHeader: boolean;
}

/**
 * Parse chunks into rows. Calls onHeader once (with generated names when the
 * file has no header row), then onRow for every data row. Returns the count.
 */
export async function readTable(
  chunks: AsyncIterable<string> | Iterable<string>,
  opts: ReadOptions,
  onRow: (row: string[], line: number) => void,
  onHeader?: (headers: string[]) => void,
  /** told the line of a row whose quote never closes (see CsvParser.openQuoteLine) */
  onOpenQuote?: (line: number) => void,
): Promise<number> {
  let first = true;
  let rows = 0;
  const p = new CsvParser(opts.delimiter, (rec, line) => {
    if (first) {
      first = false;
      if (opts.hasHeader) { onHeader?.(rec); return; }
      onHeader?.(rec.map((_, i) => `column ${i + 1}`));
    }
    rows++;
    onRow(rec, line);
  });
  for await (const c of chunks) p.push(c);
  p.end();
  if (p.openQuoteLine) onOpenQuote?.(p.openQuoteLine);
  return rows;
}
