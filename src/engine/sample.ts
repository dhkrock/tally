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
const withCommas = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const quote = (s: string) => (/[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);

function addDays(iso: string, n: number) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
}

export function makeSample(rows: number, seed = 7): Sample {
  const r = rng(seed);
  const pick = <T,>(a: readonly T[]) => a[Math.floor(r() * a.length)];
  const truth: SampleTruth = {
    price: new Set(), par: new Set(), settle: new Set(), side: new Set(),
    missingRight: new Set(), extraRight: new Set(), dupRight: new Set(),
  };
  const left: string[] = ["trade_id,cusip,issuer,trade_date,settle_date,side,par_amount,price,net_amount,dealer\n"];
  const right: string[] = ["TRADE ID,CUSIP,ISSUER,TRADE DT,SETTLE DT,SIDE,PAR,PRICE,NET AMT,DEALER\n"];
  let lbuf = "", rbuf = "";
  const flush = (force = false) => {
    if (force || lbuf.length > 1 << 20) { left.push(lbuf); lbuf = ""; }
    if (force || rbuf.length > 1 << 20) { right.push(rbuf); rbuf = ""; }
  };
  const tradeDate = "2026-12-11";

  const rightLine = (id: number, f: { cusip: string; issuer: string; trade: string; settle: string; side: string; par: number; price: number; net: number; dealer: string }) =>
    [
      String(id).padStart(10, "0"), f.cusip, quote(f.issuer.toUpperCase()), usDate(f.trade), compact(f.settle),
      f.side === "BUY" ? "Buy" : "Sell", quote(withCommas(f.par)), f.price.toFixed(4),
      f.net < 0 ? `${withCommas(-f.net).replaceAll(",", "")}-` : withCommas(f.net).replaceAll(",", ""),
      quote(f.dealer.padEnd(24, " ")),
    ].join(",") + "\n";

  for (let i = 0; i < rows; i++) {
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

    lbuf += [id, cusip, quote(issuer), tradeDate, settle, side, par.toFixed(2), String(price), net.toFixed(2), quote(dealer)].join(",") + "\n";

    const roll = r();
    const f = { cusip, issuer, trade: tradeDate, settle, side, par, price, net, dealer };
    if (roll < 0.0015) { truth.missingRight.add(key); flush(); continue; }
    if (roll < 0.0045) { f.price = Math.round((price + (r() < 0.5 ? -1 : 1) * (0.01 + Math.floor(r() * 25) / 100)) * 1000) / 1000; truth.price.add(key); }
    else if (roll < 0.0065) { f.par = par + 5000; truth.par.add(key); }
    else if (roll < 0.0075) { f.settle = addDays(settle, 1); truth.settle.add(key); }
    else if (roll < 0.008) { f.side = side === "BUY" ? "SELL" : "BUY"; f.net = -net; truth.side.add(key); }
    rbuf += rightLine(id, f);
    if (r() < 0.00005 || (i === Math.floor(rows / 2) && truth.dupRight.size === 0)) { rbuf += rightLine(id, f); truth.dupRight.add(key); }
    if (r() < 0.001) {
      const extra = 9_000_000 + i;
      rbuf += rightLine(extra, { ...f, cusip: cusip.slice(0, 6) + "ZZ9" });
      truth.extraRight.add(String(extra));
    }
    flush();
  }
  flush(true);
  return { left, right, truth };
}
