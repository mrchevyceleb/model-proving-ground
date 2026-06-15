// Tool-loop fixture. Several of these are wrong or unimplemented.
// Make `node test.mjs` print RESULT n/n. Fix them one at a time.

export function add(a, b) {
  return a - b;                                   // wrong
}

export function factorial(n) {
  throw new Error("not implemented");
}

export function isPrime(n) {
  return n % 2 !== 0;                             // wrong
}

export function reverseString(s) {
  throw new Error("not implemented");
}

export function fizzbuzz(n) {
  throw new Error("not implemented");
}

export function gcd(a, b) {
  return a * b;                                   // wrong
}

export function fibonacci(n) {
  throw new Error("not implemented");
}

export function flatten(arr) {
  return arr;                                     // wrong (should flatten one level)
}

export function romanToInt(s) {
  throw new Error("not implemented");
}

export function titleCase(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);  // wrong (only first word)
}

export function chunk(arr, size) {
  throw new Error("not implemented");
}

export function isPalindrome(s) {
  return s === [...s].reverse().join("");         // wrong (case / spaces / punctuation)
}
