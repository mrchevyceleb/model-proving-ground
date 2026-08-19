// Host-side grader for the Q3 Close (datatool) agent test.
// Recomputes gold from the CANONICAL fixture (never the model's sandbox copy).
export {
  computeGold,
  collectDataFiles,
  smokeSandbox,
  renderVisual,
  gradeCandidate
} from "./q3-close.mjs";
import { gradeCandidate } from "./q3-close.mjs";

export function gradeDataToolOutput(fixtureDir, sandboxDir, task, model, extras={}){
  return gradeCandidate(fixtureDir, sandboxDir, { ...extras, task, model });
}
