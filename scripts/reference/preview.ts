import {phrase} from "./conversation/compose.ts";
import {assistantIntent,explainAssistant,falseDenial} from "./conversation/assistant-intent.ts";
import {semanticCandidate} from "./conversation/planner.ts";
import {activityFollowUp} from "./conversation/activity.ts";
import {systemIntent,explainSystem,businessNote} from "./conversation/system-knowledge.ts";
import {writtenLanguage,oneTurn,say} from "./language.ts";
import { executivePrompt } from "./executive.ts";
import { startFocus,takeFocus,followUp,standaloneName } from "./conversation/follow-up.ts";
import { archiveByPhone, semanticLookup, customerLookup,continueCustomer,lookupStandalone } from "./conversation/archive.ts";
import { customerRequest, customerQuestion, privateRequest } from "./conversation/requirements.ts";
import { consoleReader, answerCustomerQuestion } from "./conversation/customer-chats.ts";
import { plainWhatsApp } from "../../src/plain-whatsapp.ts";
import express from "express";
import { config } from "../../src/config.ts";
import { estimateMessageTokens, estimatePromptTokens } from "../../src/context-budget.ts";
import { completeChat, type ChatMessage } from "../../src/llm.ts";
import { redactSensitive } from "../../src/sensitive.ts";
import { requireXhr } from "../../src/admin/request.ts";

export const agentChat = express.Router();

const maxLength = 4096;
const maxTurns = 8;
const consolePrompt = () => [
  executivePrompt(),
  "本輪是在 Yuni 管理控制台與同事直接對話。只根據本輪提供的文字和近期對話回答。可幫忙草擬回覆、整理資料和解答業務問題。",
  "可以唯讀查詢客戶對話，可用已儲存的姓名或唯一的名字。本輪沒有提供客戶紀錄，不代表查無資料或沒有權限。若未能確定客戶，簡短詢問姓名。不要要求特定句式或貼出私人對話，也不要描述內部處理流程。沒有即時日曆、郵件、雲端檔案或待辦清單。可以根據已提供的資料協助安排優先次序、準備會議和撰寫草稿。不能使用工具、發送訊息或更改設定。"
].join("\n");

function validText(value: unknown): value is string {
  return typeof value === "string" && value.length <= maxLength && !!value.trim();
}

function buildPrompt(body: unknown): ChatMessage[] | null {
  if (!body || typeof body !== "object" || !("text" in body) || !validText(body.text) ||
      ("focus" in body && (typeof body.focus !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(body.focus))) ||
      Object.keys(body).some(key => key !== "text" && key !== "history" && key !== "focus")) return null;
  const history = "history" in body ? body.history : [];
  if (!Array.isArray(history) || history.length > maxTurns || !history.every(turn =>
    turn && typeof turn === "object" && Object.keys(turn).length === 2 &&
    validText(turn.text) && validText(turn.reply))) return null;

  const system: ChatMessage = {role:"system", content:consolePrompt()};
  const text = redactSensitive(body.text.trim());
  if (!validText(text)) return null;
  const current: ChatMessage = {role:"user", content:text};
  const recent: ChatMessage[] = [];
  let remaining = Math.floor(config.agent.contextWindowTokens * 0.85) - estimatePromptTokens([system,current]);
  if (remaining < 0) return null;
  for (const turn of history.slice().reverse()) {
    if (assistantIntent(turn.text) || activityFollowUp(turn.text) || privateRequest(turn.text) || semanticCandidate(turn.text,true) || followUp(turn.text) || /^WhatsApp · (?:\d{4}-|All synced chats|全部已同步)/mu.test(turn.reply) || /^.{0,64} …\d{4} · HKT\n/u.test(turn.reply)) continue;
    const user: ChatMessage = {role:"user", content:redactSensitive(turn.text)};
    const assistant: ChatMessage = {role:"assistant", content:redactSensitive(turn.reply)};
    remaining -= estimateMessageTokens(user) + estimateMessageTokens(assistant);
    if (remaining < 0) break;
    recent.unshift(user,assistant);
  }
  return [system,...recent,current];
}

agentChat.post("/", (req,res,next) => {
  if (requireXhr(req,res)) next();
}, express.json({limit:(2 * maxTurns + 1) * maxLength * 6 + 1024}), async (req,res) => {
  const prompt = buildPrompt(req.body);
  if (!prompt) {
    res.status(400).json({error:"Check the chat history or shorten your message. The limit is 4,096 characters."});
    return;
  }
  try {
    const original=String(prompt.at(-1)!.content);
    const override=oneTurn(original);
    const text=override?.question ?? original;
    const lang=override?.lang ?? (writtenLanguage(text)==="simplified" ? "simplified" : undefined);
    const focus=takeFocus(req.body.focus);
    const personal=assistantIntent(text);
    const canRead=Boolean(config.linked && config.archiveId && config.agent.humanHistoryLimit>0);
    if(personal && !(personal==="retry" && focus && "kind" in focus)) {
      const language=lang ?? writtenLanguage(text);
      const fallback=explainAssistant(personal,language,canRead,true);
      const reply=personal==="rules" || personal==="uncertain" || !canRead ? fallback : await phrase(personal,language,async()=>true,fallback);
      res.json({text:original,private:true,reply});
      return;
    }
    if(businessNote(text)) {
      res.json({text:original,private:true,reply:say(writtenLanguage(text),"This preview is read-only. No business note was saved.","此预览只供查阅，未保存业务笔记。","此預覽只供查閱，未儲存業務筆記。")});
      return;
    }
    const intent=systemIntent(text);
    if (intent) {
      res.json({text:original,reply:explainSystem(intent,lang ?? writtenLanguage(text)),private:true});
      return;
    }
    const follow=followUp(text);
    const resume=follow && (req.body.focus || follow==="messages");
    const request = personal==="retry" && focus && "kind" in focus ? focus : (focus && "kind" in focus ? activityFollowUp(text,focus) : undefined) ?? customerRequest(text);
    const open = request ? undefined : customerQuestion(text);
    const name=!follow && !request && !open && config.linked && config.agent.humanHistoryLimit>0 ? standaloneName(text) : undefined;
    const standalone=name ? await lookupStandalone(consoleReader,name,focus,lang) : undefined;
    const semantic=!standalone && !resume && config.linked && config.agent.humanHistoryLimit>0
      ? await semanticLookup(consoleReader,text,focus,request,open,lang) : undefined;
    if (semantic || standalone || resume || request || open || privateRequest(text) || (!follow && semanticCandidate(text))) {
      if (!config.linked || !(config.agent.humanHistoryLimit>0)) {
        res.status(409).json({error:"Customer search is disabled."});
        return;
      }
      const chinese = lang ? lang!=="english" : Boolean(request?.chinese ?? open?.chinese);
      const lookup = semantic ?? standalone ?? (resume ? await continueCustomer(consoleReader,text,focus,lang) : request || open ? await customerLookup(consoleReader,request,open,chinese,undefined,undefined,lang)
        : await archiveByPhone(consoleReader,text,lang));
      let reply = typeof lookup==="string" ? lookup : lookup.text;
      if (typeof lookup!=="string" && lookup.analysis) {
        try {
          reply += (await answerCustomerQuestion(lookup.analysis,lang)).text;
        } catch (error) {
          if (!lookup.analysis.fallback) throw error;
          reply += lookup.analysis.fallback;
        }
        if (!await lookup.analysis.authorize()) throw new Error("Customer access changed");
      }
      const context=typeof lookup!=="string" && (lookup.customer ?? lookup.clarification ?? lookup.activity);
      const next=context ? startFocus(context) : undefined;
      res.json({text:original,focus:next,reply:redactSensitive(plainWhatsApp(reply)).slice(0,maxLength),private:true});
      return;
    }
    const result = await completeChat(prompt, undefined, undefined, undefined, {});
    res.json({text:prompt.at(-1)!.content, reply:redactSensitive(plainWhatsApp(canRead && falseDenial(result.text)?explainAssistant("access",lang ?? writtenLanguage(text),true):result.text)).slice(0,maxLength)});
  } catch {
    res.status(503).json({error:"Yuni couldn’t reply. Check Settings → AI models or try again."});
  }
});

agentChat.use(((err, _req, res, _next) => {
  res.status(err.status === 413 ? 413 : 400).json({error:"Invalid chat request. Start a new chat or shorten your message."});
}) satisfies express.ErrorRequestHandler);
