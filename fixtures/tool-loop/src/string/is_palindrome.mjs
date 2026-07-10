// BUG: does not ignore case / spaces / punctuation
export function isPalindrome(s) {
  return s === [...s].reverse().join("");
}
