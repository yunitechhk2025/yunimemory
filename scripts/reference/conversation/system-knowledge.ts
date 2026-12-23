import {normalizeNumberAAlias} from "../../../src/number-a.ts";
import {say,type Language} from "../language.ts";

export const systemKnowledge =
  "Yuni is the assistant on the conversation line (Number B). Number A is the company's read-only WhatsApp Business customer archive, never a contact. "+
  "Use everyday names for both. Only eligible synced conversations are available within the caller's permissions. The customer wiki summarizes dated evidence, and reviewed business knowledge is separate from personal preferences. "+
  "A correction about the service is not a request to search or write. Acknowledge it briefly. Do not infer live connectivity, complete coverage, permissions or a successful change from conversation history. "+
  "Handle one-time instructions only for this task. If a correction is ambiguous, ask a short question before acting.";

export function systemIntent(input:string|null|undefined) {
  if(!input || /^\s*\//u.test(input)) return;
  const normalized=normalizeNumberAAlias(input.trim());
  if (!/(?:number[ _-]*[ab]|[號号][碼码]\s*[ab]|[ab]\s*[號号][碼码])(?![a-z0-9])/iu.test(normalized)) return;
  const text=normalized
    .replace(/^(?:(?:please )?remember(?: that)? |(?:[請请])?[記记]住[，, ]*)/iu,"")
    .replace(/(?<![a-z0-9])(?:number[ _-]*([ab])|[號号][碼码]\s*([ab])|([ab])\s*[號号][碼码])(?![a-z0-9])/giu,
      (_,a,b,c)=>"LINE"+(a??b??c).toUpperCase())
    .replace(/\s+/gu," ").replace(/[。！？.!?]+$/u,"");
  if(!/LINE[AB]/u.test(text)) return;
  if (/^(?:(?:please )?(?:tell me|can you explain|do you know|don['’]t you know|can you tell me) )?(?:what|who|how) LINE[AB] (?:is|works|means|is for|is used for)$/iu.test(text)
    || /^(?:你)?(?:知唔知|知道|認識|认识|識唔識|知不知道)\s*LINE[AB][嗎吗呀啊]?$/u.test(text)) return "definition";
  if (/^(?:(?:what(?:'s| is) (?:the )?status of |is )?LINE[AB](?: status| connected| online| syncing)?|LINE[AB]\s*(?:的|嘅)?(?:狀態|状态|連接了嗎|连接了吗|有冇連線))$/iu.test(text) && !/^LINE[AB]$/u.test(text)) return "status";
  if (/^(?:(?:what|who)(?: is| are|['’]s)|what do you mean by|what is the difference between|(?:explain|describe)|i (?:mean|meant)|how does) (?:the )?LINE[AB](?: (?:and|vs\.?) LINE[AB])?(?: work| mean| for| used for)?$/iu.test(text)
      || /^(?:請問|请问|我係講|我是[說说]|我指的是|你(?:唔知|知唔知|知道|不知[道]?|識唔識))?\s*LINE[AB](?:\s*[同和跟]\s*LINE[AB])?\s*(?:係|是|指|有)?(?:邊個|邊個號碼|咩|乜嘢|什么|誰|谁|什麼|咩分別|什么区别|用[嚟来]做咩|做什么)(?:[嗎吗呀啊呢])?$/u.test(text)
      || /^(?:我係講|我是[說说]|我指的是)\s*LINE[AB]$/u.test(text)) return "definition";
  if (/^(?:(?:你|你係咪|你是)?(?:唔知|知唔知|知道|不知道)?\s*LINE[AB]\s*(?:係邊個|係咩|是[谁誰]|是什[麼么])(?:[嗎吗])?[？?。，, ]+)?(?:其實|其实|我係講|我指的是|我[說说]的)?\s*LINE[AB]\s*(?:(?:就|唔|不)?[係是]|means\b|is\b|refers to\b)/iu.test(text)
      && /WhatsApp|客服|[對对][話话]|[號号][碼码]|客[戶户]|助手|assistant|customer|business (?:line|phone|account)|archive/iu.test(text)) return "correction";
}

export function explainSystem(intent:NonNullable<ReturnType<typeof systemIntent>>, lang:Language) {
  if(intent==="status") return say(lang,
    "I can explain how customer chats sync, but I can’t verify the live connection here.",
    "我可以说明客户对话如何同步，但无法在这里确认当前连接状态。",
    "我可以說明客戶對話如何同步，但無法在這裡確認目前的連線狀態。");
  const prefix=intent==="correction" ? say(lang,"Understood. ","明白了。","明白了。","明白。") : "";
  return prefix+say(lang,
    "The WhatsApp Business line is the source of customer conversations. The other line is for chatting with Yuni. I can use synced conversations within your permissions, but I can’t send messages from the customer service line.",
    "公司的 WhatsApp Business 客服号是客户对话的来源。另一个号码用于和 Yuni 沟通。我只能在你的权限范围内查阅已同步的对话，不能用客服号发消息。",
    "公司的 WhatsApp Business 客服號是客戶對話的來源。另一個號碼用於和 Yuni 溝通。我只能在你的權限範圍內查閱已同步的對話，不能用客服號發訊息。",
    "公司嘅 WhatsApp Business 客服號碼用嚟收集客戶對話，另一個號碼就係用嚟同 Yuni 傾偈。我只可以按你嘅權限查閱已同步嘅對話，唔可以用客服號碼發訊息。");
}

export function businessNote(input?:string|null) {
  if(!input) return;
  const match=/^(?:(?:please )?(?:remember (?:that )?|save (?:this )?business note[: ]+)|(?:[請请])?(?:[記记]住|[記记]低|保存[業业][務务][筆笔][記记])[，,:： ]*)((?:our (?:company|business) (?:is|does|offers|provides|sells|speciali[sz]es in|focuses on) |(?:我[哋們们]|本)公司(?:主要|[專专][門门])?(?:做|提供|[經经][營营]|[負负][責责]|[銷销]售|是|係))[\s\S]+)$/iu.exec(input.trim());
  return match?.[1];
}
