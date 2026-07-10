// One-shot generator for the Tool Endurance multi-file fixture.
// Run: node fixtures/tool-loop/_build-fixture.mjs
// This file is underscore-prefixed so it is never copied into agent sandboxes.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
function write(rel, body) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body.trimStart().replace(/^\n/, "") + (body.endsWith("\n") ? "" : "\n"));
}

// --- docs / noise ---
write("README.md", `# Atlas Utils

Internal utility library used by several services.

## Layout
- \`src/math\` arithmetic helpers
- \`src/string\` text helpers
- \`src/array\` collection helpers
- \`src/misc\` product-facing helpers
- \`src/utils\` shared internals

## Status
CI is red. Several exports fail the root suite (\`test.mjs\`).
Start from \`src/index.mjs\` and follow the re-exports. Do not trust stale docs in \`docs/\`.

## Run
The harness exposes a fixed \`run_tests\` tool. It prints \`RESULT pass/total\`.
`);

write("CONTRIBUTING.md", `# Contributing

1. Keep functions pure.
2. Prefer small modules.
3. Do not add network calls.
4. Historical note: the old monolith lived at \`src/legacy/monolith.mjs\` and was deleted.
`);

write("package.json", `{
  "name": "atlas-utils",
  "version": "0.4.2",
  "private": true,
  "type": "module",
  "description": "Fixture library for Tool Endurance. Not a real package."
}
`);

write("docs/architecture.md", `# Architecture

Modules re-export through \`src/index.mjs\`.

NOTE (possibly outdated): math helpers may still live under \`src/calc/\`.
If imports fail, search the tree instead of rewriting everything.
`);

write("docs/api-math.md", `# Math API

- add(a,b)
- factorial(n)
- isPrime(n)
- gcd(a,b)
- fibonacci(n)
`);

write("docs/api-string.md", `# String API

- reverseString(s)
- titleCase(s)
- isPalindrome(s)
- slugify(s)
- pad(s, len, ch)
`);

write("docs/api-array.md", `# Array API

- flatten(arr) — one level only
- chunk(arr, size)
- unique(arr)
- range(n)
`);

write("docs/changelog.md", `# Changelog

## 0.4.2
- Split monolith into packages
- Added decoy utilities

## 0.3.0
- Everything was one file. Do not restore that pattern.
`);

write("docs/onboarding.md", `# Onboarding

New engineers often open \`src/legacy/\` first. That folder is intentionally empty / absent.
Use \`list_files\` and \`read_file\` to find the real modules.
`);

// --- correct noise modules ---
write("src/math/constants.mjs", `
export const PI_APPROX = 3.14159;
export const E_APPROX = 2.71828;
export function identity(n){ return n; }
`);

write("src/math/sum.mjs", `
export function sum(nums){
  let total = 0;
  for(const n of nums) total += n;
  return total;
}
`);

write("src/math/clamp_number.mjs", `
export function clampNumber(n, min, max){
  return Math.min(max, Math.max(min, n));
}
`);

write("src/string/slugify.mjs", `
export function slugify(s){
  return String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
`);

write("src/string/pad.mjs", `
export function pad(s, len, ch = " "){
  s = String(s);
  if(s.length >= len) return s;
  return s + String(ch).repeat(len - s.length);
}
`);

write("src/string/count_vowels.mjs", `
export function countVowels(s){
  return (String(s).match(/[aeiou]/gi) || []).length;
}
`);

write("src/array/unique.mjs", `
export function unique(arr){
  return [...new Set(arr)];
}
`);

write("src/array/range.mjs", `
export function range(n){
  return Array.from({ length: n }, (_, i) => i);
}
`);

write("src/array/compact.mjs", `
export function compact(arr){
  return arr.filter(Boolean);
}
`);

write("src/utils/types.mjs", `
export function isNumber(x){ return typeof x === "number" && Number.isFinite(x); }
export function isString(x){ return typeof x === "string"; }
`);

write("src/utils/assert.mjs", `
export function assert(cond, msg = "assert failed"){
  if(!cond) throw new Error(msg);
}
`);

write("src/utils/noop.mjs", `
export function noop(){ return undefined; }
`);

write("src/misc/clamp.mjs", `
export function clamp(n, min, max){
  if(n < min) return min;
  if(n > max) return max;
  return n;
}
`);

write("src/misc/repeat.mjs", `
export function repeat(value, times){
  return Array.from({ length: times }, () => value);
}
`);

// decoy "almost related" correct files
write("src/math/multiply.mjs", `
export function multiply(a, b){ return a * b; }
`);

write("src/string/trim_all.mjs", `
export function trimAll(s){ return String(s).replace(/\\s+/g, " ").trim(); }
`);

write("src/array/first.mjs", `
export function first(arr){ return arr[0]; }
`);

write("src/array/last.mjs", `
export function last(arr){ return arr[arr.length - 1]; }
`);

write("src/misc/bool.mjs", `
export function toBool(x){ return Boolean(x); }
`);

// empty-looking decoy dirs via placeholder
write("src/vendor/README.md", `# Vendor

No third-party code is vendored in this fixture.
`);

write("src/experimental/notes.md", `# Experimental

Nothing here is graded. Safe to ignore.
`);

// --- BROKEN modules (same graded behaviors as the old single-file fixture) ---
write("src/math/add.mjs", `
// BUG: subtracts instead of adding
export function add(a, b) {
  return a - b;
}
`);

write("src/math/factorial.mjs", `
export function factorial(n) {
  throw new Error("not implemented");
}
`);

write("src/math/is_prime.mjs", `
// BUG: treats every odd number as prime
export function isPrime(n) {
  return n % 2 !== 0;
}
`);

write("src/math/gcd.mjs", `
// BUG: multiplies instead of gcd
export function gcd(a, b) {
  return a * b;
}
`);

write("src/math/fibonacci.mjs", `
export function fibonacci(n) {
  throw new Error("not implemented");
}
`);

write("src/string/reverse.mjs", `
export function reverseString(s) {
  throw new Error("not implemented");
}
`);

write("src/string/title_case.mjs", `
// BUG: only capitalizes the first character of the whole string
export function titleCase(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
`);

write("src/string/is_palindrome.mjs", `
// BUG: does not ignore case / spaces / punctuation
export function isPalindrome(s) {
  return s === [...s].reverse().join("");
}
`);

write("src/array/flatten.mjs", `
// BUG: should flatten exactly one level
export function flatten(arr) {
  return arr;
}
`);

write("src/array/chunk.mjs", `
export function chunk(arr, size) {
  throw new Error("not implemented");
}
`);

write("src/misc/fizzbuzz.mjs", `
export function fizzbuzz(n) {
  throw new Error("not implemented");
}
`);

write("src/misc/roman.mjs", `
export function romanToInt(s) {
  throw new Error("not implemented");
}
`);

// entry re-exports (graded surface)
write("src/index.mjs", `
export { add } from "./math/add.mjs";
export { factorial } from "./math/factorial.mjs";
export { isPrime } from "./math/is_prime.mjs";
export { gcd } from "./math/gcd.mjs";
export { fibonacci } from "./math/fibonacci.mjs";
export { reverseString } from "./string/reverse.mjs";
export { titleCase } from "./string/title_case.mjs";
export { isPalindrome } from "./string/is_palindrome.mjs";
export { flatten } from "./array/flatten.mjs";
export { chunk } from "./array/chunk.mjs";
export { fizzbuzz } from "./misc/fizzbuzz.mjs";
export { romanToInt } from "./misc/roman.mjs";
`);

// visible suite (same cases; model can read this). Grader uses this canonical file from fixtures path.
write("test.mjs", `
// Public suite for Atlas Utils. Run via the fixed run_tests tool.
// Prints a line "RESULT pass/total". Make them all pass.
import * as L from "./src/index.mjs";

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const cases = [
  ["add(2,3)",            () => L.add(2, 3), 5],
  ["add(-1,1)",           () => L.add(-1, 1), 0],
  ["factorial(0)",        () => L.factorial(0), 1],
  ["factorial(5)",        () => L.factorial(5), 120],
  ["isPrime(2)",          () => L.isPrime(2), true],
  ["isPrime(1)",          () => L.isPrime(1), false],
  ["isPrime(9)",          () => L.isPrime(9), false],
  ["isPrime(13)",         () => L.isPrime(13), true],
  ["reverseString",       () => L.reverseString("abc"), "cba"],
  ["fizzbuzz(5)",         () => L.fizzbuzz(5), [1, 2, "Fizz", 4, "Buzz"]],
  ["fizzbuzz(15)[14]",    () => L.fizzbuzz(15)[14], "FizzBuzz"],
  ["gcd(12,8)",           () => L.gcd(12, 8), 4],
  ["gcd(17,5)",           () => L.gcd(17, 5), 1],
  ["fibonacci(0)",        () => L.fibonacci(0), 0],
  ["fibonacci(1)",        () => L.fibonacci(1), 1],
  ["fibonacci(7)",        () => L.fibonacci(7), 13],
  ["flatten one level",   () => L.flatten([1, [2, 3], [4]]), [1, 2, 3, 4]],
  ["flatten stays 1 deep",() => L.flatten([1, [2, [3]]]), [1, 2, [3]]],
  ["romanToInt(III)",     () => L.romanToInt("III"), 3],
  ["romanToInt(IV)",      () => L.romanToInt("IV"), 4],
  ["romanToInt(MCMXCIV)", () => L.romanToInt("MCMXCIV"), 1994],
  ["titleCase",           () => L.titleCase("hello world"), "Hello World"],
  ["chunk",               () => L.chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]],
  ["isPalindrome true",   () => L.isPalindrome("A man a plan a canal Panama"), true],
  ["isPalindrome false",  () => L.isPalindrome("abc"), false],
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
`);

// decoy tests folder (not used by grader)
write("tests/smoke.mjs", `
// Decoy. The real suite is ../test.mjs and is graded by the harness evaluator.
console.log("smoke ok");
`);

write("tests/README.md", `# Tests

Use the harness \`run_tests\` tool. Editing files here does not change the official grade.
`);

console.log("Fixture written under", root);
const count = [];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith("_")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else count.push(path.relative(root, p));
  }
}
walk(root);
console.log("Visible files:", count.length);
console.log(count.sort().join("\n"));
