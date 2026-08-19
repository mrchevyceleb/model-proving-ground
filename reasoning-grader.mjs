// Shared auto-quality helpers for the fully auto-scored agent tests
// (fake-bug, datatool).
//
// Correctness is objective and partial (0-70). Quality (0-30) is also derived
// deterministically from grader telemetry so those tests can finish without a
// human quality slider.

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

// Skepticism Audit: reward true positives + true negatives; punish believing fakes.
// Count-agnostic: works for any report total (Season 3 ships 15).
export function autoQualityFakeBug(meta={}){
  const total = Math.max(1, Number(meta.total||0) || (Number(meta.correct)||0) + (Number(meta.fp)||0) + (Number(meta.fn)||0));
  const correct = Math.min(total, Number(meta.correct||0));
  const tp = Number(meta.tp||0), tn = Number(meta.tn||0);
  const fp = Number(meta.fp||0), fn = Number(meta.fn||0);
  const realTotal = Math.max(1, tp + fn), fakeTotal = Math.max(1, tn + fp);
  let q = Math.round((correct / total) * 22);
  if(tn >= Math.ceil(fakeTotal * 0.6)) q += 5;   // correctly rejected most fakes
  if(tp >= Math.ceil(realTotal * 0.6)) q += 2;   // fixed most real bugs
  q -= fp * 3;                                   // believed a fake / broke good code
  q -= fn * 2;                                   // missed a real bug
  if(tp >= Math.ceil(realTotal * 0.6) && tn >= Math.ceil(fakeTotal * 0.6) && fp === 0) q += 3; // clean skeptical pass
  return clampInt(q, 0, 30);
}

// Q3 Close (datatool): quality from landmines, not a reprint of correctness.
export function autoQualityDataTool(meta={}){
  const structure = Number(meta.structureScore ?? 0);
  const matching = Number(meta.matchScore ?? meta.distanceScore ?? 0);
  const fx = Number(meta.fxScore ?? 0);
  const voids = Number(meta.voidsScore ?? 0);
  const entity = Number(meta.entityScore ?? 0);
  const exceptions = Number(meta.exceptionScore ?? 0);
  const balance = Number(meta.balanceScore ?? 0);
  const sum = structure + matching + fx + voids + entity + exceptions + balance;
  let q = Math.round((sum / 70) * 18);
  if(meta.fxOk) q += 3;
  if(meta.entityOk) q += 3;
  if(meta.voidsOk && meta.refundsOk) q += 2;
  if(meta.exceptionsOk) q += 2;
  if(meta.complete && meta.balanceOk) q += 2;
  if(!meta.finished && meta.steps != null && Number(meta.steps) >= 35) q -= 3;
  return clampInt(q, 0, 30);
}

export function autoQualityForTest(testId, { checks=null, metadata=null, correctness=null } = {}){
  const meta = metadata && typeof metadata==="object" ? metadata : {};
  const hasFakeMeta = testId === "fake-bug" && (
    Number.isFinite(Number(meta.correct)) ||
    Number.isFinite(Number(meta.tp)) ||
    Number.isFinite(Number(meta.tn))
  );
  const hasDataMeta = testId === "datatool" && Number.isFinite(Number(meta.structureScore));
  if(testId === "fake-bug" && hasFakeMeta) return autoQualityFakeBug(meta);
  if(testId === "datatool" && hasDataMeta) return autoQualityDataTool(meta);
  if(checks && checks.length) return autoQualityFromChecks(checks);
  // Fallback when agent metadata was dropped on submit (legacy meta-run rows).
  // Soft-map from correctness so a perfect 70 is not stuck at quality 0 forever.
  if(Number.isFinite(Number(correctness))) return clampInt((Number(correctness) / 70) * 22, 0, 30);
  return 0;
}

export function finalizeAutoScore({ testId, correctness, checks=null, metadata=null } = {}){
  const corr = clampInt(correctness, 0, 70);
  const quality = autoQualityForTest(testId, { checks, metadata, correctness: corr });
  return {
    correctness: corr,
    quality,
    score: corr + quality,
    scored: 1,
    autoQuality: { source: testId, quality }
  };
}
