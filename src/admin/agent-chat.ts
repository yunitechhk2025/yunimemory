import {adminVideoStatus,parseUpload,readVisual,readVoice,UploadError,uploadLimit} from "./chat-media.ts";
import { failure,safeTimings,timings,type Timing } from "../diagnostics.ts";
import { orchestrate } from "../intelligence/orchestrator.ts";
import {previewTurn} from "./preview-memory.ts";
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

type Turn = {text:string; focus?:string; history?:{text:string;reply:string}[]};
function validTurn(body:unknown): body is Turn {
  if (!body || typeof body !== "object" || !("text" in body) || typeof body.text!=="string" || body.text.length>maxLength ||
      ("focus" in body && (typeof body.focus !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(body.focus))) ||
      Object.keys(body).some(key => key !== "text" && key !== "history" && key !== "focus")) return false;
  const history = "history" in body ? body.history : [];
  if (!Array.isArray(history) || history.length > maxTurns || !history.every(turn =>
    turn && typeof turn === "object" && Object.keys(turn).length === 2 &&
    validText(turn.text) && validText(turn.reply))) return false;
  return true;
}

function buildPrompt(body:Turn): ChatMessage[] | null {
  const history=body.history??[];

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

agentChat.get("/video",async (_req,res)=>{
  res.json({mode:await adminVideoStatus()});
});

const guard:express.RequestHandler = (req,res,next) => {
  if (requireXhr(req,res)) next();
};
const handle:express.RequestHandler = async (req,res) => {
  const stages:Timing[]=[];
  let retryFocus:string|undefined;
  try {
    const upload = req.route.path === "/media" ? await parseUpload(req.body,req.get("content-type")??"") : undefined;
    const body:unknown=upload ? upload.turn : req.body;
    if (!validTurn(body)) throw new UploadError("Check the chat history or shorten your message. The limit is 4,096 characters.");
    let text=redactSensitive(body.text.trim());
    if (upload) {
      const {file}=upload;
      if (file.kind!=="voice") {
        res.json(await timings.run(stages,()=>readVisual(file,text,req.get("X-Yuni-Video-Key")==="reuse-once")));
        return;
      }
      const transcript=await timings.run(stages,()=>readVoice(file));
      text=[text,transcript].filter(Boolean).join("\n");
    }
    const prompt=buildPrompt({...body,text});
    if (!prompt) throw new UploadError("Use a shorter message or recording. Text and transcript together must fit 4,096 characters.");
    const original=String(prompt.at(-1)!.content);
    const history=prompt.slice(1,-1);
    const baseline=history.flatMap((message,i)=>message.role==="user"?
      [{question:String(message.content),answer:String(history[i+1].content),private:false,status:"answered" as const}]:[]);
    const {result,focus}=await timings.run(stages,()=>previewTurn(body.focus,original,
      thread=>orchestrate(original,{thread,history}),baseline,token=>{retryFocus=token}));
    res.json({text:original,private:result.private,focus,reply:result.text});
  } catch (err) {
    if (err instanceof UploadError) {
      res.status(err.status).json({error:err.message});
      return;
    }
    const last=safeTimings(stages).at(-1);
    const reason=last?.reason??failure(err);
    const stage=last?.reason ? last.stage : reason==="invalid_reply" ? "format" : undefined;
    const error=reason==="unavailable" ? "Check Settings → Voice transcription." :
      reason==="missing_model" ? "No enabled chat model. Check Settings → AI models." :
      reason==="access" ? "Access changed. Check your permissions and try again." :
      reason==="timeout" ? "The request timed out. Please retry." :
      reason==="provider" && last?.http===429 ? "The model is busy. Please retry shortly." :
      reason==="truncated" ? "The response was cut short. Please retry." :
      reason==="incomplete" ? "The model returned an incomplete response. Please retry." :
      reason==="rejected" ? "Yuni couldn’t verify the answer. Please retry." :
      "The request failed. Please retry.";
    console.warn("Admin chat failed", {stage,reason,http:last?.http,attempt:last?.attempt});
    res.status(503).json({error,stage,reason,focus:retryFocus});
  }
};

agentChat.post("/",guard,express.json({limit:(2 * maxTurns + 1) * maxLength * 6 + 1024}),handle);
agentChat.post("/media",guard,express.raw({type:"multipart/form-data",limit:uploadLimit,inflate:false}),handle);

agentChat.use(((err, _req, res, _next) => {
  if (err.status===413) res.status(413).json({error:"Request too large. Use a smaller file or shorter message."});
  else res.status(400).json({error:"Invalid chat request. Start a new chat or shorten your message."});
}) satisfies express.ErrorRequestHandler);
