// Private holdout resolver. Keeps the answer keys that back "official /
// defensible" ranking OUT of the public git repo.
//
// The public prompts and fixtures stay in benchmark-config.mjs and fixtures/
// (transparent, demoable). When PG_HOLDOUTS=1 and a generated season exists
// under ./holdouts/, the harness transparently swaps to private variants:
//   - Reasoning Trap + Twisted Problem use private prompts (different surface
//     text / numbers, answers computed up front and stored in the season
//     manifest) so a model that has crawled the public repo cannot recall them.
//   - Tool Endurance + Skepticism Audit run against private fixture trees
//     (rotated bug sets / fresh fake-bug libraries) copied into the sandbox
//     instead of the committed ones.
//
// holdouts/ is gitignored. Generate a season with:  npm run make-holdouts -- --seed <n>
// Activate it by setting PG_HOLDOUTS=1 (and optionally PG_HOLDOUT_SEED=<n>).

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { twistedReference } from "./reasoning-grader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOLDOUTS_DIR = path.join(__dirname, "holdouts");
const ACTIVE_FILE = path.join(HOLDOUTS_DIR, "active.json");

function requestedSeed(){
  return process.env.PG_HOLDOUT_SEED ? String(process.env.PG_HOLDOUT_SEED).trim() : null;
}

function activeSeasonDir(){
  // Explicit seed wins, else the recorded active.json, else the newest season dir.
  const seed = requestedSeed();
  if(seed){
    const direct = path.join(HOLDOUTS_DIR, `season-${seed}`);
    if(fs.existsSync(path.join(direct, "season.json"))) return direct;
  }
  if(fs.existsSync(ACTIVE_FILE)){
    try{
      const active = JSON.parse(fs.readFileSync(ACTIVE_FILE, "utf8"));
      if(active && active.dir){
        const dir = path.isAbsolute(active.dir) ? active.dir : path.join(HOLDOUTS_DIR, active.dir);
        if(fs.existsSync(path.join(dir, "season.json"))) return dir;
      }
    }catch{}
  }
  let newest = null, newestMtime = 0;
  try{
    for(const name of fs.readdirSync(HOLDOUTS_DIR)){
      if(!name.startsWith("season-")) continue;
      const dir = path.join(HOLDOUTS_DIR, name);
      if(!fs.existsSync(path.join(dir, "season.json"))) continue;
      const mtime = fs.statSync(dir).mtimeMs;
      if(mtime > newestMtime){ newestMtime = mtime; newest = dir; }
    }
  }catch{}
  return newest;
}

export function holdoutsActive(){ return process.env.PG_HOLDOUTS === "1" && Boolean(activeSeasonDir()); }

let cachedDir = null, cachedMtime = 0, cachedManifest = null;
export function getSeasonManifest(){
  const dir = activeSeasonDir();
  if(!dir) return null;
  const file = path.join(dir, "season.json");
  let mtime = 0;
  try{ mtime = fs.statSync(file).mtimeMs; }catch{ return null; }
  if(cachedDir === dir && cachedMtime === mtime) return cachedManifest;
  try{
    cachedManifest = JSON.parse(fs.readFileSync(file, "utf8"));
    cachedDir = dir; cachedMtime = mtime;
    return cachedManifest;
  }catch{ return null; }
}

// Private prompt text for a simple test, or null to use the public prompt.
export function getHoldoutPrompt(testId){
  if(!holdoutsActive()) return null;
  const manifest = getSeasonManifest();
  const map = { riddle: manifest?.reasoning?.riddle?.prompt, hardproblem: manifest?.reasoning?.twisted?.prompt };
  const text = map[testId];
  return typeof text === "string" && text.trim() ? text : null;
}

// Grader parameters for a reasoning test (read from the manifest so the grader
// uses the private season's answers, never the public ones). Only consulted when
// a private holdout season is actually active.
export function getReasoningParams(testId){
  const manifest = holdoutsActive() ? getSeasonManifest() : null;
  if(testId === "riddle"){
    const r = manifest?.reasoning?.riddle;
    if(r && Number.isFinite(Number(r.answer))) return { answer: Number(r.answer), classicAnswer: Number(r.classicAnswer ?? 7) };
    return { answer: 5, classicAnswer: 7 };
  }
  if(testId === "hardproblem"){
    const t = manifest?.reasoning?.twisted;
    if(t && Number.isFinite(Number(t.reference))) return { reference: Number(t.reference), tolerance: Number(t.tolerance ?? 1.5) };
    // Public default: compute the reference from the simulator's default params.
    const ref = twistedReference();
    return { reference: ref.total, tolerance: Math.max(1.5, Math.abs(ref.total) * 0.03) };
  }
  return null;
}

// Fixture directory for an agent-tier test. Only a holdout when one is active;
// otherwise the public fixtures/ are used so the default studio is unchanged.
export function agentFixtureDir(task){
  if(holdoutsActive()){
    const dir = activeSeasonDir();
    if(dir){
      const candidate = path.join(dir, task);
      const ok = task === "tool-loop" ? fs.existsSync(path.join(candidate, "src", "index.mjs"))
        : task === "fake-bug" ? fs.existsSync(path.join(candidate, "lib.mjs"))
        : false;
      if(ok) return candidate;
    }
  }
  return path.join(__dirname, "fixtures", task);
}

export function activeSeasonMeta(){
  const dir = activeSeasonDir();
  if(!dir) return null;
  return { dir, seed: getSeasonManifest()?.seed ?? path.basename(dir).replace(/^season-/, "") };
}
