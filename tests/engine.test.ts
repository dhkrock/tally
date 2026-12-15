import { describe, expect, it } from "./harness";
import { CsvParser, parseCsv, sniffDelimiter } from "../src/engine/csv";
import { parseDate, parseNumber, same, guessRule, normaliseKeyPart } from "../src/engine/rules";
import { Reconciler, breakCount, mergeResults, Sum, type ColumnPair, type ReconConfig } from "../src/engine/reconcile";
import { suggest } from "../src/engine/profile";
import { BLOCK_ROWS, makeSample } from "../src/engine/sample";
import { readTable } from "../src/engine/table";
import { detectEncoding } from "../src/engine/encoding";

const j = (v: unknown) => JSON.stringify(v);

describe("csv", () => {
  it("reads plain, quoted and escaped fields", () => {
    expect(j(parseCsv('a,b,c\n1,"two, too","say ""hi"""\n'))).toBe(j([["a", "b", "c"], ["1", "two, too", 'say "hi"']]));
  });
  it("keeps newlines inside quotes and handles every line ending", () => {
    expect(j(parseCsv('a,"x\r\ny"\r\nb,c\rd,e'))).toBe(j([["a", "x\r\ny"], ["b", "c"], ["d", "e"]]));
  });
  it("skips blank lines and a byte order mark, keeps empty fields", () => {
    expect(j(parseCsv("﻿a,b\n\n,\n\n1,\n"))).toBe(j([["a", "b"], ["", ""], ["1", ""]]));
  });
  it('treats "" as an empty field and keeps stray quotes as text', () => {
    expect(j(parseCsv('"",x\n5" pipe,"ab"c\n'))).toBe(j([["", "x"], ['5" pipe', "abc"]]));
  });
  it("reports the line each record starts on", () => {
    const lines: number[] = [];
    const p = new CsvParser(",", (_, l) => lines.push(l));
    p.push('h\r\n\r\n"multi\nline"\nlast');
    p.end();
    expect(j(lines)).toBe(j([1, 3, 5]));
  });
  it("gives the same records however the text is chunked", () => {
    const text = 'id,name,note\r\n1,"Smith, J","said ""ok""\r\nthen left"\r\n2,,\n\n3,x,"y"\r4,"",z\n';
    const whole = j(parseCsv(text));
    for (let size = 1; size <= 7; size++) {
      for (let off = 0; off < size; off++) {
        const out: string[][] = [];
        const p = new CsvParser(",", (r) => out.push(r));
        p.push(text.slice(0, off));
        for (let i = off; i < text.length; i += size) p.push(text.slice(i, i + size));
        p.end();
        expect(j(out)).toBe(whole);
      }
    }
  });
  it("round-trips random tables through quoting, in random chunks", () => {
    let seed = 1;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const alphabet = ['a', 'b', ',', '"', "\n", "\r", " ", "é", "1"];
    for (let t = 0; t < 300; t++) {
      const rows = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () =>
        Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => Array.from({ length: Math.floor(rnd() * 6) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("")));
      // a record that is one empty field is indistinguishable from a blank line
      const kept = rows.filter((r) => !(r.length === 1 && r[0] === ""));
      const text = kept.map((r) => r.map((f) => `"${f.replaceAll('"', '""')}"`).join(",")).join(rnd() < 0.5 ? "\n" : "\r\n");
      const out: string[][] = [];
      const p = new CsvParser(",", (r) => out.push(r));
      for (let i = 0; i < text.length;) { const n = 1 + Math.floor(rnd() * 5); p.push(text.slice(i, i + n)); i += n; }
      p.end();
      expect(j(out)).toBe(j(kept));
    }
  });
  it("gives the same records on the fast path as one character at a time", () => {
    // Pushed whole, ordinary lines take the indexOf/slice fast path. Pushed one
    // character at a time, everything goes through the state machine.
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const atoms = ["a", "bc", "1,234.50", '"', '""', '"x,y"', '"multi\nline"', ",", ";", "\t", "\n", "\r\n", "\r", " ", "\ufeff", "é", '"q"junk', 'x"y', ",,", "\n\n"];
    const run = (text: string, d: string, step: number) => {
      const out: string[] = [];
      const p = new CsvParser(d, (r, line) => out.push(line + j(r)));
      for (let i = 0; i < text.length; i += step) p.push(text.slice(i, i + step));
      p.end();
      return out.join("|");
    };
    for (let t = 0; t < 4000; t++) {
      let text = "";
      for (let k = Math.floor(rnd() * 30); k > 0; k--) text += atoms[Math.floor(rnd() * atoms.length)];
      const d = [",", ";", "\t"][t % 3];
      expect(run(text, d, text.length || 1)).toBe(run(text, d, 1));
    }
  });
  it("sniffs the delimiter", () => {
    expect(sniffDelimiter("a;b;c\n1;2,5;3\n4;5;6\n")).toBe(";");
    expect(sniffDelimiter("a\tb\n1\t2\n")).toBe("\t");
    expect(sniffDelimiter("a|b|c\n1|2|3")).toBe("|");
    expect(sniffDelimiter('name,amount\n"Smith; J",5\n')).toBe(",");
  });
});

describe("rules", () => {
  it("parses numbers the way accounting exports write them", () => {
    const cases: Array<[string, number]> = [
      ["1,234.50", 1234.5], ["$1,234.50", 1234.5], ["(12.00)", -12], ["12.00-", -12], ["-12", -12], ["+3", 3],
      [" 42 ", 42], ["1e3", 1000], [".5", 0.5], ["7.", 7], ["15%", 15], ["100.00CR", -100], ["1 000", 1000],
    ];
    for (const [s, v] of cases) expect(parseNumber(s)).toBe(v);
    for (const s of ["", "-", "abc", "1.2.3", "12-34", "$"]) expect(Number.isNaN(parseNumber(s))).toBe(true);
  });
  it("normalises dates", () => {
    expect(parseDate("2026-03-04")).toBe("2026-03-04");
    expect(parseDate("2026-03-04T23:59:00Z")).toBe("2026-03-04");
    expect(parseDate("20260304")).toBe("2026-03-04");
    expect(parseDate("03/04/2026")).toBe("2026-03-04");
    expect(parseDate("03/04/2026", true)).toBe("2026-04-03");
    expect(parseDate("3/4/26")).toBe("2026-03-04");
    expect(parseDate("04-MAR-2026")).toBe("2026-03-04");
    expect(parseDate("Mar 4, 2026")).toBe("2026-03-04");
    expect(parseDate("02/29/2024")).toBe("2024-02-29");
    expect(parseDate("02/29/2025")).toBe(null);
    expect(parseDate("13/01/2026")).toBe(null);
    expect(parseDate("hello")).toBe(null);
  });
  it("compares under each rule", () => {
    expect(same({ kind: "number", tolerance: 0 }, "1,500,000.00", "1500000")).toBe(true);
    expect(same({ kind: "number", tolerance: 0 }, "0.3", "0.30000000000000004")).toBe(true);
    expect(same({ kind: "number", tolerance: 0 }, "101.235", "101.245")).toBe(false);
    expect(same({ kind: "number", tolerance: 0.01 }, "101.235", "101.245")).toBe(true);
    expect(same({ kind: "number", tolerance: 0.01 }, "101.235", "101.2451")).toBe(false);
    expect(same({ kind: "number", tolerance: 0 }, "-1518525.00", "1518525.00-")).toBe(true);
    expect(same({ kind: "number", tolerance: 0 }, "n/a", " n/a ")).toBe(true);
    expect(same({ kind: "date", dayFirst: false }, "2026-12-11", "12/11/2026")).toBe(true);
    expect(same({ kind: "date", dayFirst: false }, "2026-12-11", "20261212")).toBe(false);
    expect(same({ kind: "text", ignoreCase: true }, "Keystone  Securities ", "KEYSTONE SECURITIES")).toBe(true);
    expect(same({ kind: "text", ignoreCase: false }, "Keystone", "KEYSTONE")).toBe(false);
    expect(same({ kind: "exact" }, "a ", "a")).toBe(false);
    expect(same({ kind: "ignore" }, "a", "b")).toBe(true);
  });
  it("guesses rules from values", () => {
    expect(guessRule(["1.5", "2,000", "(3)"]).kind).toBe("number");
    expect(guessRule(["2026-01-01", "01/02/2026"]).kind).toBe("date");
    expect(guessRule(["00123", "00456"]).kind).toBe("text");
    expect(guessRule(["Buy", "Sell"]).kind).toBe("text");
  });
  it("normalises key parts", () => {
    expect(normaliseKeyPart(" 000123 ", { ignoreCase: false, ignoreLeadingZeros: true })).toBe("123");
    expect(normaliseKeyPart("0", { ignoreCase: false, ignoreLeadingZeros: true })).toBe("0");
    expect(normaliseKeyPart("000", { ignoreCase: false, ignoreLeadingZeros: true })).toBe("0");
    expect(normaliseKeyPart("ab", { ignoreCase: true, ignoreLeadingZeros: false })).toBe("AB");
  });
});

describe("reconcile", () => {
  const pairs: ColumnPair[] = [
    { name: "id", left: 0, right: 0, rule: { kind: "ignore" } },
    { name: "amount", left: 1, right: 2, rule: { kind: "number", tolerance: 0 } },
    { name: "name", left: 2, right: 1, rule: { kind: "text", ignoreCase: true } },
  ];
  const run = (left: string[][], right: string[][]) => {
    const rc = new Reconciler({ leftKey: [0], rightKey: [0], key: { ignoreCase: false, ignoreLeadingZeros: true }, pairs });
    left.forEach((r, i) => rc.addLeft(r, i + 2));
    right.forEach((r, i) => rc.addRight(r, i + 2));
    return rc.finish();
  };

  it("sorts rows into matched, breaks, one-sided and duplicates", () => {
    const r = run(
      [["1", "10.00", "Ann"], ["2", "20", "Bob"], ["3", "30", "Cy"], ["3", "31", "Cy again"], ["", "1", "no key"]],
      [["001", "ANN", "10"], ["2", "Bob", "21"], ["4", "Dee", "40"], ["4", "Dee", "40"]],
    );
    expect(r.matched).toBe(1);
    expect(r.mismatched).toBe(1);
    expect(j(r.breaks[0].cols)).toBe(j([1]));
    expect(r.breaks[0].key).toBe("2");
    expect(r.onlyLeft).toBe(1);
    expect(r.onlyLeftRows[0].key).toBe("3");
    expect(r.onlyRight).toBe(1);
    expect(r.duplicates).toBe(2);
    expect(r.blankKeys.left).toBe(1);
    expect(j(r.perColumn)).toBe(j([0, 1, 0]));
    expect(r.maxDelta[1]).toBe(1);
    expect(j(r.totals[0])).toBe(j({ name: "amount", left: 92, right: 111, leftCount: 5, rightCount: 4 }));
    expect(breakCount(r)).toBe(6);
  });
  it("finds nothing when the sides agree", () => {
    const r = run([["1", "5", "a"]], [["1", "a", "5.0"]]);
    expect(breakCount(r)).toBe(0);
    expect(r.matched).toBe(1);
  });
  it("treats short rows as blanks rather than crashing", () => {
    const r = run([["1"]], [["1", "", ""]]);
    expect(r.matched).toBe(1);
  });
  it("caps detail rows but keeps exact counts", () => {
    const rc = new Reconciler({ leftKey: [0], rightKey: [0], key: { ignoreCase: false, ignoreLeadingZeros: false }, pairs, keepRows: 3 });
    for (let i = 0; i < 10; i++) rc.addLeft([String(i), "1", "x"], i);
    const r = rc.finish();
    expect(r.onlyLeft).toBe(10);
    expect(r.onlyLeftRows.length).toBe(3);
    expect(r.truncated).toBe(true);
  });
});

describe("splitting a run over several workers", () => {
  // what one Reconciler finds, against the same run split n ways by key and merged
  const both = (left: string, right: string, cfg: ReconConfig, n: number) => {
    // each part skips other parts' rows in the parser, the way the browser helpers do
    const feed = (rc: Reconciler, filter: boolean) => {
      for (const [text, side] of [[left, "left"], [right, "right"]] as const) {
        const p = new CsvParser(",", (r, line) => { if (line > 1) (side === "left" ? rc.addLeft(r, line) : rc.addRight(r, line)); });
        if (filter) p.setFilter(rc.keyWidth(side), (f) => p.records === 0 || rc.ownsRow(f, side));
        p.push(text);
        p.end();
      }
      return rc;
    };
    const one = feed(new Reconciler(cfg), false).finish();
    const parts = Array.from({ length: n }, (_, index) => feed(new Reconciler(cfg, { index, count: n }), true));
    const merged = mergeResults(parts.map((p) => p.finish()), parts.map((p) => p.extra()), cfg.keepRows);
    return [j(one), j(merged)];
  };
  it("merges to exactly what one worker finds", () => {
    let seed = 3;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const vals = ["", "1", "1,000.00", "1000", "5.00-", "-5", "2026-12-11", "12/11/2026", "abc", "ABC", " abc "];
    const table = () => "k,a,b\n" + Array.from({ length: 80 }, () => [rnd() < 0.05 ? "" : String(Math.floor(rnd() * 50)), vals[Math.floor(rnd() * vals.length)], vals[Math.floor(rnd() * vals.length)]].join(",")).join("\n");
    const rules = [{ kind: "number", tolerance: 0 }, { kind: "text", ignoreCase: true }, { kind: "date", dayFirst: false }] as const;
    for (let t = 0; t < 200; t++) {
      const cfg: ReconConfig = {
        leftKey: [0], rightKey: [0], key: { ignoreCase: false, ignoreLeadingZeros: true },
        pairs: ["k", "a", "b"].map((name, i): ColumnPair => ({ name, left: i, right: i, rule: rules[(t + i) % 3], total: i === 1 })),
        keepRows: t % 4 === 0 ? 3 : 50_000, // also check the lists are cut at the same rows
      };
      const [one, merged] = both(table(), table(), cfg, 2 + (t % 6));
      expect(merged).toBe(one);
    }
  });
});

describe("control totals", () => {
  it("add up exactly where plain floating point drifts", () => {
    const s = new Sum();
    let naive = 0;
    for (let i = 0; i < 100_000; i++) { s.add(0.1); naive += 0.1; }
    expect(s.value.toFixed(10)).toBe("10000.0000000000");
    expect(naive.toFixed(10) === "10000.0000000000").toBe(false);
    // and two partial sums combine without losing anything
    const a = new Sum(), b = new Sum();
    for (let i = 0; i < 50_000; i++) { a.add(0.1); b.add(0.1); }
    const c = new Sum();
    c.addSum(a); c.addSum(b);
    expect(c.value.toFixed(10)).toBe("10000.0000000000");
  });
});

describe("sample data, end to end", () => {
  for (const rows of [20_000, BLOCK_ROWS * 2 + 7_000]) it(`finds exactly the planted breaks and nothing else (${rows.toLocaleString("en-US")} rows)`, async () => {
    const s = makeSample(rows);
    let lh: string[] = [], rh: string[] = [];
    const lrows: string[][] = [], rrows: string[][] = [];
    await readTable(s.left, { delimiter: ",", hasHeader: true }, (r) => lrows.push(r), (h) => (lh = h));
    await readTable(s.right, { delimiter: ",", hasHeader: true }, (r) => rrows.push(r), (h) => (rh = h));
    const sug = suggest({ headers: lh, rows: lrows.slice(0, 2000) }, { headers: rh, rows: rrows.slice(0, 2000) });
    expect(sug.pairs.length).toBe(10);
    expect(sug.pairs[sug.key[0]].name).toBe("trade_id");
    expect(sug.key.length).toBe(1);
    const kinds = Object.fromEntries(sug.pairs.map((p) => [p.name, p.rule.kind]));
    expect(j(kinds)).toBe(j({ trade_id: "number", cusip: "text", issuer: "text", trade_date: "date", settle_date: "date", side: "text", par_amount: "number", price: "number", net_amount: "number", dealer: "text" }));

    const pairs = sug.pairs.map((p, i) => (sug.key.includes(i) ? { ...p, rule: { kind: "ignore" as const } } : p));
    const k = sug.key.map((i) => pairs[i]);
    const rc = new Reconciler({ leftKey: k.map((p) => p.left), rightKey: k.map((p) => p.right), key: { ignoreCase: true, ignoreLeadingZeros: true }, pairs });
    lrows.forEach((r, i) => rc.addLeft(r, i + 2));
    rrows.forEach((r, i) => rc.addRight(r, i + 2));
    const res = rc.finish();
    const t = s.truth;
    const byCol = (name: string) => new Set(res.breaks.filter((b) => b.cols.some((c) => pairs[c].name === name)).map((b) => b.key));
    const eq = (a: Set<string>, b: Set<string>) => j([...a].sort()) === j([...b].sort());
    expect(eq(byCol("price"), t.price)).toBe(true);
    expect(eq(byCol("par_amount"), t.par)).toBe(true);
    expect(eq(byCol("settle_date"), t.settle)).toBe(true);
    expect(eq(byCol("side"), t.side)).toBe(true);
    expect(eq(byCol("net_amount"), t.side)).toBe(true);
    expect(res.mismatched).toBe(new Set([...t.price, ...t.par, ...t.settle, ...t.side]).size);
    expect(eq(new Set(res.onlyLeftRows.map((x) => x.key)), t.missingRight)).toBe(true);
    expect(eq(new Set(res.onlyRightRows.map((x) => String(Number(x.key)))), t.extraRight)).toBe(true);
    expect(eq(new Set(res.duplicateRows.map((x) => String(Number(x.key)))), t.dupRight)).toBe(true);
    expect(res.matched + res.mismatched + res.onlyLeft).toBe(rows);
    expect(t.price.size > 20 && t.missingRight.size > 10 && t.extraRight.size > 5).toBe(true);
  });
});

describe("european numbers", () => {
  it("reads decimal commas when the column uses them", () => {
    const r = guessRule(["10,5", "1.234,56", "7"]);
    expect(r.kind).toBe("number");
    expect(same(r, "1.234,56", "1234,56")).toBe(true);
    expect(same(r, "10,5", "10,50")).toBe(true);
    expect(same(r, "10,5", "10,6")).toBe(false);
    expect(parseNumber("1.234,56", true)).toBe(1234.56);
    expect(guessRule(["1,234.50", "10.5"]).kind === "number" && !(guessRule(["1,234.50", "10.5"]) as { decimalComma?: boolean }).decimalComma).toBe(true);
  });
  it("prefers a unique integer column as the key even without a header", () => {
    const s = suggest({ headers: ["column 1", "column 2"], rows: [["1", "Ann"], ["2", "Bob"]] }, { headers: ["column 1", "column 2"], rows: [["1", "Ann"], ["2", "Bob"]] });
    expect(s.key[0]).toBe(0);
  });
});

describe("files from other programs", () => {
  const bytes = (...parts: number[][]) => new Uint8Array(parts.flat());
  const utf16 = (s: string, big = false) => [...s].flatMap((c) => { const n = c.charCodeAt(0); return big ? [n >> 8, n & 255] : [n & 255, n >> 8]; });
  it("tells the text encoding from the bytes", () => {
    const text = "id,name\n1,Zoë\n";
    expect(detectEncoding(new TextEncoder().encode(text))).toBe("utf-8");
    expect(detectEncoding(bytes([0xef, 0xbb, 0xbf], [...new TextEncoder().encode(text)]))).toBe("utf-8");
    expect(detectEncoding(bytes([0xff, 0xfe], utf16(text)))).toBe("utf-16le");
    expect(detectEncoding(bytes([0xfe, 0xff], utf16(text, true)))).toBe("utf-16be");
    expect(detectEncoding(bytes(utf16(text)))).toBe("utf-16le"); // no byte order mark
    expect(detectEncoding(bytes(utf16(text, true)))).toBe("utf-16be");
    expect(detectEncoding(bytes([...new TextEncoder().encode("1,Caf")], [0xe9, 0x2c, 0x92, 0x0a]))).toBe("windows-1252"); // é and ’ from Excel on Windows
    expect(detectEncoding(new Uint8Array(0))).toBe("utf-8");
  });
  it("doesn't call it Windows-1252 when a UTF-8 character is cut off at the end of the sample", () => {
    const enc = new TextEncoder().encode("1,Zoë");
    expect(detectEncoding(enc.subarray(0, enc.length - 1))).toBe("utf-8");
  });
  it("flags a quote that never closes, and counts it as a break", () => {
    const p = new CsvParser(",", () => {});
    p.push('id,v\n1,ok\n2,"cut short\n3,x\n');
    p.end();
    expect(p.openQuoteLine).toBe(3);
    const fine = new CsvParser(",", () => {});
    fine.push('id,v\n1,"two\nlines"\n');
    fine.end();
    expect(fine.openQuoteLine).toBe(0);
    const rc = new Reconciler({ leftKey: [0], rightKey: [0], key: { ignoreCase: false, ignoreLeadingZeros: false }, pairs: [{ name: "id", left: 0, right: 0, rule: { kind: "ignore" } }] });
    rc.addLeft(["1"], 2); rc.addRight(["1"], 2);
    const r = rc.finish();
    expect(breakCount(r)).toBe(0);
    r.openQuote.right = 2;
    expect(breakCount(r)).toBe(1);
  });
});
