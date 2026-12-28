import {AsyncLocalStorage} from "node:async_hooks";

export function textProvider(env:NodeJS.ProcessEnv){
  const mode=env.YUNI_TEXT_PROVIDER;
  if(!mode || mode==="gemini") return;
  const baseUrl=env.YUNI_QWEN_BASE_URL?.trim().replace(/\/$/u,"")??"";
  const apiKey=env.YUNI_QWEN_KEY?.trim()??"";
  if(mode!=="qwen-plus" || env.YUNI_FLASH_LITE_ONLY!=="true" || env.YUNI_V2_ALL!=="1" ||
    !/^https:\/\/(?:dashscope-intl\.aliyuncs\.com|[a-z0-9-]+\.ap-southeast-1\.maas\.aliyuncs\.com)\/compatible-mode\/v1$/u.test(baseUrl) ||
    !/^[a-zA-Z0-9._:=-]{16,512}$/u.test(apiKey) || /^(?:AIza|AQ\.|gh[pousr]_|sk-proj-|github_|sk-ant-|ya29\.)/u.test(apiKey) ||
    apiKey===env.YUNI_GEMINI_KEY?.trim()) throw Error("Invalid locked text provider configuration");
  return Object.freeze({model:mode,apiKey,baseUrl,transport:"compat",priority:0,source:"env",provider:"qwen"} as const);
}

export const textTurn=new AsyncLocalStorage<boolean>();
export const qwen=textProvider(process.env);

export function structuredInstruction(schema:object) {
  const keys="properties" in schema && schema.properties && typeof schema.properties==="object" ? Object.keys(schema.properties) : [];
  const instructions=["Return only a JSON object conforming to this schema. Omit unused optional properties.",JSON.stringify(schema)];
  if(keys.includes("action") && keys.includes("selection")) instructions.push(
    "Final field check before returning your JSON:",
    "For a fresh saved-label list set action=customers, topic=question, report=list, filter=all, period to the requested dates, listSize=all when requested. Omit target, task, quote and draft.",
    'For a literal selection return exactly {"term":"<exact substring>","source":"saved","absent":false} for label inclusion. Replace the placeholder with the actual letters only. For exclusion set absent true. Preserve letter count. Never join separate tokens to invent a term.',
    "For remember, write and quote are mandatory. If the speaker explicitly instructs a lasting preference in this very message, output write=true, previous=false and quote equal to the entire current question verbatim including formatting details. Reference to an earlier bad answer is not a previous rule. Set selection=standard, period=all, listSize=unspecified. Do not write for a question, example, hypothetical or forwarded message.",
    "Fill language and all required fields. For a new task in a follow-up set periodOnly=false."
  );
  if(keys.includes("listLayout"))instructions.push("For an approved list format include the exact formatQuote in the proposed rule. Never approve a preference inferred only from past conversation.");
  return instructions.join("\n");
}

export function incompleteDecision(value:unknown){
  if(!value || typeof value!=="object" || !("action" in value)) return;
  if(value.action==="remember" && (!("write" in value) || typeof value.write!=="boolean"))
    return "For remember explicitly decide write. Copy the entire current instruction as quote for a direct durable preference. If unsupported, clarify without writing.";
  if(value.action==="customers" && "selection" in value && value.selection && typeof value.selection==="object" &&
    (!("absent" in value.selection) || typeof value.selection.absent!=="boolean"))
    return "Literal selection requires exactly term, source and boolean absent. For inclusion use absent false.";
}
