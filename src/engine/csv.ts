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
  records = 0;

  constructor(private readonly delimiter: string, private readonly onRecord: RecordHandler) {
    if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\n" || delimiter === "\r") {
      throw new Error(`can't use ${JSON.stringify(delimiter)} as a delimiter`);
    }
  }

  push(chunk: string) {
    const n = chunk.length;
    let i = 0;
    if (this.first && n) {
      this.first = false;
      if (chunk.charCodeAt(0) === 0xfeff) i = 1;
    }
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
        if (c === "\n") { start = i + 1; continue; }
      }
      switch (this.state) {
        case START:
          if (c === '"') { this.state = QUOTED; start = i + 1; }
          else if (c === d) { this.endField(); start = i + 1; }
          else if (nl) { this.endLine(c); start = i + 1; }
          else { this.state = PLAIN; start = i; }
          break;
        case PLAIN:
          if (c === d) { this.field += chunk.slice(start, i); this.endField(); start = i + 1; }
          else if (nl) { this.field += chunk.slice(start, i); this.endLine(c); start = i + 1; }
          break;
        case QUOTED:
          if (c === '"') { this.field += chunk.slice(start, i); this.state = CLOSED; start = i + 1; }
          break;
        case CLOSED:
          if (c === '"') { this.field += '"'; this.state = QUOTED; start = i + 1; }
          else if (c === d) { this.endField(); start = i + 1; }
          else if (nl) { this.endLine(c); start = i + 1; }
          else { this.state = PLAIN; start = i; }
          break;
      }
    }
    if ((this.state === PLAIN || this.state === QUOTED) && start < n) this.field += chunk.slice(start, n);
  }

  /** Call once after the last chunk. An unterminated quote keeps what it has. */
  end() {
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
