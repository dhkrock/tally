// First look at two files: line up their columns and guess the key.

import { guessRule, normaliseKeyPart, type KeyOptions, type Rule } from "./rules";

const LOOSE = { ignoreCase: true, ignoreLeadingZeros: true };

export interface SidePreview {
  headers: string[];
  rows: string[][]; // a sample from the top of the file, header excluded
}

export interface Suggestion {
  pairs: Array<{ name: string; left: number; right: number; rule: Rule; total: boolean }>;
  key: number[]; // indexes into pairs
  keyOptions: KeyOptions;
  unpairedLeft: number[];
  unpairedRight: number[];
}

const SYNONYMS: Record<string, string> = {
  qty: "quantity", amt: "amount", px: "price", acct: "account", accountno: "account", accountnumber: "account",
  num: "number", no: "number", desc: "description", dt: "date", ccy: "currency", cur: "currency",
  tradedt: "tradedate", settledt: "settledate", settlementdate: "settledate", sym: "symbol", ticker: "symbol",
};

/** "Net Amt", "net_amount" and "NetAmount" all become "netamount". */
export function normaliseHeader(h: string): string {
  const words = h.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const joined = words.join("");
  if (SYNONYMS[joined]) return SYNONYMS[joined];
  return words.map((w) => SYNONYMS[w] ?? w).join("");
}

const AMOUNTISH = /(amount|amt|par|qty|quantity|total|value|balance|net|principal|cost|fee|shares|notional|debit|credit|gross|tax|units)/;
const KEYISH = /(^id$|id$|key|ref|number|^no$|code|cusip|isin|sedol|account|invoice|order|trade|txn|transaction|uuid|sku)/;

export function suggest(left: SidePreview, right: SidePreview): Suggestion {
  const ln = left.headers.map(normaliseHeader), rn = right.headers.map(normaliseHeader);
  const usedR = new Set<number>();
  const raw: Array<{ left: number; right: number }> = [];
  // exact name matches first, then one name containing the other
  ln.forEach((name, i) => {
    const j = rn.findIndex((r, j) => !usedR.has(j) && r === name && r !== "");
    if (j >= 0) { usedR.add(j); raw.push({ left: i, right: j }); }
  });
  ln.forEach((name, i) => {
    if (raw.some((p) => p.left === i) || name.length < 3) return;
    const j = rn.findIndex((r, j) => !usedR.has(j) && r.length >= 3 && (r.includes(name) || name.includes(r)));
    if (j >= 0) { usedR.add(j); raw.push({ left: i, right: j }); }
  });
  // no headers in common at all (e.g. both files have none): pair by position
  if (!raw.length) {
    for (let i = 0; i < Math.min(left.headers.length, right.headers.length); i++) { usedR.add(i); raw.push({ left: i, right: i }); }
  }
  raw.sort((a, b) => a.left - b.left);

  const col = (rows: string[][], i: number) => rows.map((r) => r[i] ?? "");
  const pairs = raw.map((p) => ({
    name: left.headers[p.left] || right.headers[p.right] || `column ${p.left + 1}`,
    left: p.left,
    right: p.right,
    rule: guessRule([...col(left.rows, p.left), ...col(right.rows, p.right)]),
    total: false,
  }));
  // control totals make sense for amounts and quantities, not prices or rates
  for (const p of pairs) p.total = p.rule.kind === "number" && AMOUNTISH.test(normaliseHeader(p.name));

  const unique = (vals: string[]) => {
    const v = vals.map((s) => s.trim());
    return v.length > 0 && v.every((s) => s !== "") && new Set(v).size === v.length;
  };
  const uniqueCombo = (rows: string[][], cols: number[]) => unique(rows.map((r) => cols.map((c) => (r[c] ?? "").trim()).join("\u0001")));
  const overlap = (cols: Array<{ left: number; right: number }>, o: KeyOptions = LOOSE) => {
    const k = (r: string[], side: "left" | "right") => cols.map((c) => normaliseKeyPart(r[c[side]] ?? "", o)).join("\u0001");
    const rs = new Set(right.rows.map((r) => k(r, "right")));
    return left.rows.length ? left.rows.filter((r) => rs.has(k(r, "left"))).length / left.rows.length : 0;
  };

  // single-column keys, best first: unique on both sides, key-ish name, overlap
  let best: number[] = [], bestScore = -Infinity;
  pairs.forEach((p, i) => {
    if (!unique(col(left.rows, p.left)) || !unique(col(right.rows, p.right))) return;
    const score = (KEYISH.test(normaliseHeader(p.name)) ? 2 : 0) + overlap([p]) * 1.5 - i * 0.01 - (p.rule.kind === "number" && !KEYISH.test(normaliseHeader(p.name)) && col(left.rows, p.left).some((v) => !/^\s*\d+\s*$/.test(v)) ? 1.5 : 0);
    if (score > bestScore) { bestScore = score; best = [i]; }
  });
  // otherwise the first pair of columns that is unique together
  if (!best.length) {
    outer: for (let i = 0; i < pairs.length; i++) {
      for (let j = i + 1; j < pairs.length; j++) {
        if (uniqueCombo(left.rows, [pairs[i].left, pairs[j].left]) && uniqueCombo(right.rows, [pairs[i].right, pairs[j].right])) {
          best = [i, j];
          break outer;
        }
      }
    }
  }
  if (!best.length && pairs.length) best = [0];
  // only loosen key matching if the sample shows it's needed
  const keyCols = best.map((i) => pairs[i]);
  const strict = keyCols.length ? overlap(keyCols, { ignoreCase: false, ignoreLeadingZeros: false }) : 0;
  const keyOptions = keyCols.length && overlap(keyCols) > strict ? LOOSE : { ignoreCase: false, ignoreLeadingZeros: false };

  return {
    pairs,
    key: best,
    keyOptions: { ...keyOptions },
    unpairedLeft: left.headers.map((_, i) => i).filter((i) => !raw.some((p) => p.left === i)),
    unpairedRight: right.headers.map((_, j) => j).filter((j) => !usedR.has(j)),
  };
}
