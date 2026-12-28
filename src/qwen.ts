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
