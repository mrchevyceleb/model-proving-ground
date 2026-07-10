export function assert(cond, msg = "assert failed"){
  if(!cond) throw new Error(msg);
}
