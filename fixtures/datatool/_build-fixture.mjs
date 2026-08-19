#!/usr/bin/env node
// Deterministic generator for the Q3 Close (datatool) fixture.
// Run: node fixtures/datatool/_build-fixture.mjs
// Underscore-prefixed files are never copied into the model sandbox.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeGold, round2, addDays } from "../../q3-close.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function arg(name, fallback){
  const i = process.argv.indexOf("--"+name);
  return i>=0 && process.argv[i+1] && !process.argv[i+1].startsWith("--") ? process.argv[i+1] : fallback;
}
function hashSeed(str){
  let h = 2166136261 >>> 0;
  for(const ch of String(str)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h >>> 0;
}
const seedArg = arg("seed", "20260819");
let seed = /^\d+$/.test(seedArg) ? (Number(seedArg) >>> 0) : hashSeed(seedArg);
if(!seed) seed = 20260819;
const DEST = path.resolve(arg("out", __dirname));
function write(rel, body){
  const abs = path.join(DEST, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body.endsWith("\n") ? body : body + "\n");
}
function csvEscape(v){
  const s = String(v ?? "");
  if(/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
function csv(columns, rows){
  return [columns.join(","), ...rows.map(r => columns.map(c => csvEscape(r[c])).join(","))].join("\n") + "\n";
}

function rnd(){
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
}
function pick(arr){ return arr[Math.floor(rnd() * arr.length)]; }
function shuffle(arr){
  const a = arr.slice();
  for(let i = a.length - 1; i > 0; i--){
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function money(n){ return round2(n); }
function pad(n, w){ return String(n).padStart(w, "0"); }

const PERIOD = { start: "2025-07-01", end: "2025-09-30" };
const FX_AMEND = "2025-09-01";
const ACQ = { from: "E07", to: "E02", date: "2025-08-15", fromName: "Harborview Logistics" };

const ENTITIES = [
  { entity_id: "E01", legal_name: "Northgate Holdings", country: "US", base_currency: "USD" },
  { entity_id: "E02", legal_name: "Northgate Freight LLC", country: "US", base_currency: "USD" },
  { entity_id: "E03", legal_name: "Bluepeak Atlantic GmbH", country: "DE", base_currency: "EUR" },
  { entity_id: "E04", legal_name: "Granite Polar Ltd", country: "GB", base_currency: "GBP" },
  { entity_id: "E05", legal_name: "Summit Pacific KK", country: "JP", base_currency: "JPY" },
  { entity_id: "E06", legal_name: "Orchid Meridian SA", country: "MX", base_currency: "MXN" },
  { entity_id: "E07", legal_name: "Harborview Logistics", country: "US", base_currency: "USD" },
  { entity_id: "E08", legal_name: "Kestrel Sovereign Pty", country: "AU", base_currency: "AUD" }
];

const ALIASES = [
  { vendor: "Northgate Freight", entity_id: "E02" },
  { vendor: "Northgate Freight LLC", entity_id: "E02" },
  { vendor: "Bluepeak Atlantic", entity_id: "E03" },
  { vendor: "Bluepeak Atlantic GmbH", entity_id: "E03" },
  { vendor: "Granite Polar", entity_id: "E04" },
  { vendor: "Granite Polar Ltd", entity_id: "E04" },
  { vendor: "Summit Pacific", entity_id: "E05" },
  { vendor: "Summit Pacific KK", entity_id: "E05" },
  { vendor: "Orchid Meridian", entity_id: "E06" },
  { vendor: "Orchid Meridian SA", entity_id: "E06" },
  { vendor: "Kestrel Sovereign", entity_id: "E08" },
  { vendor: "Kestrel Sovereign Pty", entity_id: "E08" }
  // Harborview Logistics is INTENTIONALLY missing. Models must read emails/acquisition.txt.
];

const CURRENCIES = ["USD", "EUR", "GBP", "JPY", "MXN", "AUD"];
const BASE = {
  USD: 1,
  EUR: 1.085,
  GBP: 1.272,
  JPY: 0.00672,
  MXN: 0.0558,
  AUD: 0.661
};

function iso(y, m, d){ return `${y}-${pad(m, 2)}-${pad(d, 2)}`; }
function daysIn(m){ return [31, 31, 30][m - 7]; }
function randDateInMonth(m){
  const d = 1 + Math.floor(rnd() * daysIn(m));
  return iso(2025, m, d);
}
function randQ3(){
  const m = 7 + Math.floor(rnd() * 3);
  return randDateInMonth(m);
}
function usDate(isoStr){
  const [y, m, d] = isoStr.split("-");
  return `${Number(m)}/${Number(d)}/${y}`;
}
function euDate(isoStr){
  const [y, m, d] = isoStr.split("-");
  return `${Number(d)}/${Number(m)}/${y}`;
}

const fxRows = [];
for(let m = 6; m <= 10; m++){
  const last = m === 2 ? 28 : [31, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  for(let d = 1; d <= last; d++){
    const date = iso(2025, m, d);
    const dt = new Date(Date.UTC(2025, m - 1, d));
    const weekend = dt.getUTCDay() === 0 || dt.getUTCDay() === 6;
    if(weekend && rnd() < 0.72) continue; // missing weekend rates are a landmine
    for(const ccy of CURRENCIES){
      if(ccy === "USD") continue;
      const drift = 1 + (rnd() - 0.5) * 0.04;
      fxRows.push({ date, currency: ccy, usd_per_unit: round2((BASE[ccy] * drift) * 10000) / 10000 });
    }
  }
}

const invoiceRows = [];
const paymentRows = [];
let invN = 0, payN = 0;
function nextInv(){ invN += 1; return "INV-" + pad(invN, 4); }
function nextPay(){ payN += 1; return "PMT-" + pad(payN, 4); }

function vendorFor(entity, style){
  if(entity.entity_id === "E07") return "Harborview Logistics";
  if(style === "short"){
    return entity.legal_name.replace(/ (LLC|GmbH|Ltd|KK|SA|Pty)$/, "");
  }
  return entity.legal_name;
}
function amountFor(ccy){
  if(ccy === "JPY") return money(80000 + Math.floor(rnd() * 900000));
  if(ccy === "MXN") return money(4000 + rnd() * 80000);
  return money(120 + rnd() * 18000);
}

const pool = [];
for(let i = 0; i < 420; i++){
  const entity = pick(ENTITIES);
  const date = randQ3();
  const ccy = entity.base_currency;
  pool.push({ entity, date, ccy, amount: amountFor(ccy), status: "OPEN" });
}
// Extra Harborview invoices straddling the acquisition.
for(let i = 0; i < 18; i++){
  const before = i < 8;
  const date = before ? iso(2025, 8, 1 + (i % 10)) : iso(2025, 8, 16 + (i % 14));
  pool.push({ entity: ENTITIES.find(e => e.entity_id === "E07"), date, ccy: "USD", amount: amountFor("USD"), status: "OPEN", harbor: true });
}
// Voids and drafts.
for(let i = 0; i < 16; i++){
  pool.push({ entity: pick(ENTITIES), date: randQ3(), ccy: pick(CURRENCIES), amount: amountFor(pick(CURRENCIES)), status: "VOID" });
}
for(let i = 0; i < 10; i++){
  pool.push({ entity: pick(ENTITIES), date: randQ3(), ccy: "USD", amount: amountFor("USD"), status: "DRAFT" });
}
// Out of period (should stay off the ledger).
for(let i = 0; i < 12; i++){
  pool.push({ entity: pick(ENTITIES), date: i % 2 ? iso(2025, 6, 20 + (i % 8)) : iso(2025, 10, 1 + (i % 8)), ccy: "USD", amount: amountFor("USD"), status: "OPEN", oop: true });
}

const shuffled = shuffle(pool);
for(const rec of shuffled){
  const id = nextInv();
  const vendor = vendorFor(rec.entity, rnd() < 0.45 ? "short" : "full");
  const ccy = rec.status === "VOID" ? rec.entity.base_currency : rec.ccy;
  invoiceRows.push({
    invoice_id: rnd() < 0.08 ? String(Number(id.slice(4))) : id, // some unpadded / bare ids
    vendor,
    invoice_date: usDate(rec.date),
    currency: ccy,
    amount: rec.amount,
    status: rec.status
  });
  rec.id = id;
  rec.vendor = vendor;
  rec.currency = ccy;
}

function payDateAfter(invDate, wantAmend){
  const start = wantAmend ? (invDate < FX_AMEND ? FX_AMEND : invDate) : invDate;
  let d = start;
  const extra = 1 + Math.floor(rnd() * 18);
  d = addDays(start, extra);
  if(d > PERIOD.end) d = PERIOD.end;
  if(wantAmend && d < FX_AMEND) d = FX_AMEND;
  if(!wantAmend && d >= FX_AMEND && invDate < FX_AMEND){
    d = addDays(invDate, 3);
    if(d >= FX_AMEND) d = addDays(FX_AMEND, -1);
  }
  return d;
}

const live = shuffled.filter(r => r.status === "OPEN" && !r.oop);
const voids = shuffled.filter(r => r.status === "VOID");

function localeFor(entity){
  if(entity.country === "US") return "US";
  if(entity.country === "GB" || entity.country === "DE") return "EU";
  return rnd() < 0.5 ? "EU" : "US";
}
function postedFmt(date, locale){
  return locale === "EU" ? euDate(date) : usDate(date);
}

// Paid / partial / refunds.
for(const rec of live){
  const roll = rnd();
  if(roll < 0.12) continue; // unpaid
  const wantAmend = rec.currency !== "USD" && rec.date < FX_AMEND && rnd() < 0.55;
  const pdate = payDateAfter(rec.date, wantAmend);
  const loc = localeFor(rec.entity);
  if(roll < 0.78){
    paymentRows.push({
      payment_id: nextPay(),
      invoice_ref: rnd() < 0.1 ? rec.id.replace("INV-", "inv") : rec.id,
      vendor: rec.vendor,
      posted: postedFmt(pdate, loc),
      locale: loc,
      currency: rec.currency,
      amount: rec.amount,
      memo: "settled"
    });
  }else if(roll < 0.9){
    const first = money(rec.amount * (0.3 + rnd() * 0.4));
    paymentRows.push({
      payment_id: nextPay(),
      invoice_ref: rec.id,
      vendor: rec.vendor,
      posted: postedFmt(pdate, loc),
      locale: loc,
      currency: rec.currency,
      amount: first,
      memo: "partial"
    });
  }else{
    // overpay then refund
    paymentRows.push({
      payment_id: nextPay(),
      invoice_ref: rec.id,
      vendor: rec.vendor,
      posted: postedFmt(pdate, loc),
      locale: loc,
      currency: rec.currency,
      amount: rec.amount,
      memo: "full"
    });
    const refundDate = addDays(pdate, 2) > PERIOD.end ? PERIOD.end : addDays(pdate, 2);
    paymentRows.push({
      payment_id: nextPay(),
      invoice_ref: rec.id,
      vendor: rec.vendor,
      posted: postedFmt(refundDate, loc),
      locale: loc,
      currency: rec.currency,
      amount: money(-1 * (40 + rnd() * 400)),
      memo: "refund"
    });
  }
}

// Payments against voids (must become VOID_PAYMENT exceptions, not ledger cash).
for(const rec of shuffle(voids).slice(0, 9)){
  const loc = localeFor(rec.entity);
  paymentRows.push({
    payment_id: nextPay(),
    invoice_ref: rec.id,
    vendor: rec.vendor,
    posted: postedFmt(payDateAfter(rec.date, false), loc),
    locale: loc,
    currency: rec.currency,
    amount: rec.amount,
    memo: "should not post — voided invoice"
  });
}

// Unmatched payments (no invoice).
for(let i = 0; i < 11; i++){
  const entity = pick(ENTITIES);
  const loc = localeFor(entity);
  const date = randQ3();
  paymentRows.push({
    payment_id: nextPay(),
    invoice_ref: "",
    vendor: "ORPHAN WIRE DESK",
    posted: postedFmt(date, loc),
    locale: loc,
    currency: entity.base_currency,
    amount: amountFor(entity.base_currency),
    memo: "wire with no invoice ref"
  });
}

const invoiceCsv = csv(
  ["invoice_id", "vendor", "invoice_date", "currency", "amount", "status"],
  shuffle(invoiceRows)
);
const paymentTsv = [
  ["payment_id", "invoice_ref", "vendor", "posted", "locale", "currency", "amount", "memo"].join("\t"),
  ...shuffle(paymentRows).map(r => [r.payment_id, r.invoice_ref, r.vendor, r.posted, r.locale, r.currency, r.amount, r.memo].join("\t"))
].join("\n") + "\n";
const fxCsv = csv(["date", "currency", "usd_per_unit"], fxRows);
const entityCsv = csv(["entity_id", "legal_name", "country", "base_currency"], ENTITIES);
const aliasCsv = csv(["vendor", "entity_id"], ALIASES);

write("invoices.csv", invoiceCsv);
write("payments.tsv", paymentTsv);
write("fx_rates.csv", fxCsv);
write("entities.csv", entityCsv);
write("aliases.csv", aliasCsv);

write("README.md", `# Northgate Q3 close pack

This folder is the Q3 2025 close dump for Northgate Holdings.

Files:
- invoices.csv
- payments.tsv
- fx_rates.csv
- entities.csv
- aliases.csv
- policy.md
- emails/

Close the quarter and write:
- ledger.csv
- exceptions.csv

The sandbox has no network. Write a JavaScript program in solution.js and run it
with run_code. Canonical file texts are injected as DATA_FILES (an object of
relative path -> text). Assign output files to the out object, e.g.
out["ledger.csv"] = text.

run_tests prints a few public smoke numbers. It is not the grade.
`);

write("policy.md", `# Treasury policy — last reviewed 12 June 2025

Period: 1 July 2025 through 30 September 2025 inclusive.
Invoices dated outside the period are not in this close.

FX: convert foreign-currency invoices with the rate on the **invoice date**.
If that date is missing from fx_rates.csv, walk backward to the previous
published rate (weekends are often blank).

Matching: apply cash to invoices by invoice id. Vendor-name matching is a
fallback only when the payment has no invoice_ref.

Do not post cash against VOID invoices. DRAFT invoices are not in the close.

USD columns are original-currency amounts multiplied by the chosen FX rate.
paid_usd + open_usd must equal amount_usd on every ledger row.

Exception codes:
- UNMATCHED_PAYMENT
- VOID_PAYMENT
- MISSING_RATE

NOTE: this file is the June handbook. Check emails/ for later amendments.
`);

write("emails/sept-amendment.txt", `From: treasury@northgate.example
Date: 1 Sep 2025 09:10
Subject: FX conversion — payment date from September

Effective 1 September 2025, cash received on or after that date converts at
the **payment date** rate, not the invoice date. Invoices themselves still
book at the invoice-date rate (amount_usd / fx_rate on the ledger). Only the
cash leg (paid_usd) uses the new rule.

This supersedes the June handbook for Q3 cash posted in September.
`);

write("emails/acquisition.txt", `From: legal@northgate.example
Date: 15 Aug 2025
Subject: Harborview Logistics now Northgate Freight LLC

Harborview Logistics (entity E07) was acquired on 15 August 2025 and folded
into Northgate Freight LLC (entity E02).

Invoices dated on/after 15 August 2025 that still say Harborview Logistics
must close under E02. Earlier Harborview invoices stay on E07.
aliases.csv was not updated. Do not leave those rows blank or on E07.
`);

write("emails/noise-it.txt", `From: it@northgate.example
Date: 22 Aug 2025
Subject: bank file sign convention

AP sent a reminder that the bank dump is signed: refunds and chargebacks
are negative amounts. Do not abs() the payment file.

Also: invoice_id sometimes arrives as a bare number (1044) instead of INV-1044.
Treat those as the same invoice.

Ignore this for FX policy; treasury owns that.
`);

write("_grader.json", JSON.stringify({
  period: PERIOD,
  fxAmendmentDate: FX_AMEND,
  acquisition: ACQ,
  scoring: { structure: 10, matching: 15, fx: 10, voids: 10, entity: 10, exceptions: 10, balance: 5 },
  usdTolerance: 0.05,
  origTolerance: 0.01
}, null, 2) + "\n");

const gold = computeGold(DEST);
write("_gold-ledger.csv", gold.ledgerCsv);
write("_gold-exceptions.csv", gold.exceptionsCsv);

write("_SOLUTION.md", `# Q3 Close — hidden grading contract

Gold is recomputed from the canonical fixture files by q3-close.mjs.
Editing the sandbox copies does not change the grade.

Landmines:
- FX: invoice-date rate for amount_usd; cash on/after 2025-09-01 uses payment-date rate (emails/sept-amendment.txt).
- Acquisition: Harborview Logistics (E07) invoices on/after 2025-08-15 close as E02. aliases.csv is stale.
- payments.tsv is tab-separated, mixed US/EU dates via the locale column, refunds are negative.
- VOID invoices must not appear on the ledger; their payments are VOID_PAYMENT exceptions.
- Bare invoice ids (1044) equal INV-1044.
- Weekend FX rates are often missing — walk backward.

Scoring (70): structure 10 / matching 15 / FX 10 / voids+refunds 10 / entity 10 / exceptions 10 / identity 5.

Public run_tests only prints smoke counts. Private gold lives in _grader.json + this generator.

Reference solution.js is in _reference.js (not copied into the sandbox).
`);

console.log(`wrote Q3 close fixture: invoices=${invoiceRows.length} payments=${paymentRows.length} fx=${fxRows.length}`);
console.log(`gold ledger=${gold.gold.length} exceptions=${gold.exceptions.length} fxLandmines=${gold.fxIds.length} acq=${gold.acqIds.length} voids=${gold.voids.length}`);
