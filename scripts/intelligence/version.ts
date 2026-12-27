import {readFile} from "node:fs/promises";
import {createHash} from "node:crypto";

export async function evaluationVersion(){
  const hash=createHash("sha256");
  for(const file of ["src/intelligence/model.ts","src/intelligence/orchestrator.ts","src/intelligence/evidence.ts",
    "src/intelligence/turn-memory.ts","src/conversation/follow-up.ts","src/admin/preview-memory.ts","src/llm.ts","scripts/intelligence/cases.ts","scripts/intelligence/score.ts"]) hash.update(await readFile(file));
  return "Local evaluation "+hash.digest("hex").slice(0,10);
}
