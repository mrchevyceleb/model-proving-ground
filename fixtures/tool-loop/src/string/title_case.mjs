// BUG: only capitalizes the first character of the whole string
export function titleCase(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
