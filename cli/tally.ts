// tally on the command line: the same engine as the web app, for scheduled jobs.
//
//   node tally.mjs ledger.csv confirms.csv
//   node tally.mjs a.csv b.csv --key trade_id --tolerance price=0.005 --out breaks.csv
//
// Exits 0 when the files are in balance, 1 when there are breaks, 2 on errors,
// so a cron job or CI step can act on the result.

import { once } from "node:events";
import { finished } from "node:stream/promises";
import { createReadStream, createWriteStream, openSync, readSync, closeSync, statSync, writeSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { CsvParser, sniffDelimiter } from "../src/engine/csv";
import { detectEncoding, type Encoding } from "../src/engine/encoding";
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
  writeSync(2, `tally: ${msg}\n`); // synchronous, so the message is out before we exit
  process.exit(2);
}

function peek(path: string, delimiter: string | undefined, hasHeader: boolean) {
  let size = 512 * 1024, n: number, buf: Buffer, text: string, encoding: Encoding, d: string;
  const rows: string[][] = [];
  // read more when the first two rows don't fit (a very wide header, a huge first cell)
  for (;;) {
    const fd = openSync(path, "r");
    buf = Buffer.alloc(size);
    n = readSync(fd, buf, 0, size, 0);
    closeSync(fd);
    encoding = detectEncoding(buf.subarray(0, n));
    text = new TextDecoder(encoding).decode(buf.subarray(0, n), { stream: n === size });
    d = delimiter ?? sniffDelimiter(text);
    rows.length = 0;
    const p = new CsvParser(d, (r) => rows.push(r));
    p.push(text);
    if (n < size) { p.end(); break; }
    if (rows.length >= 2 || size >= 64e6) break;
    size *= 4;
  }
  if (n === 0 || !text.trim()) fail(`${path} is empty`);
  if (!rows.length) fail(`${path}: couldn't find the end of the first row in the first 64 MB`);
  const headers = hasHeader ? rows.shift()! : rows[0].map((_, i) => `column ${i + 1}`);
  return { delimiter: d, encoding, headers, rows: rows.slice(0, 2000) };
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
  for (const p of [lp, rp]) {
    let st;
    try { st = statSync(p); } catch { fail(`can't read ${p}`); }
    if (!st.isFile()) fail(`${p} is a folder, not a file`);
  }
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
  if (o.key !== undefined) key = o.key.split(",").map((k) => find(k.trim()));
  for (const r of o.rule ?? []) {
    const [c, kind] = kv(r);
    if (!["exact", "text", "number", "date", "ignore"].includes(kind)) fail(`unknown rule "${kind}"`);
    pairs[find(c)].rule = defaultRule(kind as Rule["kind"]);
  }
  for (const t of o.tolerance ?? []) {
    const [c, v] = kv(t);
    const tol = v.trim() === "" ? NaN : Number(v);
    if (!(tol >= 0 && tol < Infinity)) fail(`tolerance must be a number >= 0, got "${v}"`);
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
  const openQuote = { left: 0, right: 0 };
  const read = (path: string, d: string, enc: Encoding, side: "left" | "right", add: (r: string[], l: number) => void) =>
    readTable(decode(createReadStream(path, { highWaterMark: 1 << 20 }), enc), { delimiter: d, hasHeader }, add, undefined, (line) => (openQuote[side] = line));
  const t0 = performance.now();
  await read(lp, L.delimiter, L.encoding, "left", (r, l) => rc.addLeft(r, l));
  await read(rp, R.delimiter, R.encoding, "right", (r, l) => rc.addRight(r, l));
  const res = rc.finish();
  res.openQuote = openQuote;
  const secs = (performance.now() - t0) / 1000;

  // set now, so a reader that stops early (tally a b | head) still sees the right status
  process.exitCode = breakCount(res) === 0 ? 0 : 1;
  if (o.out) {
    try {
      const w = createWriteStream(o.out);
      for (const chunk of breaksCsv(res)) if (!w.write(chunk)) await once(w, "drain");
      w.end();
      await finished(w);
    } catch (e) {
      fail(`can't write ${o.out} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
    }
  }
  if (o.json) {
    const { breaks, onlyLeftRows, onlyRightRows, duplicateRows, ...summary } = res;
    process.stdout.write(JSON.stringify({ ...summary, key: key.map((i) => pairs[i].name), breaks: breakCount(res), seconds: secs }, null, 2) + "\n");
  } else {
    process.stdout.write(textReport(res, { left: basename(lp), right: basename(rp) }) + "\n");
    const short = (h: string | undefined) => (h ?? "").length > 40 ? `${h!.slice(0, 37)}...` : h ?? "";
    process.stdout.write(`  key: ${key.map((i) => short(pairs[i].name)).join(" + ")}   ${secs.toFixed(2)}s${o.out ? `   breaks written to ${o.out}` : ""}\n`);
    // say what was matched up when it isn't obvious from the names, and what was left out
    const renamed = pairs.filter((p) => normaliseHeader(L.headers[p.left] ?? "") !== normaliseHeader(R.headers[p.right] ?? ""));
    if (renamed.length) process.stdout.write(`  paired: ${renamed.map((p) => `${short(L.headers[p.left])} = ${short(R.headers[p.right])}`).join(", ")}\n`);
    const unpaired = (side: "left" | "right", headers: string[]) => {
      const left = headers.filter((_, i) => !pairs.some((p) => p[side] === i));
      if (left.length) process.stdout.write(`  not compared, only in ${side}: ${left.map(short).join(", ")}\n`);
    };
    unpaired("left", L.headers);
    unpaired("right", R.headers);
  }
  return breakCount(res) === 0 ? 0 : 1;
}

async function* decode(bytes: AsyncIterable<Buffer>, encoding: Encoding) {
  const dec = new TextDecoder(encoding);
  for await (const b of bytes) yield dec.decode(b, { stream: true });
  yield dec.decode();
}

// the reader went away (tally a b | head): stop quietly, like other command line tools
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(process.exitCode ?? 0);
  fail(e.message);
});

// exitCode rather than exit(): exit() can cut off output still on its way down a pipe
main().then((code) => { process.exitCode = code; }, (e) => fail(e instanceof Error ? e.message : String(e)));
