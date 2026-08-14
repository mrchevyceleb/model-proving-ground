const SPLITRE=new RegExp("\r?\n");
const WORDRE=new RegExp("\\b(car|boat|plane)\\b");
// Shared host-side grader for the Global Sort (datatool) agent test.
// Recomputes gold from the CANONICAL fixture CSV (never the model's sandbox
// copy) and scores output.csv on four buckets: structure 15 / distances 15 /
// order 25 / transport 15 = 70.
import fs from "node:fs";
import path from "node:path";

export function haversineMiles(a, b, R){
  const rad=x=>x*Math.PI/180;
  const dLat=rad(b.lat-a.lat), dLon=rad(b.lon-a.lon);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dLon/2)**2;
  return 2*R*Math.asin(Math.sqrt(h));
}
export function parseCsvLine(line){
  const out=[];
  let cur="", inQuotes=false;
  for(let i=0;i<line.length;i++){
    const ch=line[i];
    if(ch==='"'){ if(inQuotes && line[i+1]==='"'){cur+='"';i++;} else inQuotes=!inQuotes; }
    else if(ch==="," && !inQuotes){ out.push(cur); cur=""; }
    else cur+=ch;
  }
  out.push(cur);
  return out.map(v=>v.trim());
}
export function loadGold(fixtureDir){
  let grader={ origin:{lat:39.9526,lon:-75.1652}, earthRadiusMiles:3958.8, distanceTolerancePct:0.005, distanceToleranceAbsMiles:2, policy:{carMaxMiles:3000,boatMaxMiles:2500}, scoring:{structure:15,distances:15,order:25,transport:15} };
  try{ grader={...grader, ...JSON.parse(fs.readFileSync(path.join(fixtureDir,"_grader.json"),"utf8"))}; }catch{}
  const gold=new Map();
  try{
    const lines=fs.readFileSync(path.join(fixtureDir,"companies.csv"),"utf8").trim().split(SPLITRE);
    for(const line of lines.slice(1)){
      const cells=parseCsvLine(line);
      const [id,company,city,country,latS,lonS,wc]=cells;
      const lat=Number(latS), lon=Number(lonS);
      const d=haversineMiles(grader.origin,{lat,lon},grader.earthRadiusMiles);
      const mode=(wc==="none" && d<grader.policy.carMaxMiles)?"car":(wc!=="none" && d<grader.policy.boatMaxMiles)?"boat":"plane";
      // Keep the canonical field values so the grader can verify the output did
      // not blank or fabricate company data (values, not just header names).
      gold.set(id,{d,mode,cells:[id,company,city,country,latS,lonS,wc]});
    }
  }catch{}
  return { grader, gold };
}
export function gradeDataToolOutput(fixtureDir, sandboxDir, task, model, extras={}){
  const { grader, gold } = loadGold(fixtureDir);
  let csvText=null;
  try{ csvText=fs.readFileSync(path.join(sandboxDir,"output.csv"),"utf8"); }catch{}
  const result={ task, model, status:"complete", correctness:0, quality:null, steps:0, deathStep:null, finished:false, usage:{},
    artifact:null, checks:[], complete:false, distanceOk:false, sortedOk:false, transportOk:false,
    structureScore:0, distanceScore:0, orderScore:0, transportScore:0, ...extras };
  if(!gold.size){ return result; }
  if(csvText==null){
    result.checks=[{label:"structure",got:0,points:grader.scoring.structure},{label:"distances",got:0,points:grader.scoring.distances},{label:"order",got:0,points:grader.scoring.order},{label:"transport",got:0,points:grader.scoring.transport}];
    return result;
  }
  const lines=csvText.trim().split(SPLITRE);
  const header=parseCsvLine(lines[0]).map(h=>h.toLowerCase().replace(/[^a-z]/g,""));
  const idxId=header.indexOf("id");
  const idxDist=header.indexOf("distancemiles");
  const idxNotes=header.indexOf("notes");
  const dataLines=lines.slice(1).filter(l=>l.trim().length);

  let structureGot=0;
  const rowsById=new Map();
  for(const line of dataLines){
    const cells=parseCsvLine(line);
    const id=cells[idxId>=0?idxId:0];
    if(!rowsById.has(id)) rowsById.set(id,[]);
    rowsById.get(id).push(cells);
  }
  const ids=[...rowsById.keys()];
  // Canonical columns must all survive into output.csv (task: ADD two columns
  // to the original dataset, not ship a reduced projection), and the canonical
  // VALUES must match the fixture row (no blanked or fabricated companies).
  const canonicalCols=['id','company','city','country','lat','lon','watercrossing'];
  const missingCanonical=canonicalCols.filter(col=>!header.includes(col));
  const uniqueIds=new Set(ids);
  const idxCompany=header.indexOf("company"), idxCity=header.indexOf("city"), idxCountry=header.indexOf("country");
  const idxLat=header.indexOf("lat"), idxLon=header.indexOf("lon"), idxWc=header.indexOf("watercrossing");
  let valuesMatch=false;
  if(!missingCanonical.length && idxCompany>=0 && idxCity>=0 && idxCountry>=0 && idxLat>=0 && idxLon>=0 && idxWc>=0){
    valuesMatch=dataLines.length===gold.size && gold.size>0 && (()=>{
      for(const [id,g] of gold){
        const occurrences=rowsById.get(id);
        if(!occurrences || occurrences.length!==1) return false;
        const cells=occurrences[0];
        const norm=v=>String(v==null?"":v).trim();
        if(norm(cells[idxCompany])!==norm(g.cells[1])) return false;
        if(norm(cells[idxCity])!==norm(g.cells[2])) return false;
        if(norm(cells[idxCountry])!==norm(g.cells[3])) return false;
        if(Number(cells[idxLat])!==Number(g.cells[4])) return false;
        if(Number(cells[idxLon])!==Number(g.cells[5])) return false;
        if(norm(cells[idxWc]).toLowerCase()!==norm(g.cells[6]).toLowerCase()) return false;
      }
      return true;
    })();
  }
  const complete=dataLines.length===gold.size && ids.length===gold.size && uniqueIds.size===gold.size && [...uniqueIds].every(id=>gold.has(id)) && missingCanonical.length===0 && valuesMatch;
  const structureChecks=[
    idxDist>=0, idxNotes>=0,
    missingCanonical.length===0,
    dataLines.length===gold.size,
    ids.length===gold.size,
    uniqueIds.size===gold.size,
    [...uniqueIds].every(id=>gold.has(id)),
    valuesMatch
  ];
  structureGot=structureChecks.filter(Boolean).length/structureChecks.length;

  // Completeness gates every other bucket: distances and transport are scored
  // against ALL canonical ids (denominator = gold.size, duplicates score 0),
  // and order is only gradeable for a complete unique-id permutation.
  let distOk=0, transportOk=0;
  for(const [id,g] of gold){
    const occurrences=rowsById.get(id);
    if(!occurrences || occurrences.length!==1) continue;   // missing or duplicated
    const cells=occurrences[0];
    if(idxDist>=0 && cells[idxDist]!=null){
      const reported=Number(String(cells[idxDist]).replace(/[^0-9.-]/g,''));
      const tol=Math.max(g.d*grader.distanceTolerancePct, grader.distanceToleranceAbsMiles);
      if(Number.isFinite(reported) && Math.abs(reported-g.d)<=tol) distOk++;
    }
    if(idxNotes>=0 && cells[idxNotes]!=null){
      const notes=String(cells[idxNotes]).toLowerCase();
      const named=notes.match(WORDRE);
      if(named && named[1]===g.mode) transportOk++;
    }
  }
  const distanceRatio=distOk/gold.size;
  const transportRatio=transportOk/gold.size;
  const rowOrder=complete?ids.filter(id=>gold.has(id)):[];
  // Full pairwise (Kendall-style) over DISTINCT-distance pairs only: equal
  // distances cannot prove order, and skipping them stops tie-heavy datasets
  // from saturating the metric (a reversed list must score near zero).
  let pairs=0, ordered=0;
  const goldDist=rowOrder.map(id=>gold.get(id)?.d ?? null);
  for(let i=0;i<goldDist.length;i++){
    const di=goldDist[i];
    if(di==null) continue;
    for(let j=i+1;j<goldDist.length;j++){
      const dj=goldDist[j];
      if(dj==null || dj===di) continue;
      pairs++;
      if(di<dj) ordered++;
    }
  }
  const orderRatio=pairs?ordered/pairs:0;

  const structureScore=Math.round(structureGot*grader.scoring.structure);
  const distanceScore=Math.round(distanceRatio*grader.scoring.distances);
  const orderScore=Math.round(orderRatio*grader.scoring.order);
  const transportScore=Math.round(transportRatio*grader.scoring.transport);
  result.correctness=structureScore+distanceScore+orderScore+transportScore;
  result.checks=[
    {label:"structure (all 2000 rows, both new columns)",got:structureScore,points:grader.scoring.structure},
    {label:"distances (haversine within tolerance)",got:distanceScore,points:grader.scoring.distances},
    {label:"ascending order",got:orderScore,points:grader.scoring.order},
    {label:"travel modes per policy",got:transportScore,points:grader.scoring.transport}
  ];
  Object.assign(result,{ complete:structureGot>=0.99, distanceOk:distanceRatio>=0.99, sortedOk:orderRatio>=0.99, transportOk:transportRatio>=0.99, structureScore, distanceScore, orderScore, transportScore });
  try{ result.artifact=csvText.slice(0,200000); }catch{}
  return result;
}
