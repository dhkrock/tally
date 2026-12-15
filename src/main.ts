import { RULE_LABELS, defaultRule, numericDelta, type KeyOptions, type Rule, type RuleKind } from "./engine/rules";
import { breakCount, type ColumnPair, type ReconResult } from "./engine/reconcile";
import { fmtInt, fmtNum, textReport } from "./engine/report";
import type { FromWorker, Preview, SideOptions, ToWorker } from "./messages";

// ---------- state ----------

type Side = "left" | "right";

const files: Record<Side, File | null> = { left: null, right: null };
let preview: Record<Side, Preview> | null = null;
let pairs: ColumnPair[] = [];
let key = new Set<number>(); // indexes into pairs
let result: ReconResult | null = null;
let resultNames = { left: "", right: "" };

const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll(sel)] as T[];
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...kids: Array<Node | string>) => {
  const e = document.createElement(tag);
  const { class: cls, ...rest } = props;
  if (cls) e.className = cls;
  Object.assign(e, rest);
  e.append(...kids);
  return e;
};

// ---------- worker ----------

let worker = makeWorker();
function makeWorker() {
  const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  w.onmessage = (e: MessageEvent<FromWorker>) => onWorker(e.data);
  w.onerror = (e) => showError(e.message || "Something went wrong reading the files.");
  return w;
}
const send = (m: ToWorker) => worker.postMessage(m);

function onWorker(m: FromWorker) {
  switch (m.type) {
    case "sample":
      setFile("left", m.left);
      setFile("right", m.right);
      $$("#files .sample button").forEach((b) => ((b as HTMLButtonElement).disabled = false));
      return;
    case "preview": {
      for (const side of ["left", "right"] as Side[]) {
        const pv = side === "left" ? m.left : m.right;
        const problem = pv.size === 0 ? "is empty" : pv.binary ? "doesn't look like a text file (CSV, TSV or similar)" : pv.headers.length === 0 ? "has no rows" : "";
        if (problem) {
          preview = null;
          $("#setup").hidden = true;
          alertInFiles(`${pv.name} ${problem}.`);
          return;
        }
      }
      $("#files .error")?.remove();
      preview = { left: m.left, right: m.right };
      pairs = m.suggestion.pairs.map((p) => ({ ...p }));
      key = new Set(m.suggestion.key);
      $<HTMLInputElement>("#key-case").checked = m.suggestion.keyOptions.ignoreCase;
      $<HTMLInputElement>("#key-zeros").checked = m.suggestion.keyOptions.ignoreLeadingZeros;
      renderSlots();
      renderPairs();
      $("#setup").hidden = false;
      return;
    }
    case "progress": {
      const pct = Math.min(100, (m.done / m.total) * 100);
      $<HTMLElement>(".progress .bar i").style.width = `${pct}%`;
      const name = files[m.phase]?.name ?? m.phase;
      $(".progress .what").textContent = `reading ${name} · ${Math.floor(pct)}% · ${fmtInt(m.rows)} rows`;
      return;
    }
    case "done":
      running(false);
      result = m.result;
      resultNames = { left: files.left?.name ?? "left", right: files.right?.name ?? "right" };
      renderReport(m.ms);
      return;
    case "cancelled":
      running(false);
      return;
    case "export": {
      const a = el("a", { href: URL.createObjectURL(m.blob), download: `breaks-${stamp()}.csv` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      return;
    }
    case "error":
      running(false);
      showError(m.message);
      return;
  }
}

function showError(msg: string) {
  const p = $("#setup .error");
  p.textContent = msg;
  p.hidden = false;
  if ($("#setup").hidden) alertInFiles(msg);
}
function alertInFiles(msg: string) {
  let p = $("#files .error");
  if (!p) { p = el("p", { class: "error" }); $("#files").append(p); }
  p.textContent = msg;
}

// ---------- step 1: files ----------

const fmtSize = (b: number) => (b < 1e3 ? `${b} B` : b < 1e6 ? `${(b / 1e3).toFixed(0)} KB` : `${(b / 1e6).toFixed(1)} MB`);
const DELIM_NAMES: Record<string, string> = { ",": "comma", "\t": "tab", ";": "semicolon", "|": "pipe" };

function setFile(side: Side, f: File) {
  files[side] = f;
  preview = null;
  result = null;
  $("#report").hidden = true;
  renderSlots();
  requestPreview();
}

function requestPreview(opts?: { left?: Partial<SideOptions>; right?: Partial<SideOptions> }) {
  if (!files.left || !files.right) { $("#setup").hidden = true; return; }
  $("#setup .error").hidden = true;
  send({ type: "preview", left: files.left, right: files.right, leftOpts: opts?.left, rightOpts: opts?.right });
}

function renderSlots() {
  for (const side of ["left", "right"] as Side[]) {
    const slot = $(`.slot[data-side=${side}]`);
    const f = files[side];
    slot.classList.toggle("has", !!f);
    $(".empty", slot).hidden = !!f;
    const picked = $(".picked", slot);
    picked.hidden = !f;
    if (!f) continue;
    const pv = preview?.[side];
    picked.replaceChildren(
      el("strong", {}, f.name),
      el("span", { class: "meta" }, fmtSize(f.size)),
    );
    if (pv) {
      const delim = el("select", { title: "field delimiter" });
      for (const [d, n] of Object.entries(DELIM_NAMES)) delim.append(el("option", { value: d, selected: d === pv.delimiter }, n));
      delim.addEventListener("change", () => requestPreview(sideOpts(side, { delimiter: delim.value })));
      const hdr = el("input", { type: "checkbox", checked: pv.hasHeader });
      hdr.addEventListener("change", () => requestPreview(sideOpts(side, { hasHeader: hdr.checked })));
      // stop clicks on these opening the file picker of the surrounding label
      const opts = el("span", { class: "opts" }, delim, el("label", {}, hdr, " first row is headers"));
      opts.addEventListener("click", (e) => e.stopPropagation());
      opts.addEventListener("mousedown", (e) => e.stopPropagation());
      picked.append(opts);
    }
  }
}

function sideOpts(side: Side, change: Partial<SideOptions>) {
  const cur = (s: Side): Partial<SideOptions> => (preview ? { delimiter: preview[s].delimiter, hasHeader: preview[s].hasHeader } : {});
  return { left: side === "left" ? { ...cur("left"), ...change } : cur("left"), right: side === "right" ? { ...cur("right"), ...change } : cur("right") };
}

for (const slot of $$(".slot")) {
  const side = slot.dataset.side as Side;
  const input = $<HTMLInputElement>("input[type=file]", slot);
  input.addEventListener("change", () => { if (input.files?.[0]) setFile(side, input.files[0]); input.value = ""; });
  slot.addEventListener("dragover", (e) => { e.preventDefault(); slot.classList.add("over"); });
  slot.addEventListener("dragleave", () => slot.classList.remove("over"));
  slot.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    slot.classList.remove("over");
    const fl = [...(e.dataTransfer?.files ?? [])];
    if (fl.length >= 2) { setFile("left", fl[0]); setFile("right", fl[1]); }
    else if (fl[0]) setFile(side, fl[0]);
  });
}
// two files dropped anywhere on the page: first is left, second is right
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e: DragEvent) => {
  e.preventDefault();
  const fl = [...(e.dataTransfer?.files ?? [])];
  if (fl.length >= 2) { files.left = fl[0]; setFile("right", fl[1]); }
  else if (fl[0]) setFile(files.left ? "right" : "left", fl[0]);
});

for (const b of $$<HTMLButtonElement>("#files .sample button")) {
  b.addEventListener("click", () => {
    $$<HTMLButtonElement>("#files .sample button").forEach((x) => (x.disabled = true));
    send({ type: "sample", rows: Number(b.dataset.rows), cores: coresParam() });
  });
}

// ---------- step 2: column pairs ----------

const RULE_KINDS = Object.keys(RULE_LABELS) as RuleKind[];

function renderPairs() {
  if (!preview) return;
  const pv = preview;
  const body = $("table.pairs tbody");
  body.replaceChildren();
  pairs.forEach((p, i) => {
    const isKey = key.has(i);
    const tr = el("tr", { class: isKey ? "is-key" : "" });

    const k = el("input", { type: "checkbox", checked: isKey, title: "match rows on this column" });
    k.addEventListener("change", () => { if (k.checked) key.add(i); else key.delete(i); renderPairs(); });

    const colSelect = (side: Side) => {
      const s = el("select", { class: "col" });
      pv[side].headers.forEach((h, j) => s.append(el("option", { value: String(j), selected: j === p[side] }, h || `column ${j + 1}`)));
      s.addEventListener("change", () => { p[side] = Number(s.value); renderPairs(); });
      return s;
    };

    const kind = el("select", { disabled: isKey });
    for (const r of RULE_KINDS) kind.append(el("option", { value: r, selected: r === p.rule.kind }, RULE_LABELS[r]));
    kind.addEventListener("change", () => { p.rule = defaultRule(kind.value as RuleKind); if (p.rule.kind !== "number") p.total = false; renderPairs(); });

    const opt = el("span", { class: "opt" });
    if (!isKey) ruleOptions(p.rule, opt, () => renderPairs());

    const sum = el("input", { type: "checkbox", checked: !!p.total, disabled: p.rule.kind !== "number" || isKey, title: "add this column up on both sides" });
    sum.addEventListener("change", () => (p.total = sum.checked));

    const a = pv.left.rows[0]?.[p.left] ?? "", b = pv.right.rows[0]?.[p.right] ?? "";
    const firstRow = el("span", { class: "first" }, el("code", {}, show(a)), " ", el("code", {}, show(b)));

    const rm = el("button", { type: "button", class: "x", title: "drop this column", textContent: "×" });
    rm.addEventListener("click", () => {
      pairs.splice(i, 1);
      key = new Set([...key].filter((x) => x !== i).map((x) => (x > i ? x - 1 : x)));
      renderPairs();
    });

    tr.append(
      el("td", { class: "k" }, k),
      el("td", {}, colSelect("left")),
      el("td", { class: "arrow" }, "↔"),
      el("td", {}, colSelect("right")),
      el("td", {}, isKey ? el("span", { class: "keytag" }, "key") : kind),
      el("td", {}, opt),
      el("td", { class: "k" }, sum),
      el("td", {}, firstRow),
      el("td", {}, rm),
    );
    body.append(tr);
  });
  $<HTMLButtonElement>("#run").disabled = key.size === 0;
  $<HTMLButtonElement>("#run").title = key.size ? "" : "tick at least one key column";
}

const show = (s: string) => (s === "" ? "(blank)" : s.length > 28 ? s.slice(0, 27) + "…" : s);

function ruleOptions(rule: Rule, into: HTMLElement, changed: () => void) {
  if (rule.kind === "number") {
    const t = el("input", { type: "number", min: "0", step: "any", value: String(rule.tolerance), class: "tol", title: "allowed difference" });
    t.addEventListener("input", () => { const v = Number(t.value); rule.tolerance = v >= 0 ? v : 0; });
    into.append("within ± ", t);
  } else if (rule.kind === "text") {
    const c = el("input", { type: "checkbox", checked: rule.ignoreCase });
    c.addEventListener("change", () => { rule.ignoreCase = c.checked; changed(); });
    into.append(el("label", {}, c, " ignore case"));
  } else if (rule.kind === "date") {
    const c = el("input", { type: "checkbox", checked: rule.dayFirst });
    c.addEventListener("change", () => { rule.dayFirst = c.checked; changed(); });
    into.append(el("label", {}, c, " day first (31/12)"));
  }
}

$("#add-pair").addEventListener("click", () => {
  if (!preview) return;
  const usedL = new Set(pairs.map((p) => p.left)), usedR = new Set(pairs.map((p) => p.right));
  const l = preview.left.headers.findIndex((_, i) => !usedL.has(i));
  const r = preview.right.headers.findIndex((_, i) => !usedR.has(i));
  pairs.push({ name: preview.left.headers[Math.max(0, l)] ?? "column", left: Math.max(0, l), right: Math.max(0, r), rule: defaultRule("text"), total: false });
  renderPairs();
});

// ---------- running ----------

function keyOptions(): KeyOptions {
  return { ignoreCase: $<HTMLInputElement>("#key-case").checked, ignoreLeadingZeros: $<HTMLInputElement>("#key-zeros").checked };
}

function running(on: boolean) {
  $(".progress").hidden = !on;
  $<HTMLButtonElement>("#run").disabled = on;
  if (on) {
    $<HTMLElement>(".progress .bar i").style.width = "0%";
    $(".progress .what").textContent = "starting…";
  }
}

$("#run").addEventListener("click", () => {
  if (!preview || !files.left || !files.right || !key.size) return;
  $("#setup .error").hidden = true;
  const keyIdx = [...key].sort((a, b) => a - b);
  const cfgPairs = pairs.map((p, i) => ({
    ...p,
    name: preview!.left.headers[p.left] || p.name,
    rule: key.has(i) ? ({ kind: "ignore" } as Rule) : p.rule,
    total: !key.has(i) && !!p.total,
  }));
  running(true);
  send({
    type: "run",
    left: files.left,
    right: files.right,
    leftOpts: { delimiter: preview.left.delimiter, hasHeader: preview.left.hasHeader },
    rightOpts: { delimiter: preview.right.delimiter, hasHeader: preview.right.hasHeader },
    config: {
      leftKey: keyIdx.map((i) => cfgPairs[i].left),
      rightKey: keyIdx.map((i) => cfgPairs[i].right),
      key: keyOptions(),
      pairs: cfgPairs,
    },
    cores: coresParam(),
  });
});

$("#cancel").addEventListener("click", () => {
  // terminating is instant even mid-read; start a fresh worker for next time
  worker.terminate();
  worker = makeWorker();
  running(false);
});

// ---------- report ----------

type Tab = "diff" | "left" | "right" | "dup";
let tab: Tab = "diff";
let colFilter: number | null = null;
let rows: Array<{ text: string; open: () => void }> = [];
let selected = -1;
const LINE = 24; // px, one printout line

function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function renderReport(ms: number) {
  const r = result!;
  const total = breakCount(r);
  $("#report").hidden = false;
  const st = $(".stamp");
  st.textContent = total === 0 ? "in balance" : "out of balance";
  st.className = `stamp ${total === 0 ? "ok" : "bad"}`;

  const W = 74;
  const lines: Array<Node[]> = [];
  const text = (s: string) => [document.createTextNode(s)];
  const now = new Date();
  lines.push(text(`TALLY RECONCILIATION`.padEnd(W - 16) + now.toLocaleString("en-US", { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" }).padStart(16)));
  lines.push(text(`LEFT   ${resultNames.left}`));
  lines.push(text(`RIGHT  ${resultNames.right}`));
  lines.push(text(`KEY    ${pairs.filter((_, i) => key.has(i)).map((p) => p.name).join(" + ")}${keyOptions().ignoreLeadingZeros ? "  (leading zeros ignored)" : ""}`));
  lines.push(text(""));
  const lead = (label: string, value: string, go?: Tab) => {
    const dots = label.padEnd(W - value.length, ".");
    if (!go || value === "0") return text(dots + value);
    const a = el("button", { type: "button", class: "jump", textContent: value });
    a.addEventListener("click", () => { setTab(go); $(".list").scrollIntoView({ behavior: "smooth", block: "center" }); });
    return [document.createTextNode(dots), a];
  };
  lines.push(lead("rows in left", fmtInt(r.leftRows)));
  lines.push(lead("rows in right", fmtInt(r.rightRows)));
  lines.push(lead("matched, every column agrees", fmtInt(r.matched)));
  lines.push(lead("matched by key, values differ", fmtInt(r.mismatched), "diff"));
  lines.push(lead("only in left", fmtInt(r.onlyLeft), "left"));
  lines.push(lead("only in right", fmtInt(r.onlyRight), "right"));
  lines.push(lead("duplicate keys", fmtInt(r.duplicates), "dup"));
  if (r.blankKeys.left + r.blankKeys.right) lines.push(lead("rows with a blank key (skipped)", fmtInt(r.blankKeys.left + r.blankKeys.right)));
  lines.push(text(""));
  const diffCols = r.pairs.map((p, i) => ({ p, i })).filter(({ i }) => r.perColumn[i] > 0);
  if (diffCols.length) {
    lines.push(text("DIFFERENCES BY COLUMN"));
    const most = Math.max(...diffCols.map(({ i }) => r.perColumn[i]));
    for (const { p, i } of diffCols) {
      const bar = "#".repeat(Math.max(1, Math.round((r.perColumn[i] / most) * 20)));
      const d = r.maxDelta[i];
      const label = `${p.name.slice(0, 18).padEnd(19)}${bar.padEnd(22)}${d !== null ? `max ${d > 0 ? "+" : ""}${fmtNum(d)}` : ""}`;
      const value = fmtInt(r.perColumn[i]);
      const a = el("button", { type: "button", class: "jump", textContent: value });
      a.addEventListener("click", () => { colFilter = i; setTab("diff"); $(".list").scrollIntoView({ behavior: "smooth", block: "center" }); });
      lines.push([document.createTextNode(label.padEnd(W - value.length, " ")), a]);
    }
    lines.push(text(""));
  }
  if (r.totals.length) {
    lines.push(text(`${"CONTROL TOTALS".padEnd(14)}${"left".padStart(20)}${"right".padStart(20)}${"difference".padStart(20)}`));
    for (const t of r.totals) {
      const diff = t.right - t.left;
      const line = `${t.name.slice(0, 13).padEnd(14)}${fmtNum(t.left).padStart(20)}${fmtNum(t.right).padStart(20)}`;
      const dtxt = fmtNum(diff).padStart(20);
      lines.push(Math.abs(diff) > 1e-9 ? [document.createTextNode(line), el("span", { class: "red" }, dtxt)] : text(line + dtxt));
    }
    lines.push(text(""));
  }
  lines.push(text(total === 0
    ? "THE TWO FILES AGREE."
    : `${fmtInt(total)} ${total === 1 ? "ROW NEEDS" : "ROWS NEED"} A LOOK.`.padEnd(W - 14) + `${(ms / 1000).toFixed(1)}s`.padStart(14)));
  if (r.truncated) lines.push(text("(the lists below are capped at 50,000 rows each; counts are exact)"));

  $("#summary").replaceChildren(...lines.map((parts) => el("div", { class: "ln" }, ...(parts.length && (parts[0] as Text).data !== "" ? parts : [" "]))));
  colFilter = null;
  setTab(r.mismatched ? "diff" : r.onlyLeft ? "left" : r.onlyRight ? "right" : r.duplicates ? "dup" : "diff");
  $("#report").scrollIntoView({ behavior: "smooth", block: "start" });
}

function setTab(t: Tab) {
  const r = result!;
  tab = t;
  selected = -1;
  const counts: Record<Tab, number> = { diff: r.mismatched, left: r.onlyLeft, right: r.onlyRight, dup: r.duplicates };
  const labels: Record<Tab, string> = { diff: "values differ", left: "only in left", right: "only in right", dup: "duplicate keys" };
  $(".tabs").replaceChildren(...(Object.keys(labels) as Tab[]).map((k) => {
    const b = el("button", { type: "button", role: "tab", className: k === tab ? "on" : "", textContent: `${labels[k]} ${fmtInt(counts[k])}` });
    b.setAttribute("aria-selected", String(k === tab));
    b.addEventListener("click", () => { if (k !== "diff") colFilter = null; setTab(k); });
    return b;
  }));

  // filters by column, for differences
  const f = $(".filters");
  f.replaceChildren();
  if (tab === "diff" && r.mismatched) {
    const mk = (label: string, i: number | null) => {
      const b = el("button", { type: "button", className: colFilter === i ? "on" : "", textContent: label });
      b.addEventListener("click", () => { colFilter = i; setTab("diff"); });
      return b;
    };
    f.append("show: ", mk("every column", null), ...r.pairs.map((p, i) => (r.perColumn[i] ? mk(`${p.name} ${fmtInt(r.perColumn[i])}`, i) : null)).filter((x): x is HTMLButtonElement => !!x));
  }
  buildRows();
  $(".detail").replaceChildren();
}

const cell = (s: string, w: number) => {
  const t = s.trim() === "" ? "(blank)" : s.trim();
  return (t.length > w ? t.slice(0, w - 1) + "…" : t).padEnd(w);
};

function buildRows() {
  const r = result!;
  const head = $(".list-head");
  rows = [];
  if (tab === "diff") {
    head.textContent = `${"KEY".padEnd(14)}${"LINE".padEnd(14)}WHAT DIFFERS (left → right)`;
    for (const b of r.breaks) {
      if (colFilter !== null && !b.cols.includes(colFilter)) continue;
      const parts = b.cols.map((c) => {
        const rule = r.pairs[c].rule;
        const d = rule.kind === "number" ? numericDelta(b.left[c], b.right[c], rule.decimalComma) : null;
        return `${r.pairs[c].name}: ${b.left[c].trim() || "(blank)"} → ${b.right[c].trim() || "(blank)"}${d !== null ? ` (${d > 0 ? "+" : ""}${fmtNum(d)})` : ""}`;
      });
      rows.push({ text: `${cell(b.key, 13)} ${`${b.leftLine}/${b.rightLine}`.padEnd(13)} ${parts.join("; ")}`, open: () => detailBreak(b) });
    }
  } else if (tab === "left" || tab === "right") {
    const list = tab === "left" ? r.onlyLeftRows : r.onlyRightRows;
    const nonKey = r.pairs.map((p, i) => ({ p, i })).filter(({ p }) => p.rule.kind !== "ignore");
    head.textContent = `${"KEY".padEnd(14)}${"LINE".padEnd(9)}${nonKey.slice(0, 4).map(({ p }) => p.name.slice(0, 15).padEnd(17)).join("")}`;
    for (const x of list) {
      rows.push({
        text: `${cell(x.key, 13)} ${String(x.line).padEnd(8)} ${nonKey.slice(0, 4).map(({ i }) => cell(x.values[i] ?? "", 16)).join(" ")}`,
        open: () => detailOne(x.values, tab as "left" | "right", x.line),
      });
    }
  } else {
    head.textContent = `${"KEY".padEnd(14)}${"SIDE".padEnd(8)}${"LINE".padEnd(10)}FIRST SEEN ON LINE`;
    for (const d of r.duplicateRows) rows.push({ text: `${cell(d.key, 13)} ${d.side.padEnd(7)} ${String(d.line).padEnd(9)} ${d.firstLine}`, open: () => {} });
  }
  const list = $(".list");
  $<HTMLElement>(".spacer", list).style.height = `${rows.length * LINE}px`;
  list.style.height = `${Math.min(18, Math.max(rows.length, 1)) * LINE}px`;
  list.scrollTop = 0;
  paintList();
  if (!rows.length) {
    const empty = el("div", { class: "row", textContent: "nothing here" });
    empty.style.top = "0";
    $(".list").append(empty);
  }
}

function paintList() {
  const list = $(".list");
  $$(".row", list).forEach((n) => n.remove());
  const from = Math.max(0, Math.floor(list.scrollTop / LINE) - 4);
  const to = Math.min(rows.length, from + Math.ceil(list.clientHeight / LINE) + 8);
  const frag = document.createDocumentFragment();
  for (let i = from; i < to; i++) {
    const d = el("div", { class: `row${i === selected ? " sel" : ""}`, textContent: rows[i].text });
    d.style.top = `${i * LINE}px`;
    d.dataset.i = String(i);
    frag.append(d);
  }
  list.append(frag);
}

$(".list").addEventListener("scroll", () => requestAnimationFrame(paintList));
$(".list").addEventListener("click", (e) => {
  const row = (e.target as HTMLElement).closest(".row") as HTMLElement | null;
  if (!row?.dataset.i) return;
  pick(Number(row.dataset.i));
});
$(".list").addEventListener("keydown", (e) => {
  if (!rows.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    pick(Math.max(0, Math.min(rows.length - 1, selected + (e.key === "ArrowDown" ? 1 : -1))));
    const list = $(".list");
    const y = selected * LINE;
    if (y < list.scrollTop) list.scrollTop = y;
    else if (y + LINE > list.scrollTop + list.clientHeight) list.scrollTop = y + LINE - list.clientHeight;
  }
});

function pick(i: number) {
  selected = i;
  rows[i].open();
  paintList();
}

function detailBreak(b: ReconResult["breaks"][number]) {
  const r = result!;
  const t = el("table", { class: "side" });
  t.append(el("tr", {}, el("th", {}, "column"), el("th", {}, `left, line ${b.leftLine}`), el("th", {}, `right, line ${b.rightLine}`)));
  r.pairs.forEach((p, i) => {
    const bad = b.cols.includes(i);
    t.append(el("tr", { class: bad ? "bad" : "" }, el("td", {}, p.name), el("td", {}, b.left[i] ?? ""), el("td", {}, b.right[i] ?? "")));
  });
  $(".detail").replaceChildren(t);
}

function detailOne(values: string[], side: Side, line: number) {
  const r = result!;
  const t = el("table", { class: "side" });
  t.append(el("tr", {}, el("th", {}, "column"), el("th", {}, `${side}, line ${line}`)));
  r.pairs.forEach((p, i) => t.append(el("tr", {}, el("td", {}, p.name), el("td", {}, values[i] ?? ""))));
  $(".detail").replaceChildren(t);
}

$("#download").addEventListener("click", () => send({ type: "export" }));
$("#print").addEventListener("click", () => print());
$("#copy").addEventListener("click", async () => {
  if (!result) return;
  const b = $<HTMLButtonElement>("#copy");
  try {
    await navigator.clipboard.writeText(textReport(result, resultNames));
    b.textContent = "copied";
  } catch {
    b.textContent = "couldn't reach the clipboard";
  }
  setTimeout(() => (b.textContent = "copy summary as text"), 1600);
});

/** ?cores=N in the address caps how many cores a run uses (for comparing speeds). */
function coresParam(): number | undefined {
  const n = Number(new URLSearchParams(location.search).get("cores"));
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}
