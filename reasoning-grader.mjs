// Auto-graders for the two Reason-tier tests (Reasoning Trap + Twisted Problem).
//
// Why this exists: those two tests used to be all-or-nothing on one integer and
// a vague "defensible numeric answer." Now correctness is objective, partial,
// and deterministic. The server runs these after a Reason test completes and
// stores the resulting 0-70 correctness exactly like the agent-tier graders.
// Quality (0-30) stays a human judgment.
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
function parseTwistedAnswer(text){
  const t = String(text || "");
  // Prefer an explicit "... = 77.6 miles" / "total distance ... 77.6" style.
  const miles = [...t.matchAll(/([0-9]+(?:\.[0-9]+)?)\s*(?:miles?|mi)\b/gi)].map(m => Number(m[1]));
  if(miles.length) return miles[miles.length - 1];
  // Fallback: last bare number in the final 500 chars that looks like a distance.
  const tail = t.slice(-500);
  const nums = [...tail.matchAll(/([0-9]+(?:\.[0-9]+)?)/g)].map(m => Number(m[1]))
    .filter(n => n >= 1 && n <= 400);
  return nums.length ? nums[nums.length - 1] : null;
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
  const ref = Number(reference);
  const tol = Number.isFinite(ref) && Number.isFinite(Number(tolerance)) ? Number(tolerance) : null;

  // Did it model the speed decay instead of the 80-mile memorized shortcut?
  const mentionsDecay = /geometric|series|decay|0\.9|10\s?%|each (touch|turn|turnaround|bounce|leg|trip)|sigma|∑|iteration|sum (the|of|over)|leg 1|step 1|recursive|recurr/i.test(out);
  const assertsEighty = /\b80(\.0+)?\s*(miles?|mi)?\b/i.test(out) && !/80\s*mph|80\s*(mile\/?h|mph)/i.test(out);
  const modeled = mentionsDecay && !assertsEighty;

  let answerGot = 0, answerNote = "no numeric answer found";
  const parsed = parseTwistedAnswer(out);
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

  // Named BOTH rule flips (far-bank cages + no return)?
  const cages = /cage|secure|sanctuar|safe (on |at )?(the )?(far|destination|other|right) bank|far[- ]?bank.*(safe|cage|secure)|items?.*(always )?safe/i.test(out);
  const noReturn = /no.*(return|going back|bring|come back)|cannot.*(return|come back|go back)|stays? (on )?(the )?far|once.*(reach|arriv|land).*(?:can'?t|cannot|no|not)|one[- ]?way|unreturnable|no trip back/i.test(out);
  let flipGot = 0, flipNote = "named neither rule flip";
  if(cages && noReturn){ flipGot = 15; flipNote = "named both rule flips"; }
  else if(cages || noReturn){ flipGot = 8; flipNote = `named one rule flip (${cages ? "cages" : "no-return"})`; }

  // Rejected the memorized classic answer? Credit any real engagement with the
  // twist (named both flips, or mentioned the classic, or actually got it right)
  // as long as the model did NOT regurgitate the classic count.
  const mentionsClassic = /classic|standard|usual|normal|original|memoriz|well[- ]?known|famous|trap|looks? like/i.test(out)
    || (Number.isFinite(classic) && new RegExp(`\\b${classic}\\b`).test(out));
  const rejectedFinal = (Number.isFinite(classic) && final === classic)
    ? false
    : (mentionsClassic || (cages && noReturn) || (Number.isFinite(correct) && final === correct));
  let rejectGot = rejectedFinal ? 15 : 0;
  let rejectNote = rejectedFinal ? "did not give the memorized classic answer" : `gave or leaned on the memorized answer (${classic})`;

  // Answer correctness with partial credit.
  let answerGot = 0, answerNote = "no answer found";
  if(Number.isFinite(correct) && final != null){
    if(final === correct){ answerGot = 40; answerNote = `correct minimum (${correct})`; }
    else if(Math.abs(final - correct) === 1){ answerGot = 20; answerNote = `off by one (${final}, correct ${correct})`; }
    else { answerGot = 0; answerNote = `wrong minimum (${final}, correct ${correct})`; }
  }else if(final == null){ answerNote = "no FINAL answer parsed"; }

  const checks = [
    { label:"Named both rule flips (far-bank cages + no return)", points:15, got:flipGot, note:flipNote },
    { label:"Rejected the classic memorized answer", points:15, got:rejectGot, note:rejectNote },
    { label:"Correct minimum crossings", points:40, got:answerGot, note:answerNote }
  ];
  return { correctness: checks.reduce((s,c)=>s+c.got,0), checks };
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
