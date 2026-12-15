// Write the sample files to disk: node make-sample.mjs 100000 out-dir
import { writeFileSync, mkdirSync } from "node:fs";
import { makeSample } from "../src/engine/sample";
const n = Number(process.argv[2] ?? 10000), dir = process.argv[3] ?? "sample";
mkdirSync(dir, { recursive: true });
const s = makeSample(n);
writeFileSync(`${dir}/ledger_trades.csv`, s.left.join(""));
writeFileSync(`${dir}/dealer_confirms.csv`, s.right.join(""));
console.log(`wrote ${n} trades to ${dir}/`);
