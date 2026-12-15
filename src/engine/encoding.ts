// Which text encoding a file is in, from its first bytes.
//
// Most exports are UTF-8. Two other kinds turn up often enough to matter:
// Excel's "Unicode Text" (UTF-16, tab separated) and plain "CSV" saved on
// Windows, which is Windows-1252, so é and ’ aren't valid UTF-8.

export type Encoding = "utf-8" | "utf-16le" | "utf-16be" | "windows-1252";

export const ENCODING_NAMES: Record<Encoding, string> = {
  "utf-8": "UTF-8",
  "utf-16le": "UTF-16",
  "utf-16be": "UTF-16 (big-endian)",
  "windows-1252": "Windows-1252",
};

export function detectEncoding(head: Uint8Array): Encoding {
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return "utf-8";
  if (head[0] === 0xff && head[1] === 0xfe) return "utf-16le";
  if (head[0] === 0xfe && head[1] === 0xff) return "utf-16be";
  // UTF-16 without a byte order mark: plain-ASCII text has a zero in every other byte
  const n = Math.min(head.length, 4096) & ~1;
  if (n >= 8) {
    let evenZero = 0, oddZero = 0;
    for (let i = 0; i < n; i += 2) {
      if (head[i] === 0) evenZero++;
      if (head[i + 1] === 0) oddZero++;
    }
    const half = n / 2;
    if (oddZero > half * 0.4 && evenZero < half * 0.05) return "utf-16le";
    if (evenZero > half * 0.4 && oddZero < half * 0.05) return "utf-16be";
  }
  try {
    // stream: a character cut in half at the end of the sample isn't an error
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
    return "utf-8";
  } catch {
    return "windows-1252";
  }
}
