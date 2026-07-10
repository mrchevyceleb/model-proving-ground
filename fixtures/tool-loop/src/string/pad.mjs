export function pad(s, len, ch = " "){
  s = String(s);
  if(s.length >= len) return s;
  return s + String(ch).repeat(len - s.length);
}
