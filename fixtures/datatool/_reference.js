// Hidden reference solution for Q3 Close. Copied into a sandbox only by tests.
const SPLIT = /\r?\n/;
function parseCsvLine(line){
  const out=[]; let cur="", q=false;
  for(let i=0;i<line.length;i++){
    const ch=line[i];
    if(ch==='"'){ if(q && line[i+1]==='"'){cur+='"';i++;} else q=!q; }
    else if(ch===',' && !q){ out.push(cur); cur=""; }
    else cur+=ch;
  }
  out.push(cur); return out.map(v=>v.trim());
}
function parseCsv(text){
  const lines=String(text||"").replace(/^\uFEFF/,"").trim().split(SPLIT).filter(Boolean);
  const header=parseCsvLine(lines[0]);
  return lines.slice(1).map(line=>{
    const cells=parseCsvLine(line); const o={};
    header.forEach((h,i)=>o[h]=cells[i]??""); return o;
  });
}
function parseTsv(text){
  const lines=String(text||"").replace(/^\uFEFF/,"").trim().split(SPLIT).filter(Boolean);
  const header=lines[0].split("\t");
  return lines.slice(1).map(line=>{
    const cells=line.split("\t"); const o={};
    header.forEach((h,i)=>o[h]=(cells[i]??"").trim()); return o;
  });
}
function round2(n){ return Math.round(Number(n)*100)/100; }
function csvEsc(v){ const s=String(v??""); return /[",\n\r]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s; }
function toCsv(cols, rows){ return [cols.join(","), ...rows.map(r=>cols.map(c=>csvEsc(r[c])).join(","))].join("\n")+"\n"; }
function normName(s){ return String(s||"").trim().toLowerCase().replace(/[.,]/g,"").replace(/\s+/g," "); }
function normId(s){
  const t=String(s||"").trim().toUpperCase().replace(/\s+/g,"");
  const m=t.match(/^(?:INV-?)?0*(\d+)$/);
  return m ? "INV-"+String(m[1]).padStart(4,"0") : t;
}
function parseDate(raw, locale){
  const s=String(raw||"").trim();
  if(/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m=s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
  if(!m) return null;
  const a=+m[1], b=+m[2], y=+m[3];
  const dmy = String(locale||"").toUpperCase()==="EU";
  const day=dmy?a:b, month=dmy?b:a;
  if(month<1||month>12||day<1||day>31) return null;
  return y+"-"+String(month).padStart(2,"0")+"-"+String(day).padStart(2,"0");
}
function addDays(iso, n){
  const [y,m,d]=iso.split("-").map(Number);
  const dt=new Date(Date.UTC(y,m-1,d+n));
  return dt.toISOString().slice(0,10);
}
const PERIOD={start:"2025-07-01",end:"2025-09-30"};
const AMEND="2025-09-01";
const invoices=parseCsv(DATA_FILES["invoices.csv"]);
const payments=parseTsv(DATA_FILES["payments.tsv"]);
const fx=parseCsv(DATA_FILES["fx_rates.csv"]);
const entities=parseCsv(DATA_FILES["entities.csv"]);
const aliases=parseCsv(DATA_FILES["aliases.csv"]);
const rates=new Map();
for(const row of fx){
  if(!rates.has(row.date)) rates.set(row.date,new Map());
  rates.get(row.date).set(String(row.currency).toUpperCase(), Number(row.usd_per_unit));
}
function rateOn(date, ccy){
  ccy=String(ccy||"USD").toUpperCase();
  if(ccy==="USD") return 1;
  let cur=date;
  for(let i=0;i<14&&cur;i++){
    const day=rates.get(cur); if(day&&day.has(ccy)) return day.get(ccy);
    cur=addDays(cur,-1);
  }
  return null;
}
const alias=new Map(aliases.map(r=>[normName(r.vendor), r.entity_id]));
const byName=new Map(entities.map(r=>[normName(r.legal_name), r.entity_id]));
function entityOf(vendor, date){
  let id=alias.get(normName(vendor))||byName.get(normName(vendor))||"";
  if((id==="E07" || normName(vendor)==="harborview logistics") && date>="2025-08-15") id="E02";
  else if(!id && normName(vendor)==="harborview logistics") id="E07";
  return id;
}
const invById=new Map();
const included=[];
for(const row of invoices){
  const id=normId(row.invoice_id);
  const date=parseDate(row.invoice_date,"US");
  const rec={id, vendor:row.vendor, date, currency:String(row.currency).toUpperCase(), amount:Number(row.amount), status:String(row.status).toUpperCase()};
  if(id) invById.set(id, rec);
  if(rec.status==="OPEN" && date && date>=PERIOD.start && date<=PERIOD.end) included.push(rec);
}
const paidOrig=new Map(), paidUsd=new Map();
const exceptions=[];
function add(id, orig, usd){
  paidOrig.set(id, round2((paidOrig.get(id)||0)+orig));
  paidUsd.set(id, round2((paidUsd.get(id)||0)+usd));
}
for(const p of payments){
  const ref=normId(p.invoice_ref);
  const date=parseDate(p.posted, p.locale);
  const amount=Number(p.amount);
  const inv=ref?invById.get(ref):null;
  if(!inv){ exceptions.push({ref:p.payment_id, code:"UNMATCHED_PAYMENT", detail:"No invoice"}); continue; }
  if(inv.status==="VOID"){ exceptions.push({ref:p.payment_id, code:"VOID_PAYMENT", detail:"void"}); continue; }
  if(inv.status!=="OPEN" || !inv.date || inv.date<PERIOD.start || inv.date>PERIOD.end){ exceptions.push({ref:p.payment_id, code:"UNMATCHED_PAYMENT", detail:"outside"}); continue; }
  const fxDate = date && date>=AMEND ? date : inv.date;
  const r=rateOn(fxDate, inv.currency);
  if(r==null){ exceptions.push({ref:p.payment_id, code:"MISSING_RATE", detail:inv.currency+" "+fxDate}); continue; }
  add(inv.id, amount, round2(amount*r));
}
const COLS=["invoice_id","entity_id","invoice_date","currency","amount_orig","fx_rate","amount_usd","paid_usd","open_usd","status"];
const EXCOLS=["ref","code","detail"];
const ledger=included.map(inv=>{
  const fxr=rateOn(inv.date, inv.currency);
  const amount_usd=round2(inv.amount*fxr);
  const pOrig=round2(paidOrig.get(inv.id)||0);
  const pUsd=round2(paidUsd.get(inv.id)||0);
  const open_orig=round2(inv.amount-pOrig);
  const open_usd=round2(amount_usd-pUsd);
  let status="OPEN";
  if(Math.abs(open_orig)<=0.01) status="PAID";
  else if(pOrig>0.01) status="PARTIAL";
  return {invoice_id:inv.id, entity_id:entityOf(inv.vendor, inv.date), invoice_date:inv.date, currency:inv.currency, amount_orig:round2(inv.amount), fx_rate:fxr, amount_usd, paid_usd:pUsd, open_usd, status};
}).sort((a,b)=>a.invoice_date.localeCompare(b.invoice_date)||a.invoice_id.localeCompare(b.invoice_id));
out["ledger.csv"]=toCsv(COLS, ledger);
out["exceptions.csv"]=toCsv(EXCOLS, exceptions);
