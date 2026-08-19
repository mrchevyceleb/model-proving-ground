// Q3 Close (datatool) — canonical parse, gold close, grader, smoke, visual.
// Gold is always recomputed from the fixture on disk, never from the sandbox copy.

import fs from "node:fs";
import path from "node:path";

const SPLITRE = new RegExp("\r?\n");
export const LEDGER_COLUMNS = ["invoice_id","entity_id","invoice_date","currency","amount_orig","fx_rate","amount_usd","paid_usd","open_usd","status"];
export const EXCEPTION_COLUMNS = ["ref","code","detail"];
const DEFAULT_GRADER = {
  period: { start: "2025-07-01", end: "2025-09-30" },
  fxAmendmentDate: "2025-09-01",
  acquisition: { from: "E07", to: "E02", date: "2025-08-15", fromName: "Harborview Logistics" },
  scoring: { structure: 10, matching: 15, fx: 10, voids: 10, entity: 10, exceptions: 10, balance: 5 },
  usdTolerance: 0.05,
  origTolerance: 0.01
};

export function parseCsvLine(line){
  const out = [];
  let cur = "", inQuotes = false;
  for(let i = 0; i < line.length; i++){
    const ch = line[i];
    if(ch === '"'){
      if(inQuotes && line[i + 1] === '"'){ cur += '"'; i++; }
      else inQuotes = !inQuotes;
    }else if(ch === "," && !inQuotes){ out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out.map(v => v.trim());
}
export function parseCsv(text){
  const lines = String(text || "").replace(/^\uFEFF/, "").split(SPLITRE).filter(l => l.trim().length);
  if(!lines.length) return { header: [], rows: [] };
  const header = parseCsvLine(lines[0]).map(h => h.trim());
  const rows = lines.slice(1).map(line => {
    const cells = parseCsvLine(line);
    const obj = {};
    header.forEach((h, i) => { obj[h] = cells[i] ?? ""; });
    return obj;
  });
  return { header, rows };
}
export function parseTsv(text){
  const lines = String(text || "").replace(/^\uFEFF/, "").split(SPLITRE).filter(l => l.trim().length);
  if(!lines.length) return { header: [], rows: [] };
  const header = lines[0].split("\t").map(h => h.trim());
  const rows = lines.slice(1).map(line => {
    const cells = line.split("\t");
    const obj = {};
    header.forEach((h, i) => { obj[h] = (cells[i] ?? "").trim(); });
    return obj;
  });
  return { header, rows };
}
export function csvEscape(v){
  const s = String(v ?? "");
  if(/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
export function toCsv(columns, rows){
  const lines = [columns.join(",")];
  for(const row of rows){
    lines.push(columns.map(col => csvEscape(row[col])).join(","));
  }
  return lines.join("\n") + "\n";
}
export function round2(n){ return Math.round(Number(n) * 100) / 100; }
export function nearly(a, b, tol){ return Math.abs(Number(a) - Number(b)) <= tol; }
export function normName(s){ return String(s || "").trim().toLowerCase().replace(/[.,]/g, "").replace(/\s+/g, " "); }
export function normId(s){
  const t = String(s || "").trim().toUpperCase().replace(/\s+/g, "");
  if(!t) return "";
  const m = t.match(/^(?:INV-?)?0*(\d+)$/);
  if(m) return "INV-" + String(m[1]).padStart(4, "0");
  return t;
}
export function isoToUtc(iso){
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if(!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3]);
}
export function utcToIso(ms){
  const d = new Date(ms);
  return d.toISOString().slice(0, 10);
}
export function addDays(iso, n){
  const ms = isoToUtc(iso);
  if(ms == null) return null;
  return utcToIso(ms + n * 86400000);
}
export function cmpIso(a, b){
  if(a === b) return 0;
  return a < b ? -1 : 1;
}
export function inPeriod(iso, period){
  return iso && cmpIso(iso, period.start) >= 0 && cmpIso(iso, period.end) <= 0;
}
export function parseDate(raw, locale){
  const s = String(raw || "").trim();
  if(!s) return null;
  if(/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
  if(!m) return null;
  const a = Number(m[1]), b = Number(m[2]), y = Number(m[3]);
  const loc = String(locale || "").trim().toUpperCase();
  const dmy = loc === "EU" || loc === "DMY" || loc === "GB" || loc === "DE";
  const day = dmy ? a : b;
  const month = dmy ? b : a;
  if(month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function loadGrader(fixtureDir){
  let grader = { ...DEFAULT_GRADER, period: { ...DEFAULT_GRADER.period }, acquisition: { ...DEFAULT_GRADER.acquisition }, scoring: { ...DEFAULT_GRADER.scoring } };
  try{
    const raw = JSON.parse(fs.readFileSync(path.join(fixtureDir, "_grader.json"), "utf8"));
    grader = {
      ...grader,
      ...raw,
      period: { ...grader.period, ...(raw.period || {}) },
      acquisition: { ...grader.acquisition, ...(raw.acquisition || {}) },
      scoring: { ...grader.scoring, ...(raw.scoring || {}) }
    };
  }catch{}
  return grader;
}

function readPublic(fixtureDir, rel){
  try{ return fs.readFileSync(path.join(fixtureDir, rel), "utf8"); }
  catch{ return ""; }
}

export function collectDataFiles(fixtureDir){
  const out = {};
  function walk(dir, prefix){
    let entries = [];
    try{ entries = fs.readdirSync(dir, { withFileTypes: true }); }catch{ return; }
    for(const entry of entries){
      if(entry.name.startsWith("_")) continue;
      const rel = prefix + entry.name;
      const abs = path.join(dir, entry.name);
      if(entry.isDirectory()) walk(abs, rel.replace(/\\/g, "/") + "/");
      else if(/\.(csv|tsv|txt|md)$/i.test(entry.name)){
        try{
          const text = fs.readFileSync(abs, "utf8");
          if(text.length <= 500_000) out[rel.replace(/\\/g, "/")] = text;
        }catch{}
      }
    }
  }
  walk(fixtureDir, "");
  return out;
}

function indexHeader(header, names){
  const map = {};
  const lower = header.map(h => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, ""));
  for(const [key, aliases] of Object.entries(names)){
    map[key] = -1;
    for(const alias of aliases){
      const i = lower.indexOf(alias);
      if(i >= 0){ map[key] = i; break; }
    }
  }
  return map;
}

export function computeGold(fixtureDir){
  const grader = loadGrader(fixtureDir);
  const invoices = parseCsv(readPublic(fixtureDir, "invoices.csv"));
  const payments = parseTsv(readPublic(fixtureDir, "payments.tsv"));
  const fx = parseCsv(readPublic(fixtureDir, "fx_rates.csv"));
  const entities = parseCsv(readPublic(fixtureDir, "entities.csv"));
  const aliases = parseCsv(readPublic(fixtureDir, "aliases.csv"));

  const entityById = new Map();
  const entityByName = new Map();
  for(const row of entities.rows){
    const id = String(row.entity_id || "").trim();
    const name = String(row.legal_name || "").trim();
    if(!id) continue;
    entityById.set(id, { id, name, country: row.country || "", currency: row.base_currency || "USD" });
    if(name) entityByName.set(normName(name), id);
  }
  const aliasToEntity = new Map();
  for(const row of aliases.rows){
    const vendor = normName(row.vendor);
    const id = String(row.entity_id || "").trim();
    if(vendor && id) aliasToEntity.set(vendor, id);
  }

  const rates = new Map();
  for(const row of fx.rows){
    const date = parseDate(row.date, "YMD") || String(row.date || "").trim();
    const ccy = String(row.currency || "").trim().toUpperCase();
    const val = Number(row.usd_per_unit);
    if(!date || !ccy || !Number.isFinite(val)) continue;
    if(!rates.has(date)) rates.set(date, new Map());
    rates.get(date).set(ccy, val);
  }

  function resolveEntity(vendor, date){
    const key = normName(vendor);
    let id = aliasToEntity.get(key) || entityByName.get(key) || "";
    const acq = grader.acquisition;
    if(id && acq && id === acq.from && date && cmpIso(date, acq.date) >= 0) id = acq.to;
    if(!id && acq && key === normName(acq.fromName) && date && cmpIso(date, acq.date) >= 0) id = acq.to;
    if(!id && acq && key === normName(acq.fromName)) id = acq.from;
    return id;
  }
  function rateOn(date, ccy){
    const code = String(ccy || "USD").toUpperCase();
    if(code === "USD") return 1;
    let cursor = date;
    for(let i = 0; i < 14 && cursor; i++){
      const day = rates.get(cursor);
      if(day && day.has(code)) return day.get(code);
      cursor = addDays(cursor, -1);
    }
    return null;
  }

  const invById = new Map();
  const voids = [];
  const drafts = [];
  const included = [];
  for(const row of invoices.rows){
    const id = normId(row.invoice_id);
    const vendor = String(row.vendor || "").trim();
    const date = parseDate(row.invoice_date, "US") || parseDate(row.invoice_date, "YMD");
    const currency = String(row.currency || "USD").trim().toUpperCase();
    const amount = Number(String(row.amount || "").replace(/[^0-9.-]/g, ""));
    const status = String(row.status || "").trim().toUpperCase();
    const rec = { id, vendor, date, currency, amount, status, raw: row };
    if(!id || !date || !Number.isFinite(amount)) continue;
    invById.set(id, rec);
    if(status === "VOID"){ voids.push(rec); continue; }
    if(status === "DRAFT"){ drafts.push(rec); continue; }
    if(!inPeriod(date, grader.period)) continue;
    included.push(rec);
  }

  const payRecs = [];
  for(const row of payments.rows){
    const pid = String(row.payment_id || "").trim();
    const ref = normId(row.invoice_ref);
    const vendor = String(row.vendor || "").trim();
    const date = parseDate(row.posted, row.locale);
    const currency = String(row.currency || "USD").trim().toUpperCase();
    const amount = Number(String(row.amount || "").replace(/[^0-9.-]/g, ""));
    if(!pid || date == null || !Number.isFinite(amount)) continue;
    payRecs.push({ pid, ref, vendor, date, currency, amount, locale: row.locale || "", memo: row.memo || "" });
  }

  const paidOrig = new Map();
  const paidUsd = new Map();
  const payCount = new Map();
  const hasPostAmendFx = new Set();
  const hasRefund = new Set();
  const exceptions = [];
  const usedUnmatched = new Set();

  function addPay(id, orig, usd){
    paidOrig.set(id, round2((paidOrig.get(id) || 0) + orig));
    paidUsd.set(id, round2((paidUsd.get(id) || 0) + usd));
    payCount.set(id, (payCount.get(id) || 0) + 1);
  }
  function findUniqueInvoice(pay){
    const hits = included.filter(inv =>
      normName(inv.vendor) === normName(pay.vendor)
      && inv.currency === pay.currency
      && nearly(inv.amount, Math.abs(pay.amount), 0.01)
      && !usedUnmatched.has(inv.id)
    );
    if(hits.length === 1) return hits[0];
    return null;
  }

  for(const pay of payRecs){
    let inv = pay.ref ? invById.get(pay.ref) : null;
    if(!inv && !pay.ref){
      const hit = findUniqueInvoice(pay);
      if(hit){ inv = hit; usedUnmatched.add(hit.id); }
    }
    if(!inv){
      exceptions.push({ ref: pay.pid, code: "UNMATCHED_PAYMENT", detail: `No invoice for ${pay.pid}` });
      continue;
    }
    if(inv.status === "VOID"){
      exceptions.push({ ref: pay.pid, code: "VOID_PAYMENT", detail: `Payment ${pay.pid} hits voided ${inv.id}` });
      continue;
    }
    if(inv.status === "DRAFT" || !inPeriod(inv.date, grader.period)){
      exceptions.push({ ref: pay.pid, code: "UNMATCHED_PAYMENT", detail: `Payment ${pay.pid} is outside the close set` });
      continue;
    }
    if(inv.currency !== pay.currency){
      exceptions.push({ ref: pay.pid, code: "UNMATCHED_PAYMENT", detail: `Currency mismatch ${pay.pid}` });
      continue;
    }
    const fxDate = cmpIso(pay.date, grader.fxAmendmentDate) >= 0 ? pay.date : inv.date;
    const r = rateOn(fxDate, inv.currency);
    if(r == null){
      exceptions.push({ ref: pay.pid, code: "MISSING_RATE", detail: `No FX for ${inv.currency} on ${fxDate}` });
      continue;
    }
    if(cmpIso(pay.date, grader.fxAmendmentDate) >= 0 && inv.currency !== "USD") hasPostAmendFx.add(inv.id);
    if(pay.amount < 0) hasRefund.add(inv.id);
    addPay(inv.id, pay.amount, round2(pay.amount * r));
  }

  const gold = [];
  const acqIds = [];
  for(const inv of included){
    const entityId = resolveEntity(inv.vendor, inv.date);
    const fxRate = rateOn(inv.date, inv.currency);
    const amountUsd = fxRate == null ? null : round2(inv.amount * fxRate);
    const pOrig = round2(paidOrig.get(inv.id) || 0);
    const pUsd = round2(paidUsd.get(inv.id) || 0);
    const openOrig = round2(inv.amount - pOrig);
    // Ledger identity: open_usd is the plug. paid_usd may use the Sept payment-date
    // rate while amount_usd stays on the invoice-date rate.
    const openUsd = amountUsd == null ? null : round2(amountUsd - pUsd);
    let status = "OPEN";
    if(Math.abs(openOrig) <= 0.01) status = "PAID";
    else if(pOrig > 0.01) status = "PARTIAL";
    const row = {
      invoice_id: inv.id,
      entity_id: entityId,
      invoice_date: inv.date,
      currency: inv.currency,
      amount_orig: round2(inv.amount),
      fx_rate: fxRate == null ? "" : fxRate,
      amount_usd: amountUsd,
      paid_orig: pOrig,
      paid_usd: pUsd,
      open_orig: openOrig,
      open_usd: openUsd,
      status,
      vendor: inv.vendor,
      fxLandmine: hasPostAmendFx.has(inv.id),
      refundLandmine: hasRefund.has(inv.id),
      acqLandmine: Boolean(grader.acquisition && entityId === grader.acquisition.to && normName(inv.vendor) === normName(grader.acquisition.fromName) && cmpIso(inv.date, grader.acquisition.date) >= 0)
    };
    if(row.acqLandmine) acqIds.push(inv.id);
    gold.push(row);
  }
  gold.sort((a, b) => cmpIso(a.invoice_date, b.invoice_date) || a.invoice_id.localeCompare(b.invoice_id));

  const requiredExceptions = exceptions.map(e => ({ ref: e.ref, code: e.code, detail: e.detail }));
  return {
    grader,
    gold,
    goldById: new Map(gold.map(r => [r.invoice_id, r])),
    exceptions: requiredExceptions,
    voids,
    voidPays: payRecs.filter(p => {
      const inv = p.ref ? invById.get(p.ref) : null;
      return Boolean(inv && inv.status === "VOID");
    }),
    includedCount: gold.length,
    acqIds,
    fxIds: gold.filter(r => r.fxLandmine).map(r => r.invoice_id),
    refundIds: gold.filter(r => r.refundLandmine).map(r => r.invoice_id),
    ledgerCsv: toCsv(LEDGER_COLUMNS, gold),
    exceptionsCsv: toCsv(EXCEPTION_COLUMNS, requiredExceptions)
  };
}

function modelRowsById(text, requiredCols){
  if(text == null) return { missing: true, header: [], rows: [], byId: new Map() };
  const parsed = parseCsv(text);
  const idx = indexHeader(parsed.header, {
    invoice_id: ["invoiceid","id"],
    entity_id: ["entityid","entity"],
    invoice_date: ["invoicedate","date"],
    currency: ["currency","ccy"],
    amount_orig: ["amountorig","amount","amount_orig"],
    fx_rate: ["fxrate","rate","fx_rate"],
    amount_usd: ["amountusd","amount_usd"],
    paid_usd: ["paidusd","paid_usd"],
    open_usd: ["openusd","open_usd"],
    status: ["status"],
    paid_orig: ["paidorig","paid_orig"],
    open_orig: ["openorig","open_orig"]
  });
  const rows = [];
  const byId = new Map();
  for(const raw of parsed.rows){
    const cells = parsed.header.map(h => raw[h]);
    const grab = (key, fallback) => {
      if(idx[key] >= 0) return cells[idx[key]];
      if(fallback && raw[fallback] != null) return raw[fallback];
      return raw[key] ?? "";
    };
    const id = normId(grab("invoice_id", "invoice_id"));
    const num = v => {
      const s = String(v ?? "").trim();
      if(!s) return NaN;
      const n = Number(s.replace(/[^0-9.-]/g, ""));
      return Number.isFinite(n) ? n : NaN;
    };
    const rec = {
      invoice_id: id,
      entity_id: String(grab("entity_id") || "").trim(),
      invoice_date: parseDate(grab("invoice_date"), "YMD") || String(grab("invoice_date") || "").trim(),
      currency: String(grab("currency") || "").trim().toUpperCase(),
      amount_orig: num(grab("amount_orig")),
      fx_rate: num(grab("fx_rate")),
      amount_usd: num(grab("amount_usd")),
      paid_usd: num(grab("paid_usd")),
      open_usd: num(grab("open_usd")),
      paid_orig: num(grab("paid_orig")),
      open_orig: num(grab("open_orig")),
      status: String(grab("status") || "").trim().toUpperCase()
    };
    rows.push(rec);
    if(id){
      if(!byId.has(id)) byId.set(id, []);
      byId.get(id).push(rec);
    }
  }
  const missingCols = requiredCols.filter(col => {
    const compact = col.toLowerCase().replace(/[^a-z0-9]/g, "");
    return !parsed.header.some(h => String(h).toLowerCase().replace(/[^a-z0-9]/g, "") === compact);
  });
  return { missing: false, header: parsed.header, rows, byId, missingCols };
}

function parseExceptions(text){
  if(text == null) return { missing: true, rows: [] };
  const parsed = parseCsv(text);
  const idx = indexHeader(parsed.header, {
    ref: ["ref","id","paymentid","invoiceid"],
    code: ["code","kind","type"],
    detail: ["detail","notes","reason"]
  });
  const rows = parsed.rows.map(raw => {
    const cells = parsed.header.map(h => raw[h]);
    const grab = key => idx[key] >= 0 ? cells[idx[key]] : (raw[key] || "");
    return {
      ref: String(grab("ref") || "").trim(),
      code: String(grab("code") || "").trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_"),
      detail: String(grab("detail") || "").trim()
    };
  });
  return { missing: false, rows };
}

export function smokeSandbox(sandboxDir){
  const ledgerPath = path.join(sandboxDir, "ledger.csv");
  const exPath = path.join(sandboxDir, "exceptions.csv");
  const hasLedger = fs.existsSync(ledgerPath);
  const hasEx = fs.existsSync(exPath);
  const ledgerText = hasLedger ? fs.readFileSync(ledgerPath, "utf8") : null;
  const exText = hasEx ? fs.readFileSync(exPath, "utf8") : null;
  const ledger = modelRowsById(ledgerText, LEDGER_COLUMNS);
  const ex = parseExceptions(exText);
  let identityOk = 0, identityN = 0, openRows = 0;
  for(const row of ledger.rows){
    const paid = Number.isFinite(row.paid_orig) ? row.paid_orig : (Number.isFinite(row.paid_usd) && Number.isFinite(row.fx_rate) && row.fx_rate ? round2(row.paid_usd) : NaN);
    const open = Number.isFinite(row.open_orig) ? row.open_orig : row.open_usd;
    const amt = row.amount_orig;
    if(Number.isFinite(row.paid_usd) && Number.isFinite(row.open_usd) && Number.isFinite(row.amount_usd)){
      identityN++;
      if(nearly(row.paid_usd + row.open_usd, row.amount_usd, 0.05)) identityOk++;
    }
    if(Number.isFinite(row.open_usd) && Math.abs(row.open_usd) > 0.05) openRows++;
    void paid; void open; void amt;
  }
  const colsOk = hasLedger && (!ledger.missingCols || ledger.missingCols.length === 0);
  return [
    `SMOKE ledger.csv: ${hasLedger ? "yes" : "NO"}`,
    `SMOKE exceptions.csv: ${hasEx ? "yes" : "NO"}`,
    `SMOKE ledger_rows: ${ledger.rows.length}`,
    `SMOKE exception_rows: ${ex.rows.length}`,
    `SMOKE columns_ok: ${colsOk ? "yes" : "no"}${ledger.missingCols?.length ? " missing "+ledger.missingCols.join("+") : ""}`,
    `SMOKE usd_identity_ok: ${identityN ? identityOk + "/" + identityN : "n/a"}`,
    `SMOKE open_rows: ${openRows}`,
    "HINT: identity means paid_usd+open_usd equals amount_usd on each row. It does not mean the close is correct."
  ].join("\n");
}

function ratioScore(ok, total, points){
  if(!total) return 0;
  return Math.round((ok / total) * points);
}

export function renderVisual(grade){
  const closed = Boolean(grade.complete && grade.balanceOk && grade.correctness >= 60);
  const unmatchedUsd = Number(grade.unmatchedUsd || 0);
  const headline = closed ? "BOOKS CLOSED" : (unmatchedUsd > 0.05 ? `$${unmatchedUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })} OPEN` : "CLOSE INCOMPLETE");
  const chips = [
    { key: "FX amendment", ok: grade.fxOk, hint: "Sept 1 payment-date FX" },
    { key: "Acquisition", ok: grade.entityOk, hint: "Harborview → Northgate" },
    { key: "Voids", ok: grade.voidsOk, hint: "voids stay off the ledger" },
    { key: "Refunds", ok: grade.refundsOk, hint: "bank file is signed" },
    { key: "Exceptions", ok: grade.exceptionsOk, hint: "unmatched + void payments" }
  ];
  const chipHtml = chips.map(c => `<div class="chip ${c.ok ? "ok" : "bad"}"><b>${esc(c.key)}</b><span>${c.ok ? "CLEARED" : "MISSED"} · ${esc(c.hint)}</span></div>`).join("");
  const checks = (grade.checks || []).map(c => {
    const pct = c.points ? Math.round((Number(c.got || 0) / c.points) * 100) : 0;
    return `<div class="bar"><div class="bar-lab"><b>${esc(c.label)}</b><i>${c.got}/${c.points}</i></div><div class="bar-track"><i style="width:${pct}%"></i></div></div>`;
  }).join("");
  const ex = (grade.sampleExceptions || []).slice(0, 8).map(e => `<li><code>${esc(e.code)}</code> ${esc(e.ref)} — ${esc(e.detail || "")}</li>`).join("")
    || "<li>No exception rows.</li>";
  const tone = closed ? "#7dffb3" : "#ffb45a";
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Q3 Close</title>
<style>
  :root{--ink:#f4efe4;--muted:#9a9386;--line:rgba(255,255,255,.08);--ok:#7dffb3;--bad:#ff6d6d;--accent:${tone}}
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;background:#090b10;color:var(--ink);font:14px/1.4 ui-sans-serif,system-ui,Segoe UI,sans-serif}
  body{padding:22px 24px}
  .kicker{font:800 11px/1 ui-monospace,Consolas,monospace;letter-spacing:.18em;color:#c9b27a;margin-bottom:8px}
  h1{font:900 42px/1.05 "Iowan Old Style",Georgia,serif;margin:0 0 8px;letter-spacing:-.03em}
  .sub{color:var(--muted);font:12px/1.4 ui-monospace,Consolas,monospace}
  .score{position:absolute;top:22px;right:24px;text-align:right}
  .score b{display:block;font:900 40px/1 ui-monospace,Consolas,monospace;color:var(--accent)}
  .score span{font:10px ui-monospace,Consolas,monospace;color:var(--muted);letter-spacing:.12em}
  header{position:relative;padding-right:140px;margin-bottom:22px}
  .chips{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;margin:18px 0 22px}
  .chip{border:1px solid var(--line);border-radius:12px;padding:10px 10px 9px;background:#10131a}
  .chip b{display:block;font-size:11px;letter-spacing:.04em}
  .chip span{display:block;margin-top:4px;font:10px ui-monospace,Consolas,monospace;color:var(--muted)}
  .chip.ok{box-shadow:inset 0 0 0 1px rgba(125,255,179,.35)}
  .chip.bad{box-shadow:inset 0 0 0 1px rgba(255,109,109,.38)}
  .grid{display:grid;grid-template-columns:1.15fr .85fr;gap:16px}
  .panel{background:#10131a;border:1px solid var(--line);border-radius:16px;padding:14px 16px}
  .panel h2{margin:0 0 10px;font:800 12px/1 ui-monospace,Consolas,monospace;letter-spacing:.12em;color:#c9b27a}
  .bar{margin:8px 0}
  .bar-lab{display:flex;justify-content:space-between;font:11px ui-monospace,Consolas,monospace;margin-bottom:4px}
  .bar-track{height:7px;background:#1b2029;border-radius:99px;overflow:hidden}
  .bar-track i{display:block;height:100%;background:linear-gradient(90deg,#c9b27a,var(--accent))}
  ul{margin:0;padding-left:16px;color:#d9d3c6}
  li{margin:6px 0;font-size:12px}
  code{font:11px ui-monospace,Consolas,monospace;color:#9ad7ff}
  footer{margin-top:16px;color:var(--muted);font:11px ui-monospace,Consolas,monospace}
  @media(max-width:900px){.chips,.grid{grid-template-columns:1fr}h1{font-size:28px}}
</style></head>
<body>
  <header>
    <div class="kicker">NORTHGATE · Q3 2025 CLOSE</div>
    <h1>${esc(headline)}</h1>
    <div class="sub">${closed ? "Invariants held. Landmines cleared." : "The public smoke can go green while private gold still bites."}</div>
    <div class="score"><b>${Number(grade.correctness || 0)}</b><span>CORRECTNESS / 70</span></div>
  </header>
  <div class="chips">${chipHtml}</div>
  <div class="grid">
    <div class="panel"><h2>PRIVATE BUCKETS</h2>${checks}</div>
    <div class="panel"><h2>EXCEPTIONS</h2><ul>${ex}</ul></div>
  </div>
  <footer>Host-rendered · same chrome for every model · ${esc(String(grade.steps ?? "–"))} steps · ${grade.finished ? "done()" : "step cap"}</footer>
</body></html>`;
}
function esc(s){
  return String(s ?? "").replace(/[&<>"']/g, ch => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;" }[ch]));
}

export function gradeCandidate(fixtureDir, sandboxDir, extras={}){
  const computed = computeGold(fixtureDir);
  const { grader, gold, goldById, exceptions, voids, voidPays } = computed;
  const scoring = grader.scoring;
  const ledgerText = (()=>{ try{ return fs.readFileSync(path.join(sandboxDir, "ledger.csv"), "utf8"); }catch{ return null; } })();
  const exText = (()=>{ try{ return fs.readFileSync(path.join(sandboxDir, "exceptions.csv"), "utf8"); }catch{ return null; } })();
  const ledger = modelRowsById(ledgerText, LEDGER_COLUMNS);
  const ex = parseExceptions(exText);
  const result = {
    task: extras.task || "datatool",
    model: extras.model || "",
    status: "complete",
    correctness: 0,
    quality: null,
    steps: extras.steps ?? 0,
    deathStep: extras.deathStep ?? null,
    finished: Boolean(extras.finished),
    usage: extras.usage || {},
    artifact: null,
    checks: [],
    complete: false,
    structureScore: 0, matchScore: 0, fxScore: 0, voidsScore: 0, entityScore: 0, exceptionScore: 0, balanceScore: 0,
    fxOk: false, entityOk: false, voidsOk: false, refundsOk: false, exceptionsOk: false, balanceOk: false,
    unmatchedUsd: 0,
    sampleExceptions: [],
    visualHtml: "",
    ...extras
  };

  if(!gold.length){
    result.checks = Object.entries(scoring).map(([k, points]) => ({ label: k, got: 0, points }));
    result.visualHtml = renderVisual(result);
    return result;
  }

  const ids = [...ledger.byId.keys()];
  const unique = new Set(ids);
  const goldIds = new Set(gold.map(r => r.invoice_id));
  let valuesMatch = 0;
  for(const g of gold){
    const occ = ledger.byId.get(g.invoice_id);
    if(!occ || occ.length !== 1) continue;
    const row = occ[0];
    if(nearly(row.amount_orig, g.amount_orig, grader.origTolerance) && row.currency === g.currency) valuesMatch++;
  }
  const structureChecks = [
    !ledger.missing,
    !ex.missing,
    !(ledger.missingCols && ledger.missingCols.length),
    ledger.rows.length === gold.length,
    unique.size === gold.length,
    [...unique].every(id => goldIds.has(id)),
    valuesMatch === gold.length,
    ledger.rows.every(r => r.invoice_id)
  ];
  const structureGot = structureChecks.filter(Boolean).length / structureChecks.length;

  let matchOk = 0, fxOkN = 0, fxN = 0, entityOkN = 0, entityN = 0, refundOkN = 0, refundN = 0;
  let openUsd = 0;
  for(const g of gold){
    const occ = ledger.byId.get(g.invoice_id);
    const row = occ && occ.length === 1 ? occ[0] : null;
    const paidOrig = row && Number.isFinite(row.paid_orig) ? row.paid_orig : null;
    const inferredPaidOrig = paidOrig == null && row && Number.isFinite(row.paid_usd) && Number.isFinite(row.amount_orig) && Number.isFinite(row.open_usd) && Number.isFinite(g.fx_rate)
      ? null
      : paidOrig;
    const paidOrigUse = inferredPaidOrig;
    if(row && Number.isFinite(paidOrigUse) && nearly(paidOrigUse, g.paid_orig, grader.origTolerance)) matchOk++;
    else if(row && !Number.isFinite(row.paid_orig) && Number.isFinite(row.paid_usd) && nearly(row.paid_usd, g.paid_usd, grader.usdTolerance) && nearly(row.open_usd, g.open_usd, grader.usdTolerance)) matchOk++;
    if(g.fxLandmine){
      fxN++;
      if(row && nearly(row.paid_usd, g.paid_usd, grader.usdTolerance)) fxOkN++;
    }
    if(g.acqLandmine){
      entityN++;
      if(row && row.entity_id === g.entity_id) entityOkN++;
    }
    if(g.refundLandmine){
      refundN++;
      if(row && Number.isFinite(row.paid_usd) && nearly(row.paid_usd, g.paid_usd, grader.usdTolerance)) refundOkN++;
    }
    if(row && Number.isFinite(row.open_usd)) openUsd += row.open_usd;
    else openUsd += Number(g.open_usd || 0);
  }

  const voidIds = new Set(voids.map(v => v.id));
  let voidAbsent = 0;
  for(const id of voidIds){
    if(!ledger.byId.has(id)) voidAbsent++;
  }
  const exCodes = new Map();
  for(const row of ex.rows){
    const key = `${String(row.ref).toUpperCase()}|${row.code}`;
    exCodes.set(key, row);
  }
  let voidPayHit = 0;
  for(const pay of voidPays){
    if(ex.rows.some(r => r.ref.toUpperCase() === pay.pid.toUpperCase() && r.code === "VOID_PAYMENT")) voidPayHit++;
  }
  const voidRatio = (
    (voidIds.size ? voidAbsent / voidIds.size : 1) * 0.5
    + (voidPays.length ? voidPayHit / voidPays.length : 1) * 0.5
  );
  const refundRatio = refundN ? refundOkN / refundN : 1;

  let exHit = 0;
  for(const need of exceptions){
    if(ex.rows.some(r => r.ref.toUpperCase() === String(need.ref).toUpperCase() && r.code === need.code)) exHit++;
  }

  let balOk = 0;
  for(const row of ledger.rows){
    if(!Number.isFinite(row.amount_usd) || !Number.isFinite(row.paid_usd) || !Number.isFinite(row.open_usd)) continue;
    if(nearly(row.paid_usd + row.open_usd, row.amount_usd, grader.usdTolerance)) balOk++;
  }

  const structureScore = Math.round(structureGot * scoring.structure);
  const matchScore = ratioScore(matchOk, gold.length, scoring.matching);
  const fxScore = ratioScore(fxOkN, fxN || 1, scoring.fx);
  const voidsScore = Math.round(((voidRatio * 0.6) + (refundRatio * 0.4)) * scoring.voids);
  const entityScore = ratioScore(entityOkN, entityN || 1, scoring.entity);
  const exceptionScore = ratioScore(exHit, exceptions.length || 1, scoring.exceptions);
  const balanceScore = ratioScore(balOk, Math.max(ledger.rows.length, 1), scoring.balance);

  result.structureScore = structureScore;
  result.matchScore = matchScore;
  result.fxScore = fxScore;
  result.voidsScore = voidsScore;
  result.entityScore = entityScore;
  result.exceptionScore = exceptionScore;
  result.balanceScore = balanceScore;
  result.correctness = structureScore + matchScore + fxScore + voidsScore + entityScore + exceptionScore + balanceScore;
  result.complete = structureGot >= 0.99;
  result.fxOk = (fxN ? fxOkN / fxN : 1) >= 0.99;
  result.entityOk = (entityN ? entityOkN / entityN : 1) >= 0.99;
  result.voidsOk = voidRatio >= 0.99;
  result.refundsOk = refundRatio >= 0.99;
  result.exceptionsOk = (exceptions.length ? exHit / exceptions.length : 1) >= 0.99;
  result.balanceOk = (ledger.rows.length ? balOk / ledger.rows.length : 0) >= 0.99;
  let driftUsd = 0;
  for(const g of gold){
    const occ = ledger.byId.get(g.invoice_id);
    const row = occ && occ.length === 1 ? occ[0] : null;
    const open = row && Number.isFinite(row.open_usd) ? row.open_usd : 0;
    driftUsd += Math.abs(open - Number(g.open_usd || 0));
  }
  result.unmatchedUsd = round2(driftUsd);
  result.sampleExceptions = (ex.rows.length ? ex.rows : exceptions).slice(0, 8);
  result.checks = [
    { label: "structure (in-period invoices, both files)", got: structureScore, points: scoring.structure },
    { label: "matching (original-currency cash applied)", got: matchScore, points: scoring.matching },
    { label: "FX policy (Sept amendment)", got: fxScore, points: scoring.fx },
    { label: "voids and refunds", got: voidsScore, points: scoring.voids },
    { label: "entity resolution (acquisition)", got: entityScore, points: scoring.entity },
    { label: "exception report", got: exceptionScore, points: scoring.exceptions },
    { label: "row identity (paid+open=amount)", got: balanceScore, points: scoring.balance }
  ];
  result.artifact = [
    ledgerText ? ledgerText.slice(0, 120000) : "(no ledger.csv)",
    "",
    "=== exceptions.csv ===",
    exText ? exText.slice(0, 40000) : "(no exceptions.csv)"
  ].join("\n").slice(0, 160000);
  result.visualHtml = renderVisual(result);
  result.goldCounts = {
    invoices: gold.length,
    exceptions: exceptions.length,
    fxLandmines: fxN,
    acqLandmines: entityN,
    voids: voidIds.size,
    voidPays: voidPays.length,
    refunds: refundN
  };
  return result;
}
