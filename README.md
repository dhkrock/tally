# tally

Compare two exports of what should be the same data, matched by key, and see every row that doesn't agree.

**Try it:** https://dhkrock.github.io/temp-name/ (click "10,000 trades" to load sample data)

![A reconciliation report on tractor-feed printout paper](docs/report.png)

## Why I built it

At Fidelity I worked on a nightly reconciliation job that compared our tables against files from the mainframe and emailed the results before people got in. Most of the work wasn't the comparing. It was making sure `1,500,000.00`, `1500000` and a zero-padded id all counted as the same thing, so the report only showed differences someone actually had to deal with.

This is a general version of that idea, written from scratch on my own time. Give it any two CSV/TSV files and it will:

- line up the columns by name (`Net Amt` and `net_amount` are the same column) and guess the key
- compare each column with a rule: number (with a tolerance), date, text (ignoring case and extra spaces) or exact
- sort every row into **matched**, **values differ**, **only in left**, **only in right** or **duplicate key**
- add up amount columns on both sides (control totals)
- let you download every break as a CSV

It all runs in the browser tab. The files are never uploaded.

## How it works

The left file is read first and each row is stored in a hash map by its key. The right file then streams past: each row is looked up, compared, and crossed off. Whatever is still in the map at the end was missing from the right. That is one pass over each file, with memory needed for the left side only.

Some decisions and their tradeoffs:

- **Hash join, not sort-merge.** Sorting both files first would use less memory, but it needs two extra passes and either the whole file in memory or temp files, which a browser tab doesn't have. Real reconciliation files usually fit, so I kept the single pass. The limit: the left file has to fit in memory.
- **Held rows are packed into one string.** Keeping each held row as an array of strings used about 500 MB for a million rows. Joining just the compared columns into one string per row brought that down to about 230 MB. They're split again only when the matching right row turns up.
- **Streaming parser with a fast path.** The CSV parser takes text in chunks of any size, so a 250 MB file is never one string. Ordinary lines are cut up with `indexOf` and `slice`; anything unusual (a `""` escape, a line break inside quotes, a lone `\r`) falls back to a character-by-character state machine. The tests feed both the same text in every possible chunking and check that the records are identical.
- **Rules know about real exports.** `12.00-` (mainframe), `(12.00)` (spreadsheet) and `-12` are equal. So are `2026-12-11`, `12/11/2026` and `20261211`. `10,5` is read as ten and a half when a column uses decimal commas. A small amount of float slack means `0.1 + 0.2` never shows up as a break.
- **Every core, split by key.** For big files the worker starts one helper per core. Each helper reads both files but only matches the keys that hash to it, so a key and all its duplicates always land on the same helper. The results are merged back in file order. Reading is repeated on every core, which is the price for not having to pass rows between workers (shared memory isn't available on GitHub Pages). To keep that cheap, a helper cuts out only the key of each line and skips the rest of the line unless the key is its own. It all runs off the main thread, so the page stays responsive and a run can be cancelled.
- **Control totals use compensated summation.** Adding a million amounts one at a time in floating point drifts by a fraction of a cent. A Neumaier sum stays on the exact figure, and the helpers' partial sums combine without losing anything.
- **Detail lists are capped at 50,000 rows each.** The counts stay exact. The download from the CLI has no cap.

## Speed

Measured with `npm run bench` (Node 22, one core). The sample data is municipal bond trades, 10 columns:

| rows each side | CSV size | time | memory held |
| --: | --: | --: | --: |
| 100,000 | 24 MB | 0.7 s | 23 MB |
| 1,000,000 | 236 MB | 6.9 s | 233 MB |

In Chrome on a 4-core machine, a million rows a side reconciles in about 4 seconds using every core (6.4 s on one), and making that much sample data takes about 2. Add `?cores=1` (or any number) to the page address to cap the cores and compare.

Where the time went, and what changed it:

- Making the 1M sample took over a minute, almost all of it in `toLocaleString`, which costs about 25 µs a call. A ten-line comma formatter replaced it, giving the same bytes, and the sample is now made in independent blocks on every core.
- In Chrome, `indexOf("\r")` over a 1 MB chunk became about a hundred times slower once V8 optimised the parser. A regex search does the same job without the slowdown.
- Each right-hand row used to do four hash-map operations (two lookups, a set and a delete). Marking the left entry as matched cuts that to one. On a million-entry map every lookup is a cache miss, so this mattered.
- Numbers like `1,234.50` and `1234.50-` went through three regexes. A character scanner handles the common shapes and gives exactly the same results, which a fuzz test checks against the full parser.

## Command line

The same engine runs from the command line, for scheduled jobs. It exits with 0 when the files balance and 1 when they don't, so cron or CI can act on the result.

```sh
npm install && npm run build:cli
node dist-cli/tally.mjs ledger.csv confirms.csv --tolerance price=0.005 --out breaks.csv
```

```
------------------------------------------------------------------------------
  rows in left........................................................50,000
  rows in right.......................................................49,978
  matched exactly.....................................................49,597
  matched by key, values differ..........................................327
  only in left............................................................76
  only in right...........................................................53
  duplicate keys...........................................................1
...
  OUT OF BALANCE: 457 rows need a look
```

Options: `--key`, `--tolerance col=x`, `--rule col=kind`, `--ignore col`, `--no-header`, `--delimiter`, `--out`, `--json`.

## The sample data

`src/engine/sample.ts` generates a day of municipal bond trades twice. One copy is a firm's ledger. The other is a dealer's mainframe file with different column names, zero-padded ids, US dates, thousands separators, trailing-minus negatives and space-padded names. None of those count as differences. Then it plants a known set of real breaks: wrong prices, wrong par amounts, settle dates off by a day, flipped sides, missing trades, extra trades and a duplicate. The end-to-end test checks that tally finds exactly those, and nothing else.

## Running it

```sh
npm install
npm run dev     # the web app
npm test        # 20 tests: parser, rules, engine, end to end
npm run bench   # timings at 100k and 1M rows
```

TypeScript, Vite, no UI framework. Tests use `node:test`. Every push to `main` runs the tests and deploys to GitHub Pages.

## Limits

- The left file must fit in memory (about 150 bytes per row).
- Reads UTF-8, UTF-16 (Excel's "Unicode Text") and Windows-1252 (older Excel CSVs). The encoding is guessed from the bytes and shown next to the file name when it isn't UTF-8.
- A quote that never closes swallows the rest of the file into one value, as it would in any CSV reader. Tally reports the line it started on and counts it as a break, so a cut-off file can't come out in balance.
- One header row at most.
- Keys are compared after trimming. Ignoring case and leading zeros are options.
