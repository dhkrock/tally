// How fast is a reconcile? Generates the sample at a few sizes, then times
// parsing + matching both files, the same code path the browser worker runs.
import { makeSample } from "../src/engine/sample";
import { readTable } from "../src/engine/table";
import { suggest } from "../src/engine/profile";
import { Reconciler, breakCount } from "../src/engine/reconcile";
import { CsvParser } from "../src/engine/csv";

const sizes = process.argv.slice(2).map(Number).filter(Boolean);
for (const n of sizes.length ? sizes : [100_000, 1_000_000]) {
  const s = makeSample(n);
  const bytes = [...s.left, ...s.right].reduce((a, c) => a + c.length, 0);
  // profile from the first 2,000 rows, as the app does
  const peek = (chunks: string[]) => {
    const rows: string[][] = [];
    const p = new CsvParser(",", (r) => rows.push(r));
    p.push(chunks[0] + (chunks[1] ?? "").slice(0, 400_000));
    return { headers: rows[0], rows: rows.slice(1, 2001) };
  };
  const sug = suggest(peek(s.left), peek(s.right));
  const pairs = sug.pairs.map((p, i) => (sug.key.includes(i) ? { ...p, rule: { kind: "ignore" as const } } : p));
  global.gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const rc = new Reconciler({ leftKey: sug.key.map((i) => pairs[i].left), rightKey: sug.key.map((i) => pairs[i].right), key: sug.keyOptions, pairs });
  await readTable(s.left, { delimiter: ",", hasHeader: true }, (r, l) => rc.addLeft(r, l));
  const t1 = performance.now();
  global.gc?.();
  const heapPeak = process.memoryUsage().heapUsed;
  await readTable(s.right, { delimiter: ",", hasHeader: true }, (r, l) => rc.addRight(r, l));
  const r = rc.finish();
  const t2 = performance.now();
  console.log(
    `${n.toLocaleString()} rows a side, ${(bytes / 1e6).toFixed(0)} MB of CSV: ` +
    `left ${((t1 - t0) / 1000).toFixed(2)}s, right ${((t2 - t1) / 1000).toFixed(2)}s, ` +
    `total ${((t2 - t0) / 1000).toFixed(2)}s (${Math.round((n * 2) / ((t2 - t0) / 1000)).toLocaleString()} rows/s), ` +
    `heap after left ~${Math.round((heapPeak - heap0) / 1e6)} MB, ${breakCount(r)} breaks`,
  );
}
