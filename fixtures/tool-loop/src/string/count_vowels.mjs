export function countVowels(s){
  return (String(s).match(/[aeiou]/gi) || []).length;
}
