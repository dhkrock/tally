// Reconcile two tables by key.
//
// The left side is the system of record. Its rows go into a hash map by key;
// the right side then streams past, and each right row is looked up, compared
// column by column, and crossed off. Whatever is left in the map at the end
// was never seen on the right. One pass over each file, memory proportional
// to the left side only.

import { normaliseKeyPart, numericDelta, parseNumber, same, type KeyOptions, type Rule } from "./rules";

export interface ColumnPair {
  name: string;
  left: number; // column index in the left file
  right: number; // column index in the right file
  rule: Rule;
  /** add this column up on both sides (control totals). Defaults to number columns. */
  total?: boolean;
}

export interface ReconConfig {
  leftKey: number[];
  rightKey: number[];
  key: KeyOptions;
  pairs: ColumnPair[];
  /** keep at most this many detail rows per category (counts stay exact) */
  keepRows?: number;
}

export interface Break {
  key: string;
  leftLine: number;
  rightLine: number;
  left: string[]; // values for each pair, in pair order
  right: string[];
  cols: number[]; // indexes into pairs that differ
}

export interface OneSided {
  key: string;
  line: number;
  values: string[]; // values for each pair
}

export interface Duplicate {
  side: "left" | "right";
  key: string;
  line: number;
  firstLine: number;
}

export interface Totals {
  name: string;
  left: number;
  right: number;
  leftCount: number; // how many values parsed as numbers
  rightCount: number;
}

export interface ReconResult {
  leftRows: number;
  rightRows: number;
  matched: number;
  mismatched: number;
  onlyLeft: number;
  onlyRight: number;
  duplicates: number;
  blankKeys: { left: number; right: number };
  perColumn: number[]; // break count for each pair
  maxDelta: Array<number | null>; // largest numeric difference seen per pair
  totals: Totals[];
  breaks: Break[];
  onlyLeftRows: OneSided[];
  onlyRightRows: OneSided[];
  duplicateRows: Duplicate[];
  truncated: boolean;
  pairs: Array<{ name: string; rule: Rule }>;
}

interface Held {
  vals: string; // the left values for each pair, joined with SEP (one string is far lighter than an array)
  line: number;
}

const SEP = "\u0001"; // can't appear in a key part or value we care about

export class Reconciler {
  private held = new Map<string, Held>();
  private seenRight = new Map<string, number>(); // key -> first line
  private keep: number;
  private active: number[]; // pairs that are compared at all
  private numeric: number[];
  /** where each key column sits among the pairs (empty if a key column isn't paired) */
  private keyPairs: number[];
  readonly r: ReconResult;
  private done = false;

  constructor(private cfg: ReconConfig) {
    if (!cfg.leftKey.length || cfg.leftKey.length !== cfg.rightKey.length) {
      throw new Error("pick the same number of key columns on both sides");
    }
    this.keep = cfg.keepRows ?? 50_000;
    this.active = cfg.pairs.map((p, i) => (p.rule.kind === "ignore" ? -1 : i)).filter((i) => i >= 0);
    const kp = cfg.leftKey.map((c) => cfg.pairs.findIndex((p) => p.left === c));
    this.keyPairs = kp.every((i) => i >= 0) ? kp : [];
    this.numeric = cfg.pairs.map((p, i) => ((p.total ?? p.rule.kind === "number") ? i : -1)).filter((i) => i >= 0);
    this.r = {
      leftRows: 0, rightRows: 0, matched: 0, mismatched: 0, onlyLeft: 0, onlyRight: 0, duplicates: 0,
      blankKeys: { left: 0, right: 0 },
      perColumn: cfg.pairs.map(() => 0),
      maxDelta: cfg.pairs.map(() => null),
      totals: this.numeric.map((i) => ({ name: cfg.pairs[i].name, left: 0, right: 0, leftCount: 0, rightCount: 0 })),
      breaks: [], onlyLeftRows: [], onlyRightRows: [], duplicateRows: [],
      truncated: false,
      pairs: cfg.pairs.map((p) => ({ name: p.name, rule: p.rule })),
    };
  }

  private keyOf(row: string[], cols: number[]): string | null {
    let k = "", blank = true;
    for (let i = 0; i < cols.length; i++) {
      const part = normaliseKeyPart(row[cols[i]] ?? "", this.cfg.key);
      if (part !== "") blank = false;
      k = i ? k + SEP + part : part;
    }
    return blank ? null : k;
  }

  private showKey(row: string[], cols: number[]) {
    return cols.map((c) => (row[c] ?? "").trim()).join(" · ");
  }

  private values(row: string[], side: "left" | "right") {
    return this.cfg.pairs.map((p) => row[p[side]] ?? "");
  }

  private addTotals(row: string[], side: "left" | "right") {
    for (let t = 0; t < this.numeric.length; t++) {
      const raw = row[this.cfg.pairs[this.numeric[t]][side]];
      if (raw === undefined) continue;
      const v = parseNumber(raw, (this.cfg.pairs[this.numeric[t]].rule as { decimalComma?: boolean }).decimalComma);
      if (Number.isNaN(v)) continue;
      const tot = this.r.totals[t];
      if (side === "left") { tot.left += v; tot.leftCount++; } else { tot.right += v; tot.rightCount++; }
    }
  }

  private note<T>(list: T[], item: () => T) {
    if (list.length < this.keep) list.push(item());
    else this.r.truncated = true;
  }

  /** Feed every left row before any right row. */
  addLeft(row: string[], line: number) {
    if (this.r.rightRows) throw new Error("all left rows must come before the right ones");
    this.r.leftRows++;
    this.addTotals(row, "left");
    const key = this.keyOf(row, this.cfg.leftKey);
    if (key === null) { this.r.blankKeys.left++; return; }
    const prev = this.held.get(key);
    if (prev) {
      this.r.duplicates++;
      this.note(this.r.duplicateRows, () => ({ side: "left" as const, key: this.showKey(row, this.cfg.leftKey), line, firstLine: prev.line }));
      return;
    }
    this.held.set(key, { vals: this.values(row, "left").join(SEP), line });
  }

  addRight(row: string[], line: number) {
    this.r.rightRows++;
    this.addTotals(row, "right");
    const key = this.keyOf(row, this.cfg.rightKey);
    if (key === null) { this.r.blankKeys.right++; return; }
    const first = this.seenRight.get(key);
    if (first !== undefined) {
      this.r.duplicates++;
      this.note(this.r.duplicateRows, () => ({ side: "right" as const, key: this.showKey(row, this.cfg.rightKey), line, firstLine: first }));
      return;
    }
    this.seenRight.set(key, line);
    const held = this.held.get(key);
    if (!held) {
      this.r.onlyRight++;
      this.note(this.r.onlyRightRows, () => ({ key: this.showKey(row, this.cfg.rightKey), line, values: this.values(row, "right") }));
      return;
    }
    this.held.delete(key);
    const pairs = this.cfg.pairs;
    const leftVals = held.vals.split(SEP);
    let cols: number[] | null = null;
    for (const i of this.active) {
      const p = pairs[i];
      const a = leftVals[i], b = row[p.right] ?? "";
      if (same(p.rule, a, b)) continue;
      (cols ??= []).push(i);
      this.r.perColumn[i]++;
      if (p.rule.kind === "number") {
        const d = numericDelta(a, b, p.rule.decimalComma);
        if (d !== null && (this.r.maxDelta[i] === null || Math.abs(d) > Math.abs(this.r.maxDelta[i]!))) this.r.maxDelta[i] = d;
      }
    }
    if (!cols) { this.r.matched++; return; }
    this.r.mismatched++;
    const c = cols;
    this.note(this.r.breaks, () => ({
      key: this.showKey(held.vals.split(SEP), this.keyPairs) || this.showKey(row, this.cfg.rightKey),
      leftLine: held.line,
      rightLine: line,
      left: leftVals,
      right: this.values(row, "right"),
      cols: c,
    }));
  }

  finish(): ReconResult {
    if (this.done) return this.r;
    this.done = true;
    const keyPairs = this.keyPairs;
    for (const [k, h] of this.held) {
      this.r.onlyLeft++;
      this.note(this.r.onlyLeftRows, () => {
        const values = h.vals.split(SEP);
        const key = keyPairs.length ? this.showKey(values, keyPairs) : k.split(SEP).join(" · ");
        return { key, line: h.line, values };
      });
    }
    this.held.clear();
    this.seenRight.clear();
    return this.r;
  }
}

/** Total rows with a problem of any kind. Zero means the two sides agree. */
export function breakCount(r: ReconResult) {
  return r.mismatched + r.onlyLeft + r.onlyRight + r.duplicates + r.blankKeys.left + r.blankKeys.right;
}
