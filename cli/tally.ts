// tally on the command line: the same engine as the web app, for scheduled jobs.
//
//   node tally.mjs ledger.csv confirms.csv
//   node tally.mjs a.csv b.csv --key trade_id --tolerance price=0.005 --out breaks.csv
//
// Exits 0 when the files are in balance, 1 when there are breaks, 2 on errors,
// so a cron job or CI step can act on the result.

import { createReadStream, createWriteStream, openSync, readSync, closeSync, statSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { CsvParser, sniffDelimiter } from "../src/engine/csv";
import { suggest, normaliseHeader } from "../src/engine/profile";
import { Reconciler, breakCount, type ColumnPair } from "../src/engine/reconcile";
import { breaksCsv, textReport } from "../src/engine/report";
import { readTable } from "../src/engine/table";
import { defaultRule, type Rule } from "../src/engine/rules";

const HELP = `usage: tally LEFT RIGHT [options]

  LEFT is the system of record, RIGHT the copy being checked.

  --key a,b             key column(s), by left-side name (default: guessed)
  --tolerance col=0.01  allowed numeric difference for a column (repeatable)
  --rule col=kind       exact | text | number | date | ignore (repeatable)
  --ignore col          don't compare this column (repeatable)
  --no-header           files have no header row; columns are "column 1", ...
  --delimiter X         field delimiter for both files (default: sniffed)
  --out FILE            write every break to FILE as CSV
  --json                print the summary as JSON instead of a report
`;

function fail(msg: string): never {
  process.stderr.write(`tally: ${msg}\n`);
  process.exit(2);
}

function peek(path: string, delimiter: string | undefined, hasHeader: boolean) {
  const fd = openSync(path, "r");
  const buf = Buffer.alloc(512 * 1024);
  const n = readSync(fd, buf, 0, buf.length, 0);
  closeSync(fd);
  const text = buf.subarray(0, n).toString("utf8");
  const d = delimiter ?? sniffDelimiter(text);
  const rows: string[][] = [];
  const p = new CsvParser(d, (r) => rows.push(r));
  p.push(text);
  if (n < buf.length) p.end();
  if (!rows.length) fail(`${path} is empty`);
  const headers = hasHeader ? rows.shift()! : rows[0].map((_, i) => `column ${i + 1}`);
  return { delimiter: d, headers, rows: rows.slice(0, 2000) };
}

async function main() {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      key: { type: "string" },
      tolerance: { type: "string", multiple: true },
      rule: { type: "string", multiple: true },
      ignore: { type: "string", multiple: true },
      "no-header": { type: "boolean" },
      delimiter: { type: "string" },
      out: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (o.help) { process.stdout.write(HELP); return 0; }
  if (positionals.length !== 2) { process.stderr.write(HELP); return 2; }
  const [lp, rp] = positionals;
  for (const p of [lp, rp]) { try { statSync(p); } catch { fail(`can't read ${p}`); } }
  const hasHeader = !o["no-header"];
  const delim = o.delimiter === "\\t" || o.delimiter === "tab" ? "\t" : o.delimiter;
  const L = peek(lp, delim, hasHeader), R = peek(rp, delim, hasHeader);
  const sug = suggest(L, R);
  const pairs: ColumnPair[] = sug.pairs.map((p) => ({ ...p }));
  const find = (name: string) => {
    const i = pairs.findIndex((p) => normaliseHeader(p.name) === normaliseHeader(name) || normaliseHeader(R.headers[p.right] ?? "") === normaliseHeader(name));
    if (i < 0) fail(`no column called "${name}" in both files (have: ${pairs.map((p) => p.name).join(", ")})`);
    return i;
  };
  const kv = (s: string) => {
    const at = s.lastIndexOf("=");
    if (at < 1) fail(`expected column=value, got "${s}"`);
    return [s.slice(0, at), s.slice(at + 1)] as const;
  };
  let key = sug.key;
  if (o.key) key = o.key.split(",").map((k) => find(k.trim()));
  for (const r of o.rule ?? []) {
    const [c, kind] = kv(r);
    if (!["exact", "text", "number", "date", "ignore"].includes(kind)) fail(`unknown rule "${kind}"`);
    pairs[find(c)].rule = defaultRule(kind as Rule["kind"]);
  }
  for (const t of o.tolerance ?? []) {
    const [c, v] = kv(t);
    const tol = Number(v);
    if (!(tol >= 0)) fail(`tolerance must be a number >= 0, got "${v}"`);
    pairs[find(c)].rule = { kind: "number", tolerance: tol };
  }
  for (const c of o.ignore ?? []) pairs[find(c)].rule = { kind: "ignore" };
  for (const k of key) pairs[k].rule = { kind: "ignore" };

  const rc = new Reconciler({
    leftKey: key.map((i) => pairs[i].left),
    rightKey: key.map((i) => pairs[i].right),
    key: sug.keyOptions,
    pairs,
    keepRows: o.out ? Infinity : 1000,
  });
  const read = (path: string, d: string, add: (r: string[], l: number) => void) =>
    readTable(createReadStream(path, { encoding: "utf8", highWaterMark: 1 << 20 }), { delimiter: d, hasHeader }, add);
  const t0 = performance.now();
  await read(lp, L.delimiter, (r, l) => rc.addLeft(r, l));
  await read(rp, R.delimiter, (r, l) => rc.addRight(r, l));
  const res = rc.finish();
  const secs = (performance.now() - t0) / 1000;

  if (o.out) {
    const w = createWriteStream(o.out);
    for (const chunk of breaksCsv(res)) w.write(chunk);
    await new Promise((ok) => w.end(ok));
  }
  if (o.json) {
    const { breaks, onlyLeftRows, onlyRightRows, duplicateRows, ...summary } = res;
    process.stdout.write(JSON.stringify({ ...summary, key: key.map((i) => pairs[i].name), breaks: breakCount(res), seconds: secs }, null, 2) + "\n");
  } else {
    process.stdout.write(textReport(res, { left: basename(lp), right: basename(rp) }) + "\n");
    process.stdout.write(`  key: ${key.map((i) => pairs[i].name).join(" + ")}   ${secs.toFixed(2)}s${o.out ? `   breaks written to ${o.out}` : ""}\n`);
  }
  return breakCount(res) === 0 ? 0 : 1;
}

main().then((code) => process.exit(code), (e) => fail(e instanceof Error ? e.message : String(e)));
