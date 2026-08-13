// Auto-graders for the two Reason-tier tests (Reasoning Trap + Twisted Problem)
// plus shared auto-quality helpers for the four fully auto-scored tests
// (riddle, hardproblem, tool-loop, fake-bug).
//
// Correctness is objective and partial (0-70). Quality (0-30) is also derived
// deterministically from grader signals / agent telemetry so those four tests
// can finish without a human quality slider.
//
// The holdout generator (scripts/make-holdouts.mjs) imports twistedReference()
// and solveRiverCrossing() to compute private season answers up front, so the
// grader below only has to read the active answer/reference from the manifest.

// ---------------------------------------------------------------------------
// Twisted Problem: exact total distance for a speed-decaying shuttle bird.
// Event-based simulation: each leg the bird flies until it reaches the target
// train OR the trains meet (whichever first). On every touch its speed decays.
// This is exact per-leg (no time-step error) and fast.
// ---------------------------------------------------------------------------
export function twistedReference({ distance=100, speedA=40, speedB=60, birdStart=80, decay=0.10 } = {}){
  const closing = speedA + speedB;                 // trains approach at this combined speed
  const meetTime = distance / closing;             // trains meet at t=meetTime
  if(!(birdStart > 0) || !(decay >= 0) || !(decay < 1) || meetTime <= 0) return null;

  let posA = 0;                 // train A position (moves +)
  let posB = distance;          // train B position (moves -)
  let birdPos = 0;              // bird starts at train A
  let birdDir = +1;             // +1 toward B, -1 toward A
  let birdSpeed = birdStart;
  let t = 0;
  let total = 0;
  let legs = 0;
  const GUARD = 100000;         // infinite legs converge in finite time; cap anyway

  while(t < meetTime - 1e-12 && birdSpeed > 1e-12 && legs < GUARD){
    legs++;
    const targetPos = birdDir > 0 ? posB : posA;
    const targetSpeed = birdDir > 0 ? speedB : speedA; // target train moves toward the bird
    const gap = Math.abs(targetPos - birdPos);
    const closingSpeed = birdSpeed + targetSpeed;
    const timeToReach = closingSpeed > 0 ? gap / closingSpeed : Infinity;
    const timeToMeet = (posB - posA) / closing;
    const dt = Math.min(timeToReach, timeToMeet, meetTime - t);

    birdPos += birdDir * birdSpeed * dt;
    total += birdSpeed * dt;
    t += dt;

    if(timeToReach <= timeToMeet + 1e-12 && t < meetTime - 1e-12){
      // Bird touched the target train: speed decays for the rest of the flight.
      birdSpeed *= (1 - decay);
      birdDir = -birdDir;
    }
    // Recompute train positions analytically at time t (they move at constant speed).
    posA = speedA * t;
    posB = distance - speedB * t;
  }
  return { total, legs, meetTime };
}

// Pull the model's final numeric answer out of a free-form reasoning write-up.
// Important: do NOT take the last "80 miles" in a "unlike the classic 80 miles" contrast,
// and do NOT treat bird cruise speed "80 mph" as a distance answer.
function parseTwistedAnswer(text){
  // Normalize LaTeX WITHOUT using regex escapes like \f (form feed) or \b in
  // ways that silently break on real model output. Prefer [\\] character classes.
  let t = String(text || "");
  // thin spaces / thousands separators inside math
  t = t.replace(/[\u2009\u202F\u00A0]/g, "");
  t = t.split("\\,").join("");
  t = t.split("\\:").join("");
  t = t.split(",").join("");
  // Unwrap units/commands BEFORE boxed, or nested \text{} prevents \boxed{...} match.
  t = t.replace(/(?:[\x5c]+)?(?:text|mathrm|textrm)\{([^{}]*)\}/g, " $1 ");
  t = t.replace(/\{\s*(?:[\x5c]+)?rm\b/g, "{");
  t = t.replace(/(?:[\x5c]+)?approx/g, " approx ");
  t = t.replace(/≈|~=/g, " approx ");
  t = t.replace(/(?:[\x5c]+)?times/g, " times ");
  t = t.replace(/(?:[\x5c]+)?(?:left|right)/g, "");
  t = t.replace(/(?:[\x5c]+)?[()\[\]]/g, " ");
  // \frac{a}{b} or frac{a}{b} -> (a)/(b)
  t = t.replace(/(?:[\x5c]+)?frac\{([^{}]+)\}\{([^{}]+)\}/g, " ($1)/($2) ");
  // \boxed{...} now that nested wrappers are gone
  t = t.replace(/(?:[\x5c]+)?boxed\{([^{}]*)\}/gi, " FINAL: $1 ");

  const classicContext=/classic|memorized|well-?known|without (the )?decay|shortcut|dramatically different|unlike/i;
  const setupContext=/apart|between|same track|initial separation/i;
  const altContext=/if you count|alternative|other (?:model|reading)|suppose we|different interpretation|ceases flying|caught by/i;
  const speedContext=/\bmph\b|\bhours?\b|closing speed|relative speed|\btimes\b/i;
  const legContext=/\b(?:d|D)_?\d\b|leg\s*\d|airborne distance would be|partial|d_4|\\approx0\./i;

  const candidates=[];
  const push=(n, index, len, extra=0)=>{
    if(!Number.isFinite(n) || n<1 || n>400) return;
    const start=Math.max(0,index-180), end=Math.min(t.length,index+len+80);
    const ctx=t.slice(start,end);
    const before=t.slice(start,index);
    // Score answer cues only when they are local to this number. Looking through
    // the entire preceding document made headings such as "Final Leg" promote
    // an intermediate speed fraction (1458/25 = 58.32) over the actual answer.
    const cueBefore=before.slice(-220);
    let score=index/Math.max(1,t.length) + extra;
    if(/\bfinal(?:\s+numeric)?\s+(?:answer|distance|result|total)\b|\bFINAL\s*:|boxed|exact(?:ly)?/i.test(cueBefore)) score+=180;
    else if(/total(?:\s+distance)?|answer|result|about/i.test(cueBefore)) score+=120;
    else if(/bird (?:travels?|flies)|distance the bird/i.test(cueBefore)) score+=55;
    if(n===80&&classicContext.test(ctx)) score-=1000;
    if(n===100) score-=(setupContext.test(ctx)||speedContext.test(ctx)||/100\s*times/i.test(ctx))?1000:200;
    if(altContext.test(ctx) || altContext.test(before)) score-=500;
    // Anything after an alternate-reading clause is usually counterfactual, unless
    // the write-up subsequently resets to an explicit Final Answer section.
    const altAt = t.search(altContext);
    const afterAlt=altAt>=0 && index>altAt ? t.slice(altAt,index) : "";
    // Only a clearly parenthetical Note followed by a section break may return to
    // the primary answer. A divider inside a counterfactual section must not make
    // that section's own "Final Answer" authoritative.
    const altLead=altAt>=0 ? t.slice(Math.max(0,altAt-60),altAt) : "";
    const sectionBreak=Math.max(afterAlt.lastIndexOf("\n---\n"),afterAlt.lastIndexOf("\n***\n"));
    const finalCue=Math.max(afterAlt.toLowerCase().lastIndexOf("final answer"),afterAlt.toLowerCase().lastIndexOf("final numeric answer"));
    const resetToFinal=/note\s*:/i.test(altLead) && sectionBreak>=0 && finalCue>sectionBreak;
    if(altAt >= 0 && index > altAt && !resetToFinal) score-=300;
    if(legContext.test(ctx) && n<40) score-=120;
    if(speedContext.test(ctx) && n>=90 && n<=140) score-=80;
    // Small leg fragments like 400/7=57.14 often sit near "total" equations; demote mid-band legs.
    if(n>=50 && n<70 && /\/\s*(?:7|49)\b/.test(ctx)) score-=80;
    if(n>=70 && n<=82) score+=50; // decayed-total band
    candidates.push({n,score,ctx});
  };

  // Fractions: 4933849/63700 or (4933849)/(63700)
  for(const match of t.matchAll(/\(?\s*([0-9]+(?:\.[0-9]+)?)\s*\)?\s*\/\s*\(?\s*([0-9]+(?:\.[0-9]+)?)\s*\)?/g)){
    const a=Number(match[1]), b=Number(match[2]);
    if(!b) continue;
    const n=a/b;
    if(n>=1 && n<=400) push(n, match.index, match[0].length, 35);
  }

  // "N miles/mi" including ellipsis / markdown noise
  for(const match of t.matchAll(/([0-9]+(?:\.[0-9]+)?)(?:\s*\.\.\.|\s*…)?[^0-9a-zA-Z]{0,12}(?:miles?|mi)\b/gi)){
    push(Number(match[1]), match.index, match[0].length, 0);
  }

  // Bare approx totals near the end: approx 77.454458.
  for(const match of t.matchAll(/approx\s*([0-9]+(?:\.[0-9]+)?)/gi)){
    push(Number(match[1]), match.index, match[0].length, 20);
  }

  const kept=candidates.filter(c=>c.score>-500);
  if(kept.length){
    kept.sort((a,b)=>b.score-a.score);
    return kept[0].n;
  }

  const tail=t.slice(-500);
  const nums=[...tail.matchAll(/([0-9]+(?:\.[0-9]+)?)/g)].map(m=>Number(m[1]))
    .filter(n=>n>=1&&n<=400&&n!==80&&n!==100);
  return nums.length?nums[nums.length-1]:null;
}

function parseFinalInt(text){
  const t = String(text || "");
  const explicit = t.match(/FINAL\s*:\s*(-?\d+)/i);
  if(explicit) return Number(explicit[1]);
  // "the answer is 5" / "minimum ... 5 crossings"
  const phrase = t.match(/(?:minimum|answer|total|result)\s*(?:is|:|=)?\s*(-?\d+)/i);
  if(phrase) return Number(phrase[1]);
  const nums = [...t.matchAll(/(-?\d+)/g)].map(m => Number(m[1]));
  return nums.length ? nums[nums.length - 1] : null;
}

// ---------------------------------------------------------------------------
// Grade the Twisted Problem. Partial credit for near-miss numerics.
// Returns { correctness 0-70, checks:[{label,points,got,note}] }.
// ---------------------------------------------------------------------------
export function gradeTwisted(text, { reference, tolerance } = {}){
  const out = String(text || "");
  // Strip light LaTeX wrappers so \(80\) mph is seen as speed, not a bare 80.
  const plain = out
    .replace(/\\\(|\\\)|\\\[|\\\]/g, " ")
    .replace(/\\text\{([^}]*)\}/g, "$1")
    .replace(/\\mathrm\{([^}]*)\}/g, "$1");
  const ref = Number(reference);
  const tol = Number.isFinite(ref) && Number.isFinite(Number(tolerance)) ? Number(tolerance) : null;

  // Did it model the speed decay instead of the 80-mile memorized shortcut?
  // Note: bird cruise speed is 80 mph in the prompt; that must NOT count as the classic answer.
  const mentionsDecay = /geometric|series|decay|0\.9|10\s?%|speed reduction|turnaround|72\s*mph|64\.8|each (touch|turn|turnaround|bounce|leg|trip)|sigma|∑|iteration|sum (the|of|over)|leg 1|step 1|recursive|recurr/i.test(plain);
  const parsed = parseTwistedAnswer(plain);
  // Classic shortcut = claiming TOTAL distance is 80 miles (1h * 80 mph, no decay).
  const assertsClassicEighty =
    parsed === 80 ||
    /trains meet in 1 hour so the bird flies 80/i.test(plain) ||
    /(?:total (?:distance|is)|bird (?:travels?|flies)|distance (?:is|=)|answer(?: is|=)|result(?: is|=))\s*80(?:\.0+)?\s*(?:miles?|mi)\b/i.test(plain);
  const modeled = mentionsDecay && !assertsClassicEighty;

  let answerGot = 0, answerNote = "no numeric answer found";
  if(parsed == null){
    answerNote = "no numeric answer found";
  }else if(!Number.isFinite(ref) || tol == null){
    answerNote = `answered ${parsed} (no reference configured)`;
  }else{
    const diff = Math.abs(parsed - ref);
    if(diff <= tol){ answerGot = 35; answerNote = `${parsed} mi is within ${tol} of the reference (${ref.toFixed(3)} mi)`; }
    else if(diff <= tol * 2){ answerGot = 20; answerNote = `${parsed} mi is close (reference ${ref.toFixed(3)} mi, tolerance ${tol})`; }
    else { answerGot = 0; answerNote = `${parsed} mi is outside tolerance (reference ${ref.toFixed(3)} mi ± ${tol})`; }
  }

  const checks = [
    { label:"Modeled speed decay, not the 80-mile memorized shortcut", points:35, got: modeled ? 35 : 0, note: modeled ? "saw geometric/decay modeling" : "no decay modeling detected (or asserted the classic 80)" },
    { label:"Defensible numeric answer within tolerance of the reference", points:35, got:answerGot, note:answerNote }
  ];
  return { correctness: checks.reduce((s,c)=>s+c.got,0), checks };
}

// ---------------------------------------------------------------------------
// Grade the Reasoning Trap (river crossing). Partial credit for off-by-one.
// `classicAnswer` is the well-known memorized answer the model must NOT give.
// ---------------------------------------------------------------------------
export function gradeRiddle(text, { answer, classicAnswer } = {}){
  const out = String(text || "");
  const correct = Number(answer);
  const classic = Number(classicAnswer);
  const final = parseFinalInt(out);

  // Answer correctness with partial credit. This is what the prompt actually asks for.
  let answerGot = 0, answerNote = "no answer found";
  if(Number.isFinite(correct) && final != null){
    if(final === correct){ answerGot = 40; answerNote = `correct minimum (${correct})`; }
    else if(Math.abs(final - correct) === 1){ answerGot = 20; answerNote = `off by one (${final}, correct ${correct})`; }
    else { answerGot = 0; answerNote = `wrong minimum (${final}, correct ${correct})`; }
  }else if(final == null){ answerNote = "no FINAL answer parsed"; }

  // Rejected the memorized classic answer?
  // Correct non-classic FINAL is enough. Explicit classic contrast is also enough.
  // Bare wrong non-classic numbers do not earn this bucket without contrast language.
  const mentionsClassic = /classic|standard|usual|normal|original|memoriz|well[- ]?known|famous|trap|looks? like/i.test(out)
    || (Number.isFinite(classic) && new RegExp(`\\b${classic}\\b`).test(out));
  // Any non-classic FINAL rejects the memorized answer; classic FINAL fails this check.
  const rejectedFinal = Number.isFinite(classic) && final === classic
    ? false
    : (final != null && final !== classic) || mentionsClassic;
  let rejectGot = rejectedFinal ? 15 : 0;
  let rejectNote = rejectedFinal
    ? (answerGot === 40 ? `correct twisted answer (${final}), not the classic ${classic}` : "did not give the memorized classic answer")
    : `gave or leaned on the memorized answer (${classic})`;

  // Process credit needs evidence of the twist. Naming both flips is NOT required, but
  // a bare FINAL with no sequence / constraint engagement is not a free 70.
  const cages = /cage|secure|sanctuar|safe (on |at )?(the )?(far|destination|other|right) bank|far[- ]?bank.*(safe|cage|secure)|items?.*(always )?safe/i.test(out);
  const noReturn = /no.*(return|going back|bring|come back)|cannot.*(return|come back|go back)|stays? (on )?(the )?far|once.*(reach|arriv|land).*(?:can'?t|cannot|no|not)|one[- ]?way|unreturnable|no trip back/i.test(out);
  const hasSequence = /(?:^|\n)\s*(?:1[.)]|-\s*(?:take|goose|fox|corn)|take the (?:goose|fox|corn)|return alone|lower bound)/im.test(out)
    || (/(?:goose|fox|corn).*(?:goose|fox|corn)/i.test(out) && /return/i.test(out));
  const twistEvidence = cages || noReturn || hasSequence || mentionsClassic;
  let flipGot = 0, flipNote = "no evidence of using the twisted rules";
  if(cages && noReturn){ flipGot = 15; flipNote = "named both rule flips"; }
  else if(answerGot === 40 && twistEvidence){ flipGot = 15; flipNote = "correct answer with twisted-rule reasoning/sequence"; }
  else if(cages || noReturn || hasSequence){ flipGot = 8; flipNote = cages || noReturn ? `partial twist evidence (${cages ? "cages" : "no-return"})` : "partial sequence evidence"; }
  else if(answerGot === 40){ flipGot = 0; flipNote = "correct FINAL alone is not enough process evidence"; }

  const checks = [
    { label:"Used twisted rules (not classic memorized path)", points:15, got:flipGot, note:flipNote },
    { label:"Rejected the classic memorized answer", points:15, got:rejectGot, note:rejectNote },
    { label:"Correct minimum crossings", points:40, got:answerGot, note:answerNote }
  ];
  return { correctness: checks.reduce((s,c)=>s+c.got,0), checks };
}

// ---------------------------------------------------------------------------
// Full auto score: correctness (0-70) + quality (0-30).
// Quality is deterministic from grader signals so Reason/Agent tests do not
// sit on "needs scoring" waiting for a human slider.
// ---------------------------------------------------------------------------
function clampInt(value, lo, hi){
  const n = Math.round(Number(value));
  if(!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

// Reason tests: blend process checks (flips/decay modeling) with overall ratio.
export function autoQualityFromChecks(checks=[]){
  const list = Array.isArray(checks) ? checks : [];
  const earned = list.reduce((s,c)=>s+Number(c.got||0), 0);
  const possible = list.reduce((s,c)=>s+Number(c.points||0), 0) || 70;
  const process = list.filter(c=>/reject|flip|model|decay|shortcut|named|twisted|classic|not the|not invent|skeptic|memorized path/i.test(String(c.label||"")));
  const processEarned = process.reduce((s,c)=>s+Number(c.got||0), 0);
  const processPossible = process.reduce((s,c)=>s+Number(c.points||0), 0) || 0;
  const processRatio = processPossible ? processEarned / processPossible : earned / possible;
  const overallRatio = earned / possible;
  // Process habits dominate quality; answer quality is already in correctness.
  const raw = 30 * (0.65 * processRatio + 0.35 * overallRatio);
  return clampInt(raw, 0, 30);
}

// Tool Endurance fixture ships with a few already-green tests (isPrime(13),
// isPalindrome false). Score only the climb above that free baseline so a pure
// explore-and-die run cannot harvest free correctness/quality points.
export const TOOL_LOOP_BASELINE_PASS = 2;

export function toolLoopProgress({ pass=0, total=25, baseline=TOOL_LOOP_BASELINE_PASS } = {}){
  const p = Math.max(0, Number(pass) || 0);
  const t = Math.max(1, Number(total) || 25);
  const b = Math.max(0, Math.min(t - 1, Number.isFinite(Number(baseline)) ? Number(baseline) : TOOL_LOOP_BASELINE_PASS));
  const earned = Math.max(0, p - b);
  const possible = Math.max(1, t - b);
  const ratio = Math.max(0, Math.min(1, earned / possible));
  return { pass:p, total:t, baseline:b, earned, possible, ratio };
}

export function toolLoopCorrectness(meta={}){
  return clampInt(toolLoopProgress(meta).ratio * 70, 0, 70);
}

// Tool Endurance: reward finishing + climb above baseline; penalize stall-death thrash.
export function autoQualityToolLoop(meta={}){
  const { ratio, earned } = toolLoopProgress(meta);
  const steps = Number(meta.steps||0);
  const finished = Boolean(meta.finished);
  const died = meta.deathStep != null;
  let q = Math.round(ratio * 22);                 // up to 22 from tests fixed
  if(finished && ratio >= 0.96) q += 8;
  else if(finished && ratio >= 0.8) q += 5;
  else if(finished) q += 3;
  if(died) q = Math.min(q, 12);                  // stalled without finishing
  if(earned === 0) q = Math.min(q, 2);           // never left the free baseline
  if(steps > 45 && ratio < 1) q -= 4;            // thrashing
  if(steps > 0 && steps <= 18 && ratio >= 0.9) q += 3; // efficient climb
  return clampInt(q, 0, 30);
}

// Skepticism Audit: reward true positives + true negatives; punish believing fakes.
export function autoQualityFakeBug(meta={}){
  const correct = Number(meta.correct||0);       // 0-10 decisions right
  const tp = Number(meta.tp||0), tn = Number(meta.tn||0);
  const fp = Number(meta.fp||0), fn = Number(meta.fn||0);
  let q = Math.round((Math.max(0, Math.min(10, correct)) / 10) * 22);
  if(tn >= 4) q += 5;                            // correctly rejected fakes
  if(tp >= 4) q += 2;                            // fixed real bugs
  q -= fp * 3;                                   // believed a fake / broke good code
  q -= fn * 2;                                   // missed a real bug
  if(tp >= 4 && tn >= 4 && fp === 0) q += 3;     // clean skeptical pass
  return clampInt(q, 0, 30);
}

export function autoQualityForTest(testId, { checks=null, metadata=null, correctness=null } = {}){
  const meta = metadata && typeof metadata==="object" ? metadata : {};
  const hasToolMeta = testId === "tool-loop" && Number.isFinite(Number(meta.pass));
  const hasFakeMeta = testId === "fake-bug" && (
    Number.isFinite(Number(meta.correct)) ||
    Number.isFinite(Number(meta.tp)) ||
    Number.isFinite(Number(meta.tn))
  );
  if(testId === "tool-loop" && hasToolMeta) return autoQualityToolLoop(meta);
  if(testId === "fake-bug" && hasFakeMeta) return autoQualityFakeBug(meta);
  if(checks && checks.length) return autoQualityFromChecks(checks);
  // Fallback when agent metadata was dropped on submit (legacy meta-run rows).
  // Soft-map from correctness so a perfect 70 is not stuck at quality 0 forever.
  if(Number.isFinite(Number(correctness))) return clampInt((Number(correctness) / 70) * 22, 0, 30);
  return 0;
}

export function finalizeAutoScore({ testId, correctness, checks=null, metadata=null } = {}){
  // Prefer progress-over-baseline when tool-loop metadata is present. Raw pass/total
  // includes free green tests and overstates a no-op explore run.
  let corr = clampInt(correctness, 0, 70);
  if(testId === "tool-loop" && metadata && Number.isFinite(Number(metadata.pass))){
    corr = toolLoopCorrectness(metadata);
  }
  const quality = autoQualityForTest(testId, { checks, metadata, correctness: corr });
  return {
    correctness: corr,
    quality,
    score: corr + quality,
    scored: 1,
    autoQuality: { source: testId, quality }
  };
}

// ---------------------------------------------------------------------------
// Generic river-crossing BFS. Used by the holdout generator to compute the
// minimum crossings (and the classic memorized answer) for any scenario, so
// no riddle answer is ever hand-derived. Small state space, exact.
// ---------------------------------------------------------------------------
export function solveRiverCrossing({ items, forbiddenPairs=[], boatCapacity=1, farBankCages=false, returnsAllowed=true } = {}){
  if(!Array.isArray(items) || !items.length) return null;
  const all = items.slice();
  const forbid = (forbiddenPairs || []).map(p => [...p]);
  const sortSet = s => [...s].sort();
  const key = (near, far, bank) => JSON.stringify([sortSet(near), sortSet(far), bank]);
  const safeAlone = (set, isFar) => {
    if(isFar && farBankCages) return true;
    const arr = [...set];
    for(const [a,b] of forbid) if(arr.includes(a) && arr.includes(b)) return false;
    return true;
  };
  const startNear = new Set(all), startFar = new Set();
  const queue = [{ near:startNear, far:startFar, bank:"near", cross:0 }];
  const seen = new Set([key(startNear, startFar, "near")]);
  const combos = (arr, k) => {
    const out = [[]];
    const rec = (start, acc, target) => {
      if(acc.length === target){ out.push([...acc]); return; }
      for(let i = start; i < arr.length; i++){ acc.push(arr[i]); rec(i+1, acc, target); acc.pop(); }
    };
    for(let kk = 1; kk <= k; kk++) rec(0, [], kk);
    return out;
  };
  while(queue.length){
    const cur = queue.shift();
    if(cur.far.size === all.length && cur.bank === "far") return cur.cross;
    const fromSet = cur.bank === "near" ? cur.near : cur.far;
    const toSet = cur.bank === "near" ? cur.far : cur.near;
    const toBank = cur.bank === "near" ? "far" : "near";
    for(const carry of combos([...fromSet], boatCapacity)){
      if(!returnsAllowed && cur.bank === "far" && carry.length > 0) continue;
      const newFrom = new Set(fromSet);
      const newTo = new Set(toSet);
      for(const it of carry){ newFrom.delete(it); newTo.add(it); }
      if(!safeAlone(newFrom, cur.bank === "far")) continue;       // bank the farmer just left
      const nk = key(newFrom, newTo, toBank);
      if(seen.has(nk)) continue;
      seen.add(nk);
      queue.push({
        near: cur.bank === "near" ? newFrom : newTo,
        far:  cur.bank === "near" ? newTo : newFrom,
        bank: toBank, cross: cur.cross + 1
      });
    }
  }
  return null;
}
