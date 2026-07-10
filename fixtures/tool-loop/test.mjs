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
