// How two values from the same column are judged equal.
//
// Exports of the same data rarely agree on format: one system writes
// 1,234.50 and another 1234.5, one writes 2026-03-04 and another 03/04/2026,
// a mainframe file writes a negative as 12.00- and a spreadsheet as (12.00).
// A rule normalises both sides before comparing, so only real differences
// count as breaks.

export type Rule =
  | { kind: "exact" }
  | { kind: "text"; ignoreCase: boolean }
  | { kind: "number"; tolerance: number; decimalComma?: boolean }
  | { kind: "date"; dayFirst: boolean }
  | { kind: "ignore" };

export type RuleKind = Rule["kind"];

export const RULE_LABELS: Record<RuleKind, string> = {
  exact: "exactly equal",
  text: "same text",
  number: "same number",
  date: "same date",
  ignore: "don't compare",
};

export function defaultRule(kind: RuleKind): Rule {
  switch (kind) {
    case "exact": return { kind };
    case "text": return { kind, ignoreCase: true };
    case "number": return { kind, tolerance: 0 };
    case "date": return { kind, dayFirst: false };
    case "ignore": return { kind };
  }
}

// ---------- numbers ----------

const NUM_STRIP = /[\s$€£¥,_']/g;
const PLAIN_NUM = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** Parse a number the way accounting exports write them. NaN if it isn't one. */
const SIMPLE_NUM = /^-?\d+(\.\d+)?$/;

export function parseNumber(raw: string, decimalComma = false): number {
  const q = quickNumber(raw, !decimalComma);
  if (q !== undefined) return q;
  if (SIMPLE_NUM.test(raw)) return Number(raw);
  let s = raw.trim();
  // European style: 1.234,56 means 1234.56
  if (decimalComma) s = s.replace(/[.\s]/g, "").replace(",", ".");
  if (s === "") return NaN;
  let neg = false;
  if (s.startsWith("(") && s.endsWith(")")) { neg = true; s = s.slice(1, -1); }
  if (s.endsWith("-") && s.length > 1) { neg = !neg; s = s.slice(0, -1); } // mainframe style 12.00-
  else if (s.endsWith("CR") || s.endsWith("cr")) { neg = !neg; s = s.slice(0, -2); }
  s = s.replace(NUM_STRIP, "");
  if (s.endsWith("%")) s = s.slice(0, -1);
  if (!PLAIN_NUM.test(s)) return NaN;
  const v = Number(s);
  return neg ? -v : v;
}

/**
 * The shapes nearly every number in an export takes, read without regexes:
 * 1234.5, -1234.5 and, unless commas are decimal points here, 1,234.50 and
 * the mainframe's 1234.50-. Returns undefined for anything else, which then
 * goes through the full parser above. Gives exactly what that parser would.
 */
function quickNumber(raw: string, extended: boolean): number | undefined {
  const n = raw.length;
  if (n === 0) return undefined;
  let i = 0, end = n, neg = false;
  if (raw.charCodeAt(0) === 45) { neg = true; i = 1; }
  else if (extended && n > 1 && raw.charCodeAt(n - 1) === 45) { neg = true; end = n - 1; }
  let digits = 0, dot = -1, commas = 0;
  for (let k = i; k < end; k++) {
    const c = raw.charCodeAt(k);
    if (c >= 48 && c <= 57) digits++;
    else if (c === 46 && dot < 0) dot = k;
    else if (c === 44 && extended) commas++;
    else return undefined;
  }
  if (digits === 0) return undefined;
  // without the extended forms, only what SIMPLE_NUM takes: no "5." or ".5"
  if (!extended && (dot === i || dot === end - 1)) return undefined;
  let body = i === 0 && end === n ? raw : raw.slice(i, end);
  if (commas) body = body.replaceAll(",", "");
  const v = Number(body);
  return neg ? -v : v;
}

// ---------- dates ----------

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const pad = (n: number) => String(n).padStart(2, "0");

function validDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1) return null;
  const days = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  if (d > days) return null;
  return `${String(y).padStart(4, "0")}-${pad(m)}-${pad(d)}`;
}

const fullYear = (y: string) => {
  const n = Number(y);
  return y.length <= 2 ? (n < 70 ? 2000 + n : 1900 + n) : n;
};

/**
 * Normalise a date to YYYY-MM-DD. Any time of day is dropped. Returns null if
 * it doesn't look like a date. dayFirst decides 03/04/2026 (US: March 4).
 */
// A file has few distinct dates and millions of rows, so remember answers.
const dateCache = [new Map<string, string | null>(), new Map<string, string | null>()];

export function parseDate(raw: string, dayFirst = false): string | null {
  const cache = dateCache[dayFirst ? 1 : 0];
  let v = cache.get(raw);
  if (v === undefined) {
    if (cache.size > 50_000) cache.clear();
    v = parseDateUncached(raw, dayFirst);
    cache.set(raw, v);
  }
  return v;
}

function parseDateUncached(raw: string, dayFirst: boolean): string | null {
  const s = raw.trim();
  let m: RegExpMatchArray | null;
  // 2026-03-04, 2026/03/04, 2026-03-04T10:00:00Z
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/))) return validDate(+m[1], +m[2], +m[3]);
  // 20260304
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})$/))) return validDate(+m[1], +m[2], +m[3]);
  // 03/04/2026, 3-4-26, 03.04.2026 10:00
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:\s.*)?$/))) {
    const [a, b] = [+m[1], +m[2]];
    return dayFirst ? validDate(fullYear(m[3]), b, a) : validDate(fullYear(m[3]), a, b);
  }
  // 04-MAR-2026, 4 Mar 2026
  if ((m = s.match(/^(\d{1,2})[-\s]([a-z]{3,4})[-\s,]*(\d{2}|\d{4})$/i)) && MONTHS[m[2].toLowerCase()]) {
    return validDate(fullYear(m[3]), MONTHS[m[2].toLowerCase()], +m[1]);
  }
  // Mar 4, 2026
  if ((m = s.match(/^([a-z]{3,4})\.?\s+(\d{1,2}),?\s+(\d{4})$/i)) && MONTHS[m[1].toLowerCase()]) {
    return validDate(+m[3], MONTHS[m[1].toLowerCase()], +m[2]);
  }
  return null;
}

// ---------- comparing ----------

const squash = (s: string) => s.trim().replace(/\s+/g, " ");
/** would squash change it? (space at either end, a run of spaces, or a tab/newline/odd space) */
const MESSY_SPACE = /^\s|\s$|\s\s|[^\S ]/;

/** Case-insensitive equality for plain ASCII without making lower-case copies; undefined if either isn't ASCII. */
function asciiSameIgnoringCase(x: string, y: string): boolean | undefined {
  const n = x.length;
  let differ = n !== y.length;
  for (let i = 0; i < n && !differ; i++) {
    let a = x.charCodeAt(i), b = y.charCodeAt(i);
    if (a > 127 || b > 127) return undefined;
    if (a >= 65 && a <= 90) a += 32;
    if (b >= 65 && b <= 90) b += 32;
    if (a !== b) differ = true;
  }
  if (!differ) return true;
  // different, but a non-ASCII character could still lower-case to a match
  for (let i = 0; i < x.length; i++) if (x.charCodeAt(i) > 127) return undefined;
  for (let i = 0; i < y.length; i++) if (y.charCodeAt(i) > 127) return undefined;
  return false;
}

/** Are these two values the same under the rule? */
export function same(rule: Rule, a: string, b: string): boolean {
  if (a === b) return true;
  switch (rule.kind) {
    case "ignore":
      return true;
    case "exact":
      return false;
    case "text": {
      const x = MESSY_SPACE.test(a) ? squash(a) : a;
      const y = MESSY_SPACE.test(b) ? squash(b) : b;
      if (!rule.ignoreCase) return x === y;
      const folded = asciiSameIgnoringCase(x, y);
      return folded !== undefined ? folded : x.toLowerCase() === y.toLowerCase();
    }
    case "number": {
      const x = parseNumber(a, rule.decimalComma), y = parseNumber(b, rule.decimalComma);
      if (Number.isNaN(x) || Number.isNaN(y)) return squash(a) === squash(b);
      // a hair of slack so 0.1 + 0.2 style float noise never counts as a break
      return Math.abs(x - y) <= rule.tolerance + 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
    }
    case "date": {
      const x = parseDate(a, rule.dayFirst), y = parseDate(b, rule.dayFirst);
      if (x === null || y === null) return squash(a) === squash(b);
      return x === y;
    }
  }
}

/** For numbers, how far apart two values are (right minus left), or null. */
export function numericDelta(a: string, b: string, decimalComma = false): number | null {
  const x = parseNumber(a, decimalComma), y = parseNumber(b, decimalComma);
  return Number.isNaN(x) || Number.isNaN(y) ? null : y - x;
}

// ---------- keys ----------

export interface KeyOptions {
  ignoreCase: boolean;
  /** 000123 and 123 are the same key (common when one side is fixed-width) */
  ignoreLeadingZeros: boolean;
}

export function normaliseKeyPart(v: string, o: KeyOptions): string {
  let s = v.trim();
  if (o.ignoreCase) s = s.toUpperCase();
  if (o.ignoreLeadingZeros && /^0+\d/.test(s)) s = s.replace(/^0+(?=\d)/, "");
  return s;
}

// ---------- guessing ----------

/** Guess a rule from sample values of one column (both sides mixed). */
export function guessRule(samples: string[]): Rule {
  const vals = samples.map((s) => s.trim()).filter((s) => s !== "");
  if (!vals.length) return defaultRule("text");
  const share = (f: (s: string) => boolean) => vals.filter(f).length / vals.length;
  if (share((s) => parseDate(s) !== null) > 0.9) return defaultRule("date");
  if (share((s) => !Number.isNaN(parseNumber(s))) > 0.9) {
    // looks like an id or code rather than a quantity: keep it textual
    if (vals.every((s) => /^0\d+$/.test(s))) return defaultRule("text");
    // 10,5 and 1.234,56 but never 1,234.56: a decimal comma
    const euro = vals.some((s) => /^-?[\d.]*\d,\d{1,2}$/.test(s) || /^-?\d{1,3}(\.\d{3})+,\d+$/.test(s)) && !vals.some((s) => /\d,\d{3}\.\d/.test(s));
    return euro ? { kind: "number", tolerance: 0, decimalComma: true } : defaultRule("number");
  }
  return defaultRule("text");
}
