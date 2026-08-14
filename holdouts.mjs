// Private holdout resolver. Keeps the answer keys that back "official /
// defensible" ranking OUT of the public git repo.
//
// The public prompts and fixtures stay in benchmark-config.mjs and fixtures/
// (transparent, demoable). When PG_HOLDOUTS=1 and a generated season exists
// under ./holdouts/, the harness transparently swaps to private variants:
//   - Skepticism Audit runs against a private fixture tree (rotated 15-report
//     bug set) copied into the sandbox instead of the committed one.
//   - Global Sort (datatool) runs against a regenerated company dataset.
//
// holdouts/ is gitignored. Generate a season with:  npm run make-holdouts -- --seed <n>
// Activate it by setting PG_HOLDOUTS=1 (and optionally PG_HOLDOUT_SEED=<n>).

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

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

// Fixture directory for an agent-tier test. Only a holdout when one is active;
// otherwise the public fixtures/ are used so the default studio is unchanged.
export function agentFixtureDir(task){
  if(holdoutsActive()){
    const dir = activeSeasonDir();
    if(dir){
      const candidate = path.join(dir, task);
      const ok = task === "fake-bug" ? fs.existsSync(path.join(candidate, "lib.mjs"))
        : task === "datatool" ? fs.existsSync(path.join(candidate, "companies.csv"))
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
