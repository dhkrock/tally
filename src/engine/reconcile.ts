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
  /** line where a row opens a quote that never closes (0: none). The rest of that file went into one field. */
  openQuote: { left: number; right: number };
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

class Held {
  /** right-hand line this key was matched on; -1 while it hasn't been */
  rightLine = -1;
  constructor(
    public vals: string, // the left values for each pair, joined with SEP (one string is far lighter than an array)
    public line: number,
  ) {}
}

const SEP = "\u0001"; // can't appear in a key part or value we care about

/** Which share of the keys a Reconciler handles when several run side by side. */
export interface Partition {
  index: number;
  count: number;
}

/** A cheap, stable string hash (FNV-1a) to spread keys over partitions. */
export function keyHash(k: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < k.length; i++) {
    h ^= k.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Compensated (Neumaier) running sum. Adding a million amounts one by one in
 * plain floating point drifts by fractions of a cent; this stays on the exact
 * figure, and two partial sums can be combined without losing anything.
 */
export class Sum {
  s = 0;
  c = 0;
  add(v: number) {
    const t = this.s + v;
    this.c += Math.abs(this.s) >= Math.abs(v) ? this.s - t + v : v - t + this.s;
    this.s = t;
  }
  addSum(o: { s: number; c: number }) {
    this.add(o.s);
    this.c += o.c;
  }
  get value() {
    return this.s + this.c;
  }
}

/** What a partition hands back besides its result, so results can be merged exactly. */
export interface PartExtra {
  totals: Array<{ left: { s: number; c: number }; right: { s: number; c: number } }>;
  maxDeltaLine: number[];
}

export class Reconciler {
  // Every left key, in file order. A right row that matches marks its entry
  // rather than deleting it, so one lookup answers "is it on the left?" and
  // "have we seen it on the right already?". Big maps are slow to touch
  // (each lookup is a cache miss), so this halves the work per right row.
  private held = new Map<string, Held>();
  private onlyRightSeen = new Map<string, number>(); // right keys not on the left -> first line
  private keep: number;
  private active: number[]; // pairs that are compared at all
  private numeric: number[];
  /** where each key column sits among the pairs (empty if a key column isn't paired) */
  private keyPairs: number[];
  readonly r: ReconResult;
  private done = false;
  private sawRight = false;
  private sums: Array<{ left: Sum; right: Sum }>;
  /** right-hand line where each column's largest difference was seen (ties go to the earliest) */
  readonly maxDeltaLine: number[];

  constructor(private cfg: ReconConfig, private part?: Partition) {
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
      openQuote: { left: 0, right: 0 },
      perColumn: cfg.pairs.map(() => 0),
      maxDelta: cfg.pairs.map(() => null),
      totals: this.numeric.map((i) => ({ name: cfg.pairs[i].name, left: 0, right: 0, leftCount: 0, rightCount: 0 })),
      breaks: [], onlyLeftRows: [], onlyRightRows: [], duplicateRows: [],
      truncated: false,
      pairs: cfg.pairs.map((p) => ({ name: p.name, rule: p.rule })),
    };
    this.sums = this.numeric.map(() => ({ left: new Sum(), right: new Sum() }));
    this.maxDeltaLine = cfg.pairs.map(() => -1);
  }

  /** Is this row's key ours? Rows with a blank key all belong to partition 0. */
  private owns(key: string | null) {
    const p = this.part;
    if (!p || p.count === 1) return true;
    return key === null ? p.index === 0 : keyHash(key) % p.count === p.index;
  }

  /** Would this row be handled here? Only needs the row up to its last key column. */
  ownsRow(row: string[], side: "left" | "right") {
    return this.owns(this.keyOf(row, side === "left" ? this.cfg.leftKey : this.cfg.rightKey));
  }

  /** How many leading columns ownsRow needs to see. */
  keyWidth(side: "left" | "right") {
    return Math.max(...(side === "left" ? this.cfg.leftKey : this.cfg.rightKey)) + 1;
  }

  /** Exact partial totals and tie-break lines, for mergeResults. */
  extra(): PartExtra {
    return {
      totals: this.sums.map((t) => ({ left: { s: t.left.s, c: t.left.c }, right: { s: t.right.s, c: t.right.c } })),
      maxDeltaLine: this.maxDeltaLine.slice(),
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
    const pairs = this.cfg.pairs;
    const out = new Array<string>(pairs.length);
    for (let i = 0; i < pairs.length; i++) out[i] = row[pairs[i][side]] ?? "";
    return out;
  }

  private addTotals(row: string[], side: "left" | "right") {
    for (let t = 0; t < this.numeric.length; t++) {
      const raw = row[this.cfg.pairs[this.numeric[t]][side]];
      if (raw === undefined) continue;
      const v = parseNumber(raw, (this.cfg.pairs[this.numeric[t]].rule as { decimalComma?: boolean }).decimalComma);
      if (Number.isNaN(v)) continue;
      const tot = this.r.totals[t];
      if (side === "left") { this.sums[t].left.add(v); tot.leftCount++; } else { this.sums[t].right.add(v); tot.rightCount++; }
    }
  }

  private note<T>(list: T[], item: () => T) {
    if (list.length < this.keep) list.push(item());
    else this.r.truncated = true;
  }

  /** Feed every left row before any right row. */
  addLeft(row: string[], line: number) {
    if (this.sawRight) throw new Error("all left rows must come before the right ones");
    const key = this.keyOf(row, this.cfg.leftKey);
    if (!this.owns(key)) return;
    this.r.leftRows++;
    this.addTotals(row, "left");
    if (key === null) { this.r.blankKeys.left++; return; }
    const prev = this.held.get(key);
    if (prev) {
      this.r.duplicates++;
      this.note(this.r.duplicateRows, () => ({ side: "left" as const, key: this.showKey(row, this.cfg.leftKey), line, firstLine: prev.line }));
      return;
    }
    this.held.set(key, new Held(this.values(row, "left").join(SEP), line));
  }

  addRight(row: string[], line: number) {
    this.sawRight = true;
    const key = this.keyOf(row, this.cfg.rightKey);
    if (!this.owns(key)) return;
    this.r.rightRows++;
    this.addTotals(row, "right");
    if (key === null) { this.r.blankKeys.right++; return; }
    const held = this.held.get(key);
    const first = held ? (held.rightLine >= 0 ? held.rightLine : undefined) : this.onlyRightSeen.get(key);
    if (first !== undefined) {
      this.r.duplicates++;
      this.note(this.r.duplicateRows, () => ({ side: "right" as const, key: this.showKey(row, this.cfg.rightKey), line, firstLine: first }));
      return;
    }
    if (!held) {
      this.onlyRightSeen.set(key, line);
      this.r.onlyRight++;
      this.note(this.r.onlyRightRows, () => ({ key: this.showKey(row, this.cfg.rightKey), line, values: this.values(row, "right") }));
      return;
    }
    held.rightLine = line;
    const pairs = this.cfg.pairs;
    const leftVals = held.vals.split(SEP);
    held.vals = ""; // done with it; let it be collected
    let cols: number[] | null = null;
    for (const i of this.active) {
      const p = pairs[i];
      const a = leftVals[i], b = row[p.right] ?? "";
      if (same(p.rule, a, b)) continue;
      (cols ??= []).push(i);
      this.r.perColumn[i]++;
      if (p.rule.kind === "number") {
        const d = numericDelta(a, b, p.rule.decimalComma);
        if (d !== null && (this.r.maxDelta[i] === null || Math.abs(d) > Math.abs(this.r.maxDelta[i]!))) {
          this.r.maxDelta[i] = d;
          this.maxDeltaLine[i] = line;
        }
      }
    }
    if (!cols) { this.r.matched++; return; }
    this.r.mismatched++;
    const c = cols;
    this.note(this.r.breaks, () => ({
      key: this.showKey(leftVals, this.keyPairs) || this.showKey(row, this.cfg.rightKey),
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
    this.sums.forEach((t, i) => { this.r.totals[i].left = t.left.value; this.r.totals[i].right = t.right.value; });
    const keyPairs = this.keyPairs;
    for (const [k, h] of this.held) {
      if (h.rightLine >= 0) continue;
      this.r.onlyLeft++;
      this.note(this.r.onlyLeftRows, () => {
        const values = h.vals.split(SEP);
        const key = keyPairs.length ? this.showKey(values, keyPairs) : k.split(SEP).join(" · ");
        return { key, line: h.line, values };
      });
    }
    this.held.clear();
    this.onlyRightSeen.clear();
    return this.r;
  }
}

/**
 * Combine the results of partitions that each saw every row of both files
 * but handled only their own keys. Lists come back in file order and cut at
 * keepRows, so the merge is exactly what one Reconciler would have produced.
 */
export function mergeResults(parts: ReconResult[], extras: PartExtra[], keepRows = 50_000): ReconResult {
  if (parts.length === 1) return parts[0];
  const first = parts[0];
  const sum = (f: (r: ReconResult) => number) => parts.reduce((a, r) => a + f(r), 0);
  const cols = first.perColumn.length;
  const maxDelta: Array<number | null> = [];
  for (let c = 0; c < cols; c++) {
    let best: number | null = null, bestLine = Infinity;
    parts.forEach((r, p) => {
      const d = r.maxDelta[c];
      if (d === null) return;
      const line = extras[p].maxDeltaLine[c];
      if (best === null || Math.abs(d) > Math.abs(best) || (Math.abs(d) === Math.abs(best) && line < bestLine)) { best = d; bestLine = line; }
    });
    maxDelta.push(best);
  }
  const totals = first.totals.map((t, i) => {
    const l = new Sum(), r = new Sum();
    extras.forEach((e) => { l.addSum(e.totals[i].left); r.addSum(e.totals[i].right); });
    return { name: t.name, left: l.value, right: r.value, leftCount: sum((x) => x.totals[i].leftCount), rightCount: sum((x) => x.totals[i].rightCount) };
  });
  const take = <T,>(lists: T[][], order: (a: T, b: T) => number) => lists.flat().sort(order).slice(0, keepRows);
  const res: ReconResult = {
    leftRows: sum((r) => r.leftRows),
    rightRows: sum((r) => r.rightRows),
    matched: sum((r) => r.matched),
    mismatched: sum((r) => r.mismatched),
    onlyLeft: sum((r) => r.onlyLeft),
    onlyRight: sum((r) => r.onlyRight),
    duplicates: sum((r) => r.duplicates),
    blankKeys: { left: sum((r) => r.blankKeys.left), right: sum((r) => r.blankKeys.right) },
    openQuote: { left: Math.max(...parts.map((r) => r.openQuote.left)), right: Math.max(...parts.map((r) => r.openQuote.right)) },
    perColumn: first.perColumn.map((_, c) => sum((r) => r.perColumn[c])),
    maxDelta,
    totals,
    breaks: take(parts.map((r) => r.breaks), (a, b) => a.rightLine - b.rightLine),
    onlyLeftRows: take(parts.map((r) => r.onlyLeftRows), (a, b) => a.line - b.line),
    onlyRightRows: take(parts.map((r) => r.onlyRightRows), (a, b) => a.line - b.line),
    duplicateRows: take(parts.map((r) => r.duplicateRows), (a, b) => (a.side === b.side ? a.line - b.line : a.side === "left" ? -1 : 1)),
    truncated: false,
    pairs: first.pairs,
  };
  res.truncated = res.mismatched > keepRows || res.onlyLeft > keepRows || res.onlyRight > keepRows || res.duplicates > keepRows;
  return res;
}

/** Total rows with a problem of any kind. Zero means the two sides agree. */
export function breakCount(r: ReconResult) {
  return r.mismatched + r.onlyLeft + r.onlyRight + r.duplicates + r.blankKeys.left + r.blankKeys.right + (r.openQuote.left ? 1 : 0) + (r.openQuote.right ? 1 : 0);
}
