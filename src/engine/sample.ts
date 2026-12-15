// Sample data: a day of municipal bond trades as two systems would export it.
//
// The left file is the firm's own trade ledger. The right file is the same
// trades as they come back from a counterparty's mainframe: different column
// names, zero-padded ids, US dates, thousands separators, trailing-minus
// negatives, space-padded names. None of that is a real difference. On top of
// it a known set of real breaks is planted, so the result can be checked.

export interface SampleTruth {
  price: Set<string>;
  par: Set<string>;
  settle: Set<string>;
  side: Set<string>;
  missingRight: Set<string>;
  extraRight: Set<string>;
  dupRight: Set<string>;
}

export interface Sample {
  left: string[]; // CSV text in chunks, ready for a Blob or a parser
  right: string[];
  truth: SampleTruth;
}

function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STATES = ["NY", "CA", "TX", "PA", "IL", "MA", "NJ", "OH", "WA", "FL"];
const DEALERS = ["Keystone Securities", "Harbor Point Capital", "Lehigh Valley Muni", "Three Rivers Bond Co", "Pocono Municipal Desk", "Allegheny Fixed Income"];
const ALNUM = "0123456789ABCDEFGHJKLMNPRSTUVWXYZ";

const two = (n: number) => String(n).padStart(2, "0");
const usDate = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
const compact = (iso: string) => iso.replaceAll("-", "");
// toLocaleString does this too, but it costs ~25µs a call: a minute for a 1M-row sample
const withCommas = (v: number) => {
  const s = v.toFixed(2);
  const neg = s[0] === "-";
  const int = s.slice(neg ? 1 : 0, -3);
  let out = "";
  for (let i = int.length; i > 0; i -= 3) out = (i > 3 ? "," : "") + int.slice(Math.max(0, i - 3), i) + out;
  return (neg ? "-" : "") + out + s.slice(-3);
};
const quote = (s: string) => (/[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);

const dayCache = new Map<string, string>();
function addDays(iso: string, n: number) {
  const k = iso + n;
  let v = dayCache.get(k);
  if (v === undefined) dayCache.set(k, (v = addDaysUncached(iso, n)));
  return v;
}

function addDaysUncached(iso: string, n: number) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
}

export const HEADER_LEFT = "trade_id,cusip,issuer,trade_date,settle_date,side,par_amount,price,net_amount,dealer\n";
export const HEADER_RIGHT = "TRADE ID,CUSIP,ISSUER,TRADE DT,SETTLE DT,SIDE,PAR,PRICE,NET AMT,DEALER\n";

/** Rows per block. Each block has its own random stream, so blocks can be made on different cores and still add up to the same file. */
export const BLOCK_ROWS = 50_000;

export function blockCount(rows: number) {
  return Math.ceil(rows / BLOCK_ROWS);
}

/** The whole sample: both headers, then every block in order. */
export function makeSample(rows: number, seed = 7): Sample {
  const left = [HEADER_LEFT], right = [HEADER_RIGHT];
  const truth = emptyTruth();
  for (let b = 0; b < blockCount(rows); b++) {
    const blk = makeBlock(rows, b, seed);
    left.push(...blk.left);
    right.push(...blk.right);
    for (const k of Object.keys(truth) as Array<keyof SampleTruth>) for (const v of blk.truth[k]) truth[k].add(v);
  }
  return { left, right, truth };
}

function emptyTruth(): SampleTruth {
  return { price: new Set(), par: new Set(), settle: new Set(), side: new Set(), missingRight: new Set(), extraRight: new Set(), dupRight: new Set() };
}

/** Rows [b * BLOCK_ROWS, ...) of a sample of `rows` rows, without headers. */
export function makeBlock(rows: number, b: number, seed = 7): Sample {
  const r = rng(Math.imul(seed, 0x9e3779b1) ^ Math.imul(b + 1, 0x85ebca6b));
  const pick = <T,>(a: readonly T[]) => a[Math.floor(r() * a.length)];
  const truth = emptyTruth();
  const left: string[] = [], right: string[] = [];
  // lines are collected in arrays and joined a megabyte at a time; growing one
  // string with += builds a deep rope that is slow to read and to collect
  let lbuf: string[] = [], rbuf: string[] = [], llen = 0, rlen = 0;
  const addL = (s: string) => { lbuf.push(s); llen += s.length; };
  const addR = (s: string) => { rbuf.push(s); rlen += s.length; };
  const flush = (force = false) => {
    if (force || llen > 1 << 20) { left.push(lbuf.join("")); lbuf = []; llen = 0; }
    if (force || rlen > 1 << 20) { right.push(rbuf.join("")); rbuf = []; rlen = 0; }
  };
  const tradeDate = "2026-12-11";

  // The same few names and dates repeat on every row; format each once.
  const memo = <T,>(f: (s: string) => T) => { const m = new Map<string, T>(); return (k: string) => { let v = m.get(k); if (v === undefined) m.set(k, (v = f(k))); return v; }; };
  const upper = memo((s) => quote(s.toUpperCase()));
  const padded = memo((s) => quote(s.padEnd(24, " ")));
  const us = memo(usDate), comp = memo(compact);
  const rightLine = (id: number, f: { cusip: string; issuer: string; trade: string; settle: string; side: string; par: number; price: number; net: number; dealer: string }) =>
    [
      String(id).padStart(10, "0"), f.cusip, upper(f.issuer), us(f.trade), comp(f.settle),
      f.side === "BUY" ? "Buy" : "Sell", quote(withCommas(f.par)), f.price.toFixed(4),
      f.net < 0 ? `${(-f.net).toFixed(2)}-` : f.net.toFixed(2),
      padded(f.dealer),
    ].join(",") + "\n";

  const to = Math.min(rows, (b + 1) * BLOCK_ROWS);
  for (let i = b * BLOCK_ROWS; i < to; i++) {
    const id = 4_100_000 + i * 3 + Math.floor(r() * 3);
    let cusip = "";
    for (let k = 0; k < 9; k++) cusip += k < 6 ? ALNUM[Math.floor(r() * 10)] : ALNUM[Math.floor(r() * ALNUM.length)];
    const state = pick(STATES);
    const issuer = `${state} ${pick(["Gen Oblig", "Water & Sewer Rev", "School Dist", "Transit Auth", "Hsg Fin Agy", "Hosp Rev"])} ${2027 + Math.floor(r() * 25)}`;
    const side = r() < 0.55 ? "BUY" : "SELL";
    const par = (1 + Math.floor(r() * 200)) * 5000;
    const price = Math.round((92 + r() * 16) * 1000) / 1000;
    const net = Math.round(par * price) / 100 * (side === "SELL" ? -1 : 1);
    const settle = addDays(tradeDate, r() < 0.9 ? 1 : 2);
    const dealer = pick(DEALERS);
    const key = String(id);

    addL([id, cusip, quote(issuer), tradeDate, settle, side, par.toFixed(2), String(price), net.toFixed(2), quote(dealer)].join(",") + "\n");

    const roll = r();
    const f = { cusip, issuer, trade: tradeDate, settle, side, par, price, net, dealer };
    if (roll < 0.0015) { truth.missingRight.add(key); flush(); continue; }
    if (roll < 0.0045) { f.price = Math.round((price + (r() < 0.5 ? -1 : 1) * (0.01 + Math.floor(r() * 25) / 100)) * 1000) / 1000; truth.price.add(key); }
    else if (roll < 0.0065) { f.par = par + 5000; truth.par.add(key); }
    else if (roll < 0.0075) { f.settle = addDays(settle, 1); truth.settle.add(key); }
    else if (roll < 0.008) { f.side = side === "BUY" ? "SELL" : "BUY"; f.net = -net; truth.side.add(key); }
    addR(rightLine(id, f));
    if (r() < 0.00005 || (i === Math.floor(rows / 2) && truth.dupRight.size === 0)) { addR(rightLine(id, f)); truth.dupRight.add(key); }
    if (r() < 0.001) {
      const extra = 9_000_000 + i;
      addR(rightLine(extra, { ...f, cusip: cusip.slice(0, 6) + "ZZ9" }));
      truth.extraRight.add(String(extra));
    }
    flush();
  }
  flush(true);
  return { left: left.filter((c) => c), right: right.filter((c) => c), truth };
}
