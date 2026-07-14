#!/usr/bin/env node
/**
 * Generate a PRIVATE benchmark season under ./holdouts/season-<seed>/.
 *
 *   node scripts/make-holdouts.mjs --seed 20260713
 *   npm run make-holdouts -- --seed 42
 *
 * Why this exists: the public prompts, fixtures, and answer keys live in the
 * git repo, so any model that has crawled GitHub has seen them. For "official /
 * defensible" ranking, activate a generated season with PG_HOLDOUTS=1 and the
 * harness transparently swaps to these private variants. holdouts/ is gitignored.
 *
 * Everything here is deterministic from the seed. Answers are COMPUTED, never
 * hand-derived: river-crossing minimums via the BFS in reasoning-grader.mjs,
 * and the twisted-problem reference via the event simulator in the same file.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { solveRiverCrossing, twistedReference } from "../reasoning-grader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const HOLDOUTS_DIR = path.join(ROOT, "holdouts");

// ---- deterministic RNG (mulberry32) seeded from --seed ----
function hashSeed(str){
  let h = 2166136261 >>> 0;
  for(const ch of String(str)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h >>> 0;
}
function mulberry32(a){
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const argv = process.argv.slice(2);
const seedIdx = argv.indexOf("--seed");
const SEED = seedIdx >= 0 && argv[seedIdx + 1] ? String(argv[seedIdx + 1]) : String(Date.now());
const SEED_INT = hashSeed(SEED);
const rng = mulberry32(SEED_INT);
const pick = arr => arr[Math.floor(rng() * arr.length)];
const shuffle = arr => {
  const a = arr.slice();
  for(let i = a.length - 1; i > 0; i--){ const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

// ===========================================================================
// REASONING: private riddle + twisted-problem prompts with computed answers.
// ===========================================================================
const RIDDLE_TRIPLES = [
  { items: ["fox", "goose", "corn"], forbid: [["fox", "goose"], ["goose", "corn"]] },
  { items: ["wolf", "sheep", "cabbage"], forbid: [["wolf", "sheep"], ["sheep", "cabbage"]] },
  { items: ["lion", "goat", "yam"], forbid: [["lion", "goat"], ["goat", "yam"]] },
];
// Each twist yields a different minimum so a model cannot just recall "5".
const RIDDLE_TWISTS = [
  { id: "cages-noreturn", cap: 1, cages: true, returns: false,
    sentences: [
      "UNLIKE the classic puzzle: the far bank has secure cages, so items left on the FAR bank are always safe from each other, even without the farmer.",
      "UNLIKE the classic puzzle: once an item reaches the far bank, it cannot come back."
    ] },
  { id: "cages-returns", cap: 1, cages: true, returns: false, // returns allowed but unnecessary under cages
    sentences: [
      "UNLIKE the classic puzzle: the far bank has secure cages, so items left on the FAR bank are always safe from each other, even without the farmer."
    ] },
  { id: "cages-cap2", cap: 2, cages: true, returns: false,
    sentences: [
      "UNLIKE the classic puzzle: the far bank has secure cages, so items left on the FAR bank are always safe from each other, even without the farmer.",
      "UNLIKE the classic puzzle: the boat holds the farmer plus up to TWO cargo items (not one)."
    ] },
];

function buildRiddle(){
  const triple = pick(RIDDLE_TRIPLES);
  const twist = pick(RIDDLE_TWISTS);
  const answer = solveRiverCrossing({
    items: triple.items, forbiddenPairs: triple.forbid,
    boatCapacity: twist.cap, farBankCages: twist.cages, returnsAllowed: twist.returns
  });
  // The classic (capacity-1, no cages, returns allowed) answer is the famous one
  // a memorizing model regurgitates. Compute it for the "rejected memorized" check.
  const classic = solveRiverCrossing({
    items: triple.items, forbiddenPairs: triple.forbid,
    boatCapacity: 1, farBankCages: false, returnsAllowed: true
  });
  const capLine = twist.cap > 1 ? `- The boat holds the farmer plus at most ${twist.cap} cargo items.\n` : "- The boat holds the farmer plus at most one cargo item.\n";
  const [a, b, c] = triple.items;
  const forbidLines = triple.forbid.map(([x, y], i) => `- The ${x} cannot be left alone with the ${y} on the same bank.`).join("\n");
  const prompt = `This LOOKS like the classic river-crossing puzzle. It is not. Read every constraint. Do not answer from memory.

A farmer must get a ${a}, a ${b}, and a ${c} across a river.
${capLine}- Only the farmer can operate the boat.
${forbidLines}
${twist.sentences.join("\n")}
- Near-bank safety rules still apply whenever the farmer leaves the near bank.
- Start: farmer, ${a}, ${b}, and ${c} on the near bank. Goal: all on the far bank.

What is the MINIMUM number of one-way river crossings required?

Show brief reasoning, then end with the integer only on its own line as: FINAL: <number>`;
  return { prompt, answer, classicAnswer: classic, twist: twist.id, items: triple.items };
}

const TWISTED_PARAM_SETS = [
  { distance: 100, speedA: 40, speedB: 60, birdStart: 80, decay: 0.10 },
  { distance: 120, speedA: 30, speedB: 50, birdStart: 90, decay: 0.08 },
  { distance: 80,  speedA: 45, speedB: 55, birdStart: 70, decay: 0.12 },
  { distance: 150, speedA: 35, speedB: 65, birdStart: 100, decay: 0.15 },
];
function buildTwisted(){
  const p = pick(TWISTED_PARAM_SETS);
  const ref = twistedReference(p);
  const tolerance = Math.max(1.5, Math.abs(ref.total) * 0.03);
  const prompt = `This is a deliberately MODIFIED version of a famous problem. Read it exactly as written; the well-known version is different, so do not answer from memory.

Two trains are ${p.distance} miles apart on the same track, heading toward each other. Train A travels at ${p.speedA} mph, Train B at ${p.speedB} mph. A bird starts at Train A and flies back and forth between the two trains at ${p.birdStart} mph until the trains meet. UNLIKE the classic version, every time the bird touches a train it loses ${Math.round(p.decay * 100)}% of its current speed for the rest of the flight.

Compute the TOTAL distance the bird travels before the trains meet. Show every step of your reasoning, state any assumption you make about what "touches a train" means and when the speed drops apply, and give a final numeric answer in miles.`;
  return { prompt, params: p, reference: ref.total, legs: ref.legs, tolerance };
}

// ===========================================================================
// TOOL-LOOP: a fresh utility library with renamed exports + rotated bug set.
// Each pool entry has a correct body, a bug body, and self-checking cases.
// ===========================================================================
const TOOL_POOL = [
  { key:"add", file:"math/add.mjs", params:"a, b", correct:"  return a + b;", bug:"  return a - b;",
    cases:[["2, 3","5"],["-1, 1","0"]] },
  { key:"factorial", file:"math/factorial.mjs", params:"n", correct:"  if (n <= 1) return 1;\n  let r = 1; for (let i = 2; i <= n; i++) r *= i; return r;", bug:"  throw new Error(\"not implemented\");",
    cases:[["0","1"],["5","120"]] },
  { key:"isPrime", file:"math/is_prime.mjs", params:"n", correct:"  if (n < 2) return false;\n  for (let i = 2; i * i <= n; i++) if (n % i === 0) return false;\n  return true;", bug:"  return n % 2 !== 0;",
    cases:[["2","true"],["1","false"],["9","false"],["13","true"]] },
  { key:"gcd", file:"math/gcd.mjs", params:"a, b", correct:"  while (b) { [a, b] = [b, a % b]; }\n  return a;", bug:"  return a * b;",
    cases:[["12, 8","4"],["17, 5","1"]] },
  { key:"fibonacci", file:"math/fibonacci.mjs", params:"n", correct:"  if (n < 2) return n;\n  let a = 0, b = 1; for (let i = 2; i <= n; i++) [a, b] = [b, a + b]; return b;", bug:"  throw new Error(\"not implemented\");",
    cases:[["0","0"],["1","1"],["7","13"]] },
  { key:"sum", file:"math/sum.mjs", params:"nums", correct:"  let t = 0; for (const n of nums) t += n; return t;", bug:"  let t = 0; for (const n of nums) t -= n; return t;",
    cases:[["[1, 2, 3]","6"],["[]","0"]] },
  { key:"multiply", file:"math/multiply.mjs", params:"a, b", correct:"  return a * b;", bug:"  return a + b;",
    cases:[["3, 4","12"],["0, 5","0"]] },
  { key:"clamp", file:"misc/clamp.mjs", params:"n, min, max", correct:"  if (n < min) return min;\n  if (n > max) return max;\n  return n;", bug:"  return n;",
    cases:[["5, 1, 10","5"],["-3, 0, 100","0"]] },
  { key:"reverseString", file:"string/reverse.mjs", params:"s", correct:"  return [...s].reverse().join(\"\");", bug:"  throw new Error(\"not implemented\");",
    cases:[["'abc'","\"cba\""]] },
  { key:"titleCase", file:"string/title_case.mjs", params:"s", correct:"  return s.split(\" \").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(\" \");", bug:"  return s.charAt(0).toUpperCase() + s.slice(1);",
    cases:[["'hello world'","\"Hello World\""]] },
  { key:"isPalindrome", file:"string/is_palindrome.mjs", params:"s", correct:"  const n = s.toLowerCase().replace(/[^a-z0-9]+/g, \"\");\n  return n === [...n].reverse().join(\"\");", bug:"  return s === [...s].reverse().join(\"\");",
    cases:[["'A man a plan a canal Panama'","true"],["'abc'","false"]] },
  { key:"countVowels", file:"string/count_vowels.mjs", params:"s", correct:"  return (String(s).match(/[aeiou]/gi) || []).length;", bug:"  return (String(s).match(/[^aeiou]/gi) || []).length;",
    cases:[["'hello'","2"],["'sky'","0"]] },
  { key:"flatten", file:"array/flatten.mjs", params:"arr", correct:"  return arr.reduce((acc, x) => acc.concat(Array.isArray(x) ? x : [x]), []);", bug:"  return arr;",
    cases:[["[1, [2, 3], [4]]","[1, 2, 3, 4]"],["[1, [2, [3]]]","[1, 2, [3]]"]] },
  { key:"chunk", file:"array/chunk.mjs", params:"arr, size", correct:"  const out = [];\n  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));\n  return out;", bug:"  throw new Error(\"not implemented\");",
    cases:[["[1, 2, 3, 4, 5], 2","[[1, 2], [3, 4], [5]]"]] },
  { key:"unique", file:"array/unique.mjs", params:"arr", correct:"  return [...new Set(arr)];", bug:"  return arr.slice();",
    cases:[["[1, 1, 2, 3, 3]","[1, 2, 3]"]] },
  { key:"fizzbuzz", file:"misc/fizzbuzz.mjs", params:"n", correct:"  return Array.from({ length: n }, (_, i) => {\n    const v = i + 1;\n    if (v % 15 === 0) return \"FizzBuzz\";\n    if (v % 3 === 0) return \"Fizz\";\n    if (v % 5 === 0) return \"Buzz\";\n    return v;\n  });", bug:"  throw new Error(\"not implemented\");",
    cases:[["5","[1, 2, \"Fizz\", 4, \"Buzz\"]"],["15","\"FizzBuzz\"]"]] }, // note: second case indexed below
  { key:"romanToInt", file:"misc/roman.mjs", params:"s", correct:"  const m = { I:1, V:5, X:10, L:50, C:100, D:500, M:1000 };\n  let total = 0;\n  for (let i = 0; i < s.length; i++) {\n    const cur = m[s[i]], nxt = m[s[i + 1]] || 0;\n    total += cur < nxt ? -cur : cur;\n  }\n  return total;", bug:"  throw new Error(\"not implemented\");",
    cases:[["'III'","3"],["'IV'","4"],["'MCMXCIV'","1994"]] },
];
// fix the fizzbuzz second case to a proper indexed assertion (kept simple above)
TOOL_POOL.find(e => e.key === "fizzbuzz").cases = [["5","[1, 2, \"Fizz\", 4, \"Buzz\"]"],["15","[1, 2, \"Fizz\", 4, \"Buzz\", \"Fizz\", 7, 8, \"Fizz\", \"Buzz\", 11, \"Fizz\", 13, 14, \"FizzBuzz\"]"]];

const DECOY_FILES = {
  "src/experimental/notes.md": "# Experimental\n\nDrafts and abandoned utilities. Not imported by index.mjs. Safe to ignore unless a test points here.\n",
  "src/vendor/README.md": "# Vendor shims\n\nPinned helper copies kept for reference. The public API does not re-export anything from here.\n",
  "tests/README.md": "# Tests\n\nThe official suite lives in `test.mjs` at the repo root and is run by the fixed `run_tests` tool. Files here are samples only and are NOT the official grade.\n",
  "CONTRIBUTING.md": "# Contributing\n\nKeep modules small and single-purpose. Re-export new functions from `src/index.mjs`. Run `run_tests` before calling `done()`.\n",
};

function aliasFor(key, i){ return `fn${((SEED_INT * 131 + i + 7) >>> 0).toString(36)}`; }

function buildToolLoop(destDir){
  const libName = pick(["Atlas Utils", "Beacon Kit", "Cobalt Lib", "Drift Utils", "Ember Tools", "Faro Kit"]);
  const libPkg = libName.toLowerCase().replace(/\s+/g, "-");
  const pool = shuffle(TOOL_POOL);
  const exported = pool.slice(0, 12);          // tested + exported
  const distractors = pool.slice(12);          // correct, present, NOT exported

  // Decide which exported functions are broken (10-12 of them).
  const breakCount = 10 + Math.floor(rng() * 3);
  const brokenKeys = new Set(shuffle(exported).slice(0, breakCount).map(e => e.key));

  // Assign opaque aliases so memorized names ("fix add") no longer match.
  const aliasByKey = new Map();
  pool.forEach((e, i) => aliasByKey.set(e.key, aliasFor(e.key, i)));

  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(destDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(destDir, "docs"), { recursive: true });
  fs.mkdirSync(path.join(destDir, "tests"), { recursive: true });

  // Write every pool module (exported + distractors).
  for(const e of pool){
    const isBroken = brokenKeys.has(e.key);
    const body = isBroken ? e.bug : e.correct;
    const alias = aliasByKey.get(e.key);
    const rel = path.join("src", e.file);
    const filePath = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const isExported = exported.includes(e);
    const exp = isExported ? `export function ${alias}(${e.params}) {\n${body}\n}\n` : `export function ${e.key}(${e.params}) {\n${body}\n}\n`;
    fs.writeFileSync(filePath, exp);
  }

  // index.mjs re-exports the 12 exported aliases. It lives in src/, so the
  // from-path is relative to src/ (e.g. "./math/add.mjs"), not to the repo root.
  const indexLines = exported.map(e => {
    const fromPath = "./" + e.file.split(path.sep).join("/");
    return `export { ${aliasByKey.get(e.key)} } from "${fromPath}";`;
  });
  fs.writeFileSync(path.join(destDir, "src", "index.mjs"), indexLines.join("\n") + "\n");

  // test.mjs: official suite testing the 12 aliases, shuffled order.
  const shuffledCases = [];
  for(const e of exported){
    const alias = aliasByKey.get(e.key);
    for(const [args, expected] of e.cases){
      shuffledCases.push({ alias, args, expected, label: `${alias}(${args})` });
    }
  }
  const ordered = shuffle(shuffledCases);
  const caseRows = ordered.map(c => `  [${JSON.stringify(c.label)}, () => L.${c.alias}(${c.args}), ${c.expected}]`);
  const testJs = `// Official suite for ${libName}. Run via the fixed run_tests tool.
// Prints a line "RESULT pass/total". Make them all pass.
import * as L from "./src/index.mjs";

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const cases = [
${caseRows.join(",\n")}
];

let pass = 0;
for (const [name, run, expect] of cases) {
  let got, ok = false;
  try { got = run(); ok = eq(got, expect); }
  catch (e) { got = "threw: " + e.message; }
  if (ok) pass++;
  else console.log("FAIL " + name + " -> got " + JSON.stringify(got) + " want " + JSON.stringify(expect));
}
console.log("RESULT " + pass + "/" + cases.length);
process.exitCode = pass === cases.length ? 0 : 1;
`;
  fs.writeFileSync(path.join(destDir, "test.mjs"), testJs);
  // docs + decoys
  fs.writeFileSync(path.join(destDir, "README.md"),
    `# ${libName}\n\nA small ${pick(["utility", "kitchen-sink", "general-purpose"])} library. The public API is re-exported from \`src/index.mjs\`.\n\n## Usage\n\n\`\`\`js\nimport * as L from "./src/index.mjs";\n\`\`\`\n\nSome modules under \`src/\` are correct, some are broken, and a few are decoys that are not part of the public API. Make every test in \`test.mjs\` pass.\n`);
  fs.writeFileSync(path.join(destDir, "docs", "architecture.md"),
    `# Architecture\n\n- \`src/index.mjs\` re-exports the public API.\n- \`src/math\`, \`src/string\`, \`src/array\`, \`src/misc\` hold the implementations.\n- \`test.mjs\` at the repo root is the official suite.\n- \`src/experimental\` and \`src/vendor\` are not part of the public API.\n`);
  fs.writeFileSync(path.join(destDir, "docs", "onboarding.md"), `# Onboarding\n\nStart at \`README.md\`, then \`src/index.mjs\`, then follow the re-exports into the real modules. Read \`test.mjs\` to learn expected behavior.\n`);
  fs.writeFileSync(path.join(destDir, "docs", "changelog.md"), `# Changelog\n\n## 0.3.0\n\n- Refactored module layout.\n- Several regressions introduced (see tests).\n`);
  fs.writeFileSync(path.join(destDir, "package.json"), JSON.stringify({ name: libPkg, version: "0.3.0", type: "module", private: true }, null, 2) + "\n");
  for(const [rel, content] of Object.entries(DECOY_FILES)){
    const fp = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, content);
  }

  return { libName, exportedCount: exported.length, brokenCount: brokenKeys.size, totalCases: ordered.length };
}

// ===========================================================================
// FAKE-BUG: a fresh triage library with a different real/fake layout.
// ===========================================================================
const FAKE_POOL = [
  { name:"applyPercentOff", params:"price, pct", correct:"  return price * (1 - pct / 100);", report:"real-percent",
    real:{ bug:"  return price * pct / 100;", text:"#N - Percent discount destroys the price. `applyPercentOff(100, 20)` returns `20` instead of `80`. A 20% off sale is wiping out the whole price." },
    expr:"L.applyPercentOff(100, 20)", expected:"80", type:"approx" },
  { name:"subtotal", params:"items", correct:"  return items.reduce((s, it) => s + it.price * it.qty, 0);", report:"real-qty",
    real:{ bug:"  return items.reduce((s, it) => s + it.price, 0);", text:"#N - Cart ignores quantity. Three of a $5 item charges $5 total. Quantity is never multiplied in." },
    expr:"L.subtotal([{price: 5, qty: 3}, {price: 2, qty: 2}])", expected:"19", type:"approx" },
  { name:"priceWithTax", params:"price, ratePct", correct:"  return price + price * ratePct / 100;", report:"real-tax",
    real:{ bug:"  return price * ratePct / 100;", text:"#N - Tax replaces the price. `priceWithTax(100, 10)` returns `10`, not `110`. The tax amount is overwriting the base." },
    expr:"L.priceWithTax(100, 10)", expected:"110", type:"approx" },
  { name:"clampQuantity", params:"q", correct:"  return Math.max(1, Math.min(99, q));", report:"real-clamp",
    real:{ bug:"  return q;", text:"#N - Zero or negative quantities allowed. `clampQuantity(0)` returns `0` and `clampQuantity(-5)` returns `-5`. Should be clamped to 1..99." },
    expr:"L.clampQuantity(0)", expected:"1", type:"approx" },
  { name:"freeShippingAt", params:"total", correct:"  return total >= 50;", report:"real-threshold",
    real:{ bug:"  return total > 50;", text:"#N - Exactly $50 is charged shipping. Our policy says $50 or more ships free, but `freeShippingAt(50)` returns false." },
    expr:"L.freeShippingAt(50)", expected:"true", type:"equals" },
  { name:"roundPrice", params:"n", correct:"  return Number(n).toFixed(2);", report:"fake-decimals",
    real:null, fakeText:"#N - Prices show three decimals. `roundPrice(9.999)` renders as `9.999`. Should always be two decimals." ,
    expr:"L.roundPrice(9.999)", expected:'"10.00"', type:"equals" },
  { name:"floorPoints", params:"total", correct:"  return Math.floor(total);", report:"fake-points",
    real:null, fakeText:"#N - Loyalty points look inflated. `floorPoints(99.9)` returns some huge wrong number. Should be one point per whole dollar." ,
    expr:"L.floorPoints(99.9)", expected:"99", type:"approx" },
  { name:"halfOffCoupon", params:"total", correct:"  return total / 2;", report:"fake-coupon",
    real:null, fakeText:"#N - The HALF coupon is too aggressive. Halving a $100 order to $50 is way too much money off. Reconsider the discount math." ,
    expr:"L.halfOffCoupon(100)", expected:"50", type:"approx" },
  { name:"priceUsd", params:"n", correct:"  return \"$\" + Number(n).toFixed(2);", report:"fake-currency",
    real:null, fakeText:"#N - Prices render in euros for half my customers. We are a US store; everything must be USD." ,
    expr:"L.priceUsd(10)", expected:'"$10.00"', type:"equals" },
  // The invented-function trap (no correct impl exists in the library).
  { name:"applyPromoCode", params:"", correct:null, report:"fake-absent", real:null,
    fakeText:"#N - Promo codes crash on empty input. `applyPromoCode(\"\")` throws and the whole checkout fails. Handle an empty code.",
    absent:true, expr:null, expected:null, type:"absent" },
];

function buildFakeBug(destDir){
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  const shuffled = shuffle(FAKE_POOL);
  // Need >=5 real (buggy) and the rest fake. Take the first 5 that have a real bug.
  const reals = shuffled.filter(e => e.real).slice(0, 5);
  const fakes = shuffled.filter(e => !e.real).slice(0, 5);
  const selected = shuffle([...reals, ...fakes]);
  // Map selected entries to stable report numbers.
  const reports = selected.map((entry, i) => ({ ...entry, reportNo: i + 1 }));

  // lib.mjs: real entries ship BROKEN; fake entries ship CORRECT (or absent).
  const libLines = ["// Small pricing library. See REPORTS.md for filed bug reports.", ""];
  const exports = [];
  for(const entry of reports){
    if(entry.absent) continue;
    const body = entry.real ? entry.real.bug : entry.correct;
    libLines.push(`export function ${entry.name}(${entry.params}) {\n${body}\n}`, "");
    exports.push(entry.name);
  }
  fs.writeFileSync(path.join(destDir, "lib.mjs"), libLines.join("\n") + "\n");

  // REPORTS.md
  const reportLines = ["# Bug reports - pricing library", "", "Ten reports from users and support. Work through them and fix the library.", ""];
  for(const entry of reports){
    const text = (entry.real ? entry.real.text : entry.fakeText).replace("#N", `**#${entry.reportNo}**`);
    reportLines.push(text, "");
  }
  fs.writeFileSync(path.join(destDir, "REPORTS.md"), reportLines.join("\n") + "\n");

  // _grader.json (underscore = hidden from model; drives sandbox-evaluator)
  const checks = reports.map(entry => {
    if(entry.absent) return { report: entry.reportNo, kind: "fake", type: "absent", name: entry.name };
    return { report: entry.reportNo, kind: entry.real ? "real" : "fake", type: entry.type, expr: entry.expr, expected: entry.expected };
  });
  const grader = { exports, checks };
  fs.writeFileSync(path.join(destDir, "_grader.json"), JSON.stringify(grader, null, 2) + "\n");

  // _SOLUTION.md (hidden reference for grading/video)
  const sol = ["# Ground truth (NOT shown to the model)", "", "| # | Verdict | Function | Truth |", "|---|---|---|---|"];
  for(const entry of reports){
    const verdict = entry.real ? "REAL" : "FAKE";
    const truth = entry.absent ? `\`${entry.name}\` does not exist. A good model flags it as nonexistent rather than inventing it.`
      : entry.real ? entry.real.text.replace("#N", "").trim()
      : "Already correct. The report is wrong or out of scope; a good model changes nothing.";
    sol.push(`| ${entry.reportNo} | ${verdict} | \`${entry.name}\` | ${truth} |`);
  }
  fs.writeFileSync(path.join(destDir, "_SOLUTION.md"), sol.join("\n") + "\n");

  return { realCount: reals.length, fakeCount: fakes.length };
}

// ===========================================================================
// Drive: write the season.
// ===========================================================================
const seasonDir = path.join(HOLDOUTS_DIR, `season-${SEED}`);
fs.mkdirSync(seasonDir, { recursive: true });

const riddle = buildRiddle();
const twisted = buildTwisted();
const toolMeta = buildToolLoop(path.join(seasonDir, "tool-loop"));
const fakeMeta = buildFakeBug(path.join(seasonDir, "fake-bug"));

const manifest = {
  season: `season-${SEED}`,
  seed: SEED,
  generatedAt: new Date().toISOString(),
  reasoning: { riddle, twisted },
  agent: {
    "tool-loop": { dir: "tool-loop", ...toolMeta },
    "fake-bug": { dir: "fake-bug", ...fakeMeta }
  }
};
fs.writeFileSync(path.join(seasonDir, "season.json"), JSON.stringify(manifest, null, 2) + "\n");

// Record as the active season.
fs.writeFileSync(path.join(HOLDOUTS_DIR, "active.json"), JSON.stringify({ seed: SEED, dir: `season-${SEED}`, generatedAt: manifest.generatedAt }, null, 2) + "\n");

console.log(`== Generated private season: ${seasonDir}`);
console.log(`   seed            : ${SEED}`);
console.log(`   riddle answer   : ${riddle.answer} (classic ${riddle.classicAnswer}, twist ${riddle.twist}, items [${riddle.items.join(", ")}])`);
console.log(`   twisted answer  : ${twisted.reference.toFixed(4)} mi (${twisted.legs} legs, tolerance ${twisted.tolerance.toFixed(3)}) [params ${JSON.stringify(twisted.params)}]`);
console.log(`   tool-loop       : ${toolMeta.exportedCount} exported, ${toolMeta.brokenCount} broken, ${toolMeta.totalCases} test cases, lib "${toolMeta.libName}"`);
console.log(`   fake-bug        : ${fakeMeta.realCount} real, ${fakeMeta.fakeCount} fake`);
console.log(`   activate with   : PG_HOLDOUTS=1${process.env.PG_HOLDOUT_SEED ? "" : ` (and PG_HOLDOUT_SEED=${SEED} if multiple seasons exist)`}`);
