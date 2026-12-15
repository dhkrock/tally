// Turning a result into things people read or download.

import { breakCount, type ReconResult } from "./reconcile";

const csvCell = (s: string | number) => {
  const v = String(s);
  return /[",\n\r]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
};

/** Every break as one line per differing field: easy to filter in a spreadsheet. */
export function breaksCsv(r: ReconResult): string[] {
  const out = ["issue,key,left_line,right_line,column,left_value,right_value\n"];
  let buf = "";
  const line = (cells: Array<string | number>) => {
    buf += cells.map(csvCell).join(",") + "\n";
    if (buf.length > 1 << 20) { out.push(buf); buf = ""; }
  };
  for (const b of r.breaks) {
    for (const c of b.cols) line(["different", b.key, b.leftLine, b.rightLine, r.pairs[c].name, b.left[c], b.right[c]]);
  }
  for (const x of r.onlyLeftRows) line(["only in left", x.key, x.line, "", "", "", ""]);
  for (const x of r.onlyRightRows) line(["only in right", x.key, "", x.line, "", "", ""]);
  for (const d of r.duplicateRows) {
    line([`duplicate key in ${d.side}`, d.key, d.side === "left" ? d.line : "", d.side === "right" ? d.line : "", "", `first seen on line ${d.firstLine}`, ""]);
  }
  if (r.openQuote.left) line(["quote never closes in left", "", r.openQuote.left, "", "", "everything after this line was read as one value", ""]);
  if (r.openQuote.right) line(["quote never closes in right", "", "", r.openQuote.right, "", "", "everything after this line was read as one value"]);
  if (buf) out.push(buf);
  return out;
}

export const fmtInt = (n: number) => n.toLocaleString("en-US");

export function fmtNum(n: number) {
  const abs = Math.abs(n);
  const digits = abs !== 0 && abs < 1 ? 4 : 2;
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** A plain-text report, the kind that used to come off a line printer. */
export function textReport(r: ReconResult, names: { left: string; right: string }, width = 78): string {
  const rule = "-".repeat(width);
  const row = (label: string, value: string) => `  ${label.padEnd(width - 4 - value.length, ".")}${value}`;
  const lines: string[] = [];
  const total = breakCount(r);
  lines.push(rule);
  lines.push(`  TALLY  reconciliation`);
  lines.push(`  left   ${names.left}`);
  lines.push(`  right  ${names.right}`);
  lines.push(rule);
  lines.push(row("rows in left", fmtInt(r.leftRows)));
  lines.push(row("rows in right", fmtInt(r.rightRows)));
  lines.push(row("matched exactly", fmtInt(r.matched)));
  lines.push(row("matched by key, values differ", fmtInt(r.mismatched)));
  lines.push(row("only in left", fmtInt(r.onlyLeft)));
  lines.push(row("only in right", fmtInt(r.onlyRight)));
  lines.push(row("duplicate keys", fmtInt(r.duplicates)));
  if (r.blankKeys.left || r.blankKeys.right) lines.push(row("rows with a blank key", fmtInt(r.blankKeys.left + r.blankKeys.right)));
  for (const side of ["left", "right"] as const) {
    if (r.openQuote[side]) lines.push(`  ${side} line ${fmtInt(r.openQuote[side])} opens a quote that never closes; the rest of the file was read as one value`);
  }
  lines.push(rule);
  const diffCols = r.pairs.map((p, i) => ({ p, i })).filter(({ i }) => r.perColumn[i] > 0);
  if (diffCols.length) {
    lines.push("  differences by column");
    for (const { p, i } of diffCols) {
      const d = r.maxDelta[i];
      lines.push(row(`${p.name}${d !== null ? `  (largest ${d > 0 ? "+" : ""}${fmtNum(d)})` : ""}`, fmtInt(r.perColumn[i])));
    }
    lines.push(rule);
  }
  if (r.totals.length) {
    lines.push(`  ${"control totals".padEnd(20)}${"left".padStart(19)}${"right".padStart(19)}${"difference".padStart(18)}`);
    for (const t of r.totals) {
      const diff = t.right - t.left;
      lines.push(`  ${t.name.slice(0, 20).padEnd(20)}${fmtNum(t.left).padStart(19)}${fmtNum(t.right).padStart(19)}${fmtNum(diff).padStart(18)}`);
    }
    lines.push(rule);
  }
  lines.push(total === 0 ? "  IN BALANCE" : `  OUT OF BALANCE: ${fmtInt(total)} ${total === 1 ? "row needs" : "rows need"} a look`);
  if (r.truncated) lines.push("  (detail lists were capped; the counts above are exact)");
  lines.push(rule);
  return lines.join("\n");
}
