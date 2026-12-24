import { failure,safeTimings,timings,type Timing } from "../diagnostics.ts";
import { orchestrate } from "../intelligence/orchestrator.ts";
import { startFocus,takeFocus } from "../conversation/follow-up.ts";
import { executivePrompt } from "../executive.ts";
import express from "express";
import { config } from "../config.ts";
import { estimateMessageTokens, estimatePromptTokens } from "../context-budget.ts";
import { type ChatMessage } from "../llm.ts";
import { redactSensitive } from "../sensitive.ts";
import { requireXhr } from "./request.ts";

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
  const stages:Timing[]=[];
  try {
    const original=String(prompt.at(-1)!.content);
    const response=await timings.run(stages,()=>orchestrate(original,{focus:takeFocus(req.body.focus),history:prompt.slice(1,-1)}));
    const focus=response.evidence?.scope;
    res.json({text:original,private:response.private,focus:focus ? startFocus(focus):undefined,reply:response.text});
  } catch (err) {
    const last=safeTimings(stages).at(-1);
    const reason=last?.reason??failure(err);
    const stage=last?.reason ? last.stage : reason==="invalid_reply" ? "format" : undefined;
    const error=reason==="missing_model" ? "No enabled chat model. Check Settings → AI models." :
      reason==="access" ? "Access changed. Check your permissions and try again." :
      reason==="timeout" ? "The request timed out. Please retry." :
      reason==="provider" && last?.http===429 ? "The model is busy. Please retry shortly." :
      reason==="truncated" ? "The response was cut short. Please retry." :
      reason==="incomplete" ? "The model returned an incomplete response. Please retry." :
      reason==="rejected" ? "Yuni couldn’t verify the answer. Please retry." :
      "The request failed. Please retry.";
    console.warn("Admin chat failed", {stage,reason,http:last?.http,attempt:last?.attempt});
    res.status(503).json({error,stage,reason});
  }
});

agentChat.use(((err, _req, res, _next) => {
  res.status(err.status === 413 ? 413 : 400).json({error:"Invalid chat request. Start a new chat or shorten your message."});
}) satisfies express.ErrorRequestHandler);
