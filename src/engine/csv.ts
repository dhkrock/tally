// A streaming CSV parser (RFC 4180, plus what real exports do anyway).
//
// Feed it text in chunks of any size with push(); it calls onRecord for every
// complete record. Chunk boundaries can fall anywhere, including inside a
// quoted field or between the \r and \n of a line ending.
//
// Handles quoted fields with embedded delimiters, newlines and "" escapes;
// \n, \r\n and lone \r line endings; a UTF-8 byte order mark; blank lines
// (skipped). Junk after a closing quote ("abc"def) and stray quotes inside an
// unquoted field are kept as text, the way spreadsheet apps read them.

export type RecordHandler = (fields: string[], line: number) => void;

const START = 0, PLAIN = 1, QUOTED = 2, CLOSED = 3; // CLOSED: just saw a quote inside a quoted field

export class CsvParser {
  private state = START;
  private field = "";
  private fields: string[] = [];
  private pendingCR = false;
  private lastWasCR = false;
  private first = true;
  private line = 1; // line where the current record began
  private curLine = 1;
  private nextD = -1; // next delimiter in the chunk being read (see push)
  private filterCols = -1;
  private keepRow: ((fields: string[]) => boolean) | null = null;
  records = 0;
  /** line of the row whose quote was still open at end(), or 0. Everything after it was read into that one field. */
  openQuoteLine = 0;

  constructor(private readonly delimiter: string, private readonly onRecord: RecordHandler) {
    if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\n" || delimiter === "\r") {
      throw new Error(`can't use ${JSON.stringify(delimiter)} as a delimiter`);
    }
  }

  /**
   * Skip rows cheaply. For an ordinary line, the first `cols` fields are cut
   * out on their own and passed to keep(); if it says no, the rest of the line
   * is never split and onRecord isn't called (line numbers still count it).
   * keep() must decide from those fields alone. Lines that need the state
   * machine are split in full and always reach onRecord.
   */
  setFilter(cols: number, keep: (fields: string[]) => boolean) {
    this.filterCols = cols;
    this.keepRow = keep;
  }

  push(chunk: string) {
    const n = chunk.length;
    let i = 0;
    if (this.first && n) {
      this.first = false;
      if (chunk.charCodeAt(0) === 0xfeff) i = 1;
    }
    // Most lines are ordinary: no line break inside quotes, no "" escapes, no
    // lone \r. Those are cut up with indexOf and slice, which is several times
    // faster than looking at every character. Anything else, and anything left
    // over at the end of a chunk, goes through the character-by-character
    // state machine below, which is the reference behaviour.
    // where the next \r, \n and delimiter are; each is searched for again only
    // once it falls behind, so a chunk is scanned a bounded number of times
    const crRe = /\r/g;
    const findCR = (from: number) => { crRe.lastIndex = from; return crRe.test(chunk) ? crRe.lastIndex - 1 : -1; };
    let nextCR = findCR(i);
    let nextNL = chunk.indexOf("\n", i);
    this.nextD = chunk.indexOf(this.delimiter, i);
    while (i < n) {
      if (this.state === START && this.fields.length === 0 && !this.pendingCR) {
        if (nextNL !== -1 && nextNL < i) nextNL = chunk.indexOf("\n", i);
        const nl = nextNL;
        let end = nl;
        if (nl > i && chunk.charCodeAt(nl - 1) === 13) end = nl - 1;
        if (nextCR !== -1 && nextCR < i) nextCR = findCR(i);
        if (nl !== -1 && (nextCR === -1 || nextCR >= end)) {
          if (end === i) {
            // blank line
            this.curLine++;
            this.lastWasCR = false;
            this.line = this.curLine;
            i = nl + 1;
            continue;
          }
          if (this.keepRow && !this.wanted(chunk, i, end)) {
            this.curLine++;
            this.lastWasCR = false;
            this.line = this.curLine;
            this.records++;
            i = nl + 1;
            continue;
          }
          const rec = this.splitLine(chunk, i, end);
          if (rec) {
            this.curLine++;
            this.lastWasCR = false;
            const line = this.line;
            this.line = this.curLine;
            this.records++;
            this.onRecord(rec, line);
            i = nl + 1;
            continue;
          }
        }
      }
      i = this.slow(chunk, i, n);
    }
  }

  /**
   * Split chunk[from, end) into fields, for a line known to hold no \r and no
   * line break. Returns null when it needs the full state machine: a "" escape,
   * a quoted field that runs past the line, or text after a closing quote.
   */
  /** Does keepRow want this line? A line that needs the state machine always counts as wanted. */
  private wanted(chunk: string, from: number, end: number): boolean {
    const saved = this.nextD; // splitting the same line again must find the same delimiters
    const head = this.splitLine(chunk, from, end, this.filterCols);
    const keep = head === null || this.keepRow!(head);
    if (keep) this.nextD = saved;
    return keep;
  }

  /**
   * Split chunk[from, end) into fields, for a line known to hold no \r and no
   * line break. Returns null when it needs the full state machine: a "" escape,
   * a quoted field that runs past the line, or text after a closing quote.
   * With `upTo`, the whole line is still checked but only the first `upTo`
   * fields are cut out (all a row filter needs).
   */
  private splitLine(chunk: string, from: number, end: number, upTo = Infinity): string[] | null {
    const d = this.delimiter;
    const out: string[] = [];
    let j = from, n = 0;
    for (;; n++) {
      if (chunk.charCodeAt(j) === 34) {
        const close = chunk.indexOf('"', j + 1);
        if (close === -1 || close >= end) return null;
        if (n < upTo) out.push(chunk.slice(j + 1, close));
        if (close + 1 === end) return out;
        if (chunk[close + 1] !== d) return null;
        j = close + 2;
        if (j === end) { if (n + 1 < upTo) out.push(""); return out; }
        continue;
      }
      if (this.nextD !== -1 && this.nextD < j) this.nextD = chunk.indexOf(d, j);
      let e = this.nextD;
      if (e === -1 || e > end) e = end;
      if (n < upTo) out.push(chunk.slice(j, e));
      if (e === end) return out;
      j = e + 1;
      if (j === end) { if (n + 1 < upTo) out.push(""); return out; }
    }
  }

  /**
   * The state machine. Runs from i until it finishes one record (or skips a
   * blank line), then returns where it stopped so the fast path can take over.
   */
  private slow(chunk: string, i: number, n: number): number {
    const d = this.delimiter;
    let start = i; // start of the run of text not yet copied into `field`
    for (; i < n; i++) {
      const c = chunk[i];
      const nl = c === "\n" || c === "\r";
      if (nl) {
        if (c === "\r" || !this.lastWasCR) this.curLine++;
        this.lastWasCR = c === "\r";
      } else {
        this.lastWasCR = false;
      }
      if (this.pendingCR) {
        this.pendingCR = false;
        if (c === "\n") return i + 1;
      }
      switch (this.state) {
        case START:
          if (c === '"') { this.state = QUOTED; start = i + 1; }
          else if (c === d) { this.endField(); start = i + 1; }
          else if (nl) { this.endLine(c); return i + 1; }
          else { this.state = PLAIN; start = i; }
          break;
        case PLAIN:
          if (c === d) { this.field += chunk.slice(start, i); this.endField(); start = i + 1; }
          else if (nl) { this.field += chunk.slice(start, i); this.endLine(c); return i + 1; }
          break;
        case QUOTED:
          if (c === '"') { this.field += chunk.slice(start, i); this.state = CLOSED; start = i + 1; }
          break;
        case CLOSED:
          if (c === '"') { this.field += '"'; this.state = QUOTED; start = i + 1; }
          else if (c === d) { this.endField(); start = i + 1; }
          else if (nl) { this.endLine(c); return i + 1; }
          else { this.state = PLAIN; start = i; }
          break;
      }
    }
    if ((this.state === PLAIN || this.state === QUOTED) && start < n) this.field += chunk.slice(start, n);
    return n;
  }

  /** Call once after the last chunk. An unterminated quote keeps what it has (see openQuoteLine). */
  end() {
    if (this.state === QUOTED) this.openQuoteLine = this.line;
    if (this.state !== START || this.fields.length) this.emit();
  }

  private endField() {
    this.fields.push(this.field);
    this.field = "";
    this.state = START;
  }

  private endLine(c: string) {
    if (c === "\r") this.pendingCR = true;
    if (this.state === START && this.fields.length === 0) {
      this.line = this.curLine; // blank line
      return;
    }
    this.emit();
  }

  private emit() {
    this.fields.push(this.field);
    const rec = this.fields;
    const line = this.line;
    this.fields = [];
    this.field = "";
    this.state = START;
    this.line = this.curLine;
    this.records++;
    this.onRecord(rec, line);
  }
}

/** Parse a whole string at once. Handy for tests and small samples. */
export function parseCsv(text: string, delimiter = ","): string[][] {
  const out: string[][] = [];
  const p = new CsvParser(delimiter, (r) => out.push(r));
  p.push(text);
  p.end();
  return out;
}

export const DELIMITERS = [",", "\t", ";", "|"] as const;

/**
 * Guess the delimiter from the start of a file: the candidate that splits the
 * lines into the same number of fields (more than one) most consistently.
 */
export function sniffDelimiter(sample: string): string {
  let best = ",", bestScore = -1;
  for (const d of DELIMITERS) {
    const rows = parseCsv(sample, d).slice(0, 51);
    if (rows.length > 1) rows.pop(); // the last line may be cut off
    if (!rows.length || rows[0].length < 2) continue;
    const first = rows[0].length;
    const same = rows.filter((r) => r.length === first).length / rows.length;
    const score = same * 100 + Math.min(first, 50);
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}
