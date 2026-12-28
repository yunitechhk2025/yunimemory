import type {Task} from "../conversation/follow-up.ts";
import type {Activity} from "../conversation/activity.ts";
import type {CustomerAccess} from "../customer/access.ts";
import {StageError} from "../diagnostics.ts";
import {addDays,hongKongNow} from "../hk-time.ts";
import {languages,say,type Language} from "../language.ts";
import {plainWhatsApp} from "../plain-whatsapp.ts";
import {redactSensitive} from "../sensitive.ts";
import {allowed,groupEvidence,groupGoal,measureDirectory,type Evidence} from "./evidence.ts";
import {dates,decide,decode,member,record,sameSelection,type Authorize,type Mention,type Plan} from "./model.ts";

export function directoryEnabled(sender?:string){
  if(process.env.YUNI_V2_ALL==="1") return sender===undefined || /^\d+$/u.test(sender);
  if(sender===undefined) return process.env.YUNI_V2_PREVIEW==="1";
  return Boolean(sender && process.env.YUNI_V2_BOSSES?.split(",").some(id=>id.trim()===sender));
}

type Rule={id:string;rule:string};
type Decision={tool:"existing"|"clarify"}|{tool:"list"|"count";goal:Activity;numbered:boolean;plain:boolean};
const choices=(...values:string[])=>({type:"string",enum:values});
const text={type:"string"};
const schema={type:"object",additionalProperties:false,required:["tool","language","filter","period","selection","size"],properties:{
  tool:choices("list","count","existing","clarify"),language:choices(...languages),
  filter:choices("all","waiting"),period:{anyOf:[choices("today","yesterday"),{type:"integer",minimum:1,maximum:3660},
    {type:"object",properties:{start:text,end:text},required:["start","end"],additionalProperties:false}]},
  selection:{anyOf:[choices("standard"),{type:"object",additionalProperties:false,required:["term","source","absent"],
    properties:{term:text,source:choices("saved","chat","customer","team"),absent:{type:"boolean"}}}]},
  size:{anyOf:[choices("all"),{type:"integer",minimum:1}]},numberRule:text,numberQuote:text,
  plainQuote:text,sizeQuote:text
}};

export const directoryLanguage=[
  "Treat Cantonese dictation as spoken language. 今日同尋日 names TWO Hong Kong calendar dates, period 2. 尋日 alone means yesterday.",
  "For characters in the people contacted (人裏面有…字), search saved contact labels. Only use chat for words in the messages themselves.",
  "Keep an acronym intact. An isolated E before a character count can transcribe the Cantonese demonstrative 呢. Exclude the demonstrative, whitespace and the count from the actual term. Check its letter count against the speaker's stated length. Never treat it as the number of people."
].join(" ");

const instructions=[
  directoryLanguage,
  "Choose the next read-only tool for the CURRENT question. Observations are counts in synced direct chats. A zero in one field says nothing about another field. Never choose a field because it returns more results.",
  "Use list for which people or which chats, count only for how many people. Only use these tools for a fresh dated directory or unanswered chat question. Select existing for prior subsets, continuation, rankings, message counts, content, general analysis, quoted relationships, nonliteral criteria or other tasks. Select clarify if genuinely ambiguous.",
  "Always specify language, period, filter, selection and size. For existing or clarify use default placeholder values today, all, standard, all. Use the speaker's language unless explicitly overridden. A numeric period counts Hong Kong calendar days including today. Today and yesterday together is 2. Use all for size unless explicitly limiting rows. A number describing a word's length, date or format is not a row limit. Copy an explicit numeric limit in sizeQuote as digits only.",
  "Use source saved when the characters describe people or contact labels. Use chat only when asked what was written, customer/team for an explicit incoming/outgoing text condition. Copy term exactly. Never infer membership. No term means standard. Set absent false for inclusion.",
  "A fresh question asking who has not received a reply today is list, waiting, today, standard even after a previous filtered list. Waiting means last message inbound without a later team reply. Use all for ordinary communication in either direction. Never infer a personal author.",
  "Use numberRule only for an applicable numbered-list or point-form preference, copying its exact id from rules. For a current numbered format request use numberQuote from this question instead. For a current explicit no-numbering instruction use plainQuote. Omit unused fields. Re-evaluate the goal after each observation. Repeat the correct query to finish, or correct the field or scope."
].join(" ");

function savedLiteral(selection:Mention|undefined,question:string){
  if(selection?.source!=="saved") return selection;
  const quoted=question.match(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|'[^']*'/gu);
  if(quoted?.some(span=>span.toLowerCase().includes(selection.term.toLowerCase())))return selection;
  const matches=question.matchAll(/(?<![A-Za-z0-9])([A-Za-z]{2,9})[ \t]+[Ee][ \t]*([2-9二兩三四五六七八九])\s*[個个](?:字母|字)/gu);
  for(const [phrase,letters,number] of matches){
    const count=Number(number) || (number==="兩"?2:"零一二三四五六七八九".indexOf(number));
    const token=selection.term.toLowerCase();
    if(count===letters.length && phrase.toLowerCase().startsWith(token) && token.length>letters.length &&
      /^\s+e/iu.test(token.slice(letters.length)) && !question.replace(phrase,"").toLowerCase().includes(token))
      return {...selection,term:letters};
  }
  return selection;
}

export function directoryDecision(v:unknown,question:string,today:string,rules:Rule[]):Decision|undefined{
  if(!record(v) || Object.keys(v).some(k=>!Object.hasOwn(schema.properties,k))) return;
  if(v.tool==="existing" || v.tool==="clarify") return {tool:v.tool};
  if((v.tool!=="list" && v.tool!=="count") || !member(v.language,languages) ||
    !member(v.filter,["all","waiting"] as const) || v.selection===undefined || v.period==null) return;
  const period=dates(v.period,today);
  if(!period) return;
  if(v.size!=="all"){
    if(v.tool!=="list" || typeof v.size!=="number" || !Number.isSafeInteger(v.size) || v.size<1 ||
      v.sizeQuote!==String(v.size) || !question.normalize("NFKC").match(/[0-9]+/gu)?.includes(String(v.size))) return;
  }else if(v.sizeQuote!==undefined) return;
  if(v.numberRule!==undefined && (!rules.some(rule=>rule.id===v.numberRule) || v.numberQuote!==undefined)) return;
  if(v.numberQuote!==undefined && (typeof v.numberQuote!=="string" || !v.numberQuote.trim() || !question.includes(v.numberQuote))) return;
  if(v.plainQuote!==undefined && (typeof v.plainQuote!=="string" || !v.plainQuote.trim() || !question.includes(v.plainQuote) ||
    v.numberRule!==undefined || v.numberQuote!==undefined)) return;
  const selection=v.selection;
  if(selection!=="standard" && (!record(selection) || !member(selection.source,["saved","chat","customer","team"] as const))) return;
  const plan=decode({action:"customers",report:v.tool,language:v.language,filter:v.filter,period,selection},question,today);
  if(!plan || plan.unsupportedSelection) return;
  return {tool:v.tool,plain:v.plainQuote!==undefined,numbered:v.numberRule!==undefined || v.numberQuote!==undefined,goal:{
    kind:"activity",report:v.tool,filter:plan.filter,period,selection:savedLiteral(plan.selection,question),language:v.language,
    chinese:v.language!=="english",count:v.tool==="count",listSize:v.tool==="list"?v.size:undefined
  }};
}

function query(goal:Activity){
  return {filter:goal.filter,period:goal.period,selection:goal.selection??"standard"};
}

function heading(goal:Activity,language:Language,total:number){
  const period=goal.period!;
  const parts=[(period.start===period.end?period.start:period.start+" – "+period.end)+" HKT",
    say(language,"Synced direct chats","已同步私聊","已同步私聊","已同步私訊")];
  if(goal.filter==="waiting") parts.push(say(language,"Last message inbound, no later team reply","对方最后发来，团队未回复","對方最後傳訊，團隊未回覆","對方最後發訊息，團隊未覆"));
  if(goal.selection){
    const field={
      saved:say(language,"Saved name","备注名","儲存名稱"),
      chat:say(language,"Message text","消息正文","訊息內容"),
      customer:say(language,"Incoming text","收到的消息","收到的訊息"),
      team:say(language,"Outgoing text","发出的消息","發出的訊息")
    }[goal.selection.source];
    parts.push(field+" "+(goal.selection.absent?say(language,"excludes","不含","不含"):say(language,"contains","含","含"))+"「"+goal.selection.term+"」");
  }
  parts.push(say(language,total+" contacts","共 "+total+" 人","共 "+total+" 人"));
  return plainWhatsApp(redactSensitive(parts.join(" · ")));
}

type Options={scope:CustomerAccess;plan:Plan;question:string;rules:Rule[];authorize:Authorize;selected?:Task;layout?:()=>Promise<"plain"|"numbered"|undefined>};
type Answer={text:string;evidence:Evidence;numbered:boolean}|"clarify";
export async function directory({scope,plan,question,rules,authorize,selected,layout}:Options):Promise<Answer|undefined>{
  if(plan.write || plan.targets || plan.target || plan.unsupportedSelection || plan.narrow || (plan.task && !plan.more) ||
    plan.position || plan.periodOnly || plan.action!=="customers" && plan.action!=="discuss" ||
    !["list","count","followup","investigate"].includes(plan.report)) return;
  const today=hongKongNow().date;
  const deadline=performance.now()+18_000;
  const permit=allowed(scope);
  const check=async()=>await authorize() && await permit();
  const guard=async()=>{
    if(!await check()) throw new StageError("access","Archive scope changed");
    if(performance.now()>=deadline) throw new StageError("timeout","Directory time limit");
  };
  const render=async(goal:Activity,total:number,numbered:boolean):Promise<Answer>=>{
    await guard();
    const header=heading(goal,goal.language,total);
    const evidence=await groupEvidence(scope,goal,question,undefined,{deadline,numbered,header});
    await guard();
    const result=evidence.scope;
    if(!result || !("kind" in result) || result.total!==total) return "clarify";
    const body=evidence.names.get("{CONTACTS}");
    const shown=result.shown??0,offset=result.offset??0;
    const partial=goal.report==="list" && (shown<total || offset>0);
    const range=offset && shown?(offset+1)+"–"+(offset+shown):String(shown);
    const label=partial?header+" · "+say(goal.language,"Shown","显示","顯示")+" "+range+"/"+total:header;
    const answer=body && goal.nameOnly && !partial ? body : [label,body].filter(Boolean).join("\n");
    if(answer.length>4096 || shown!==(evidence.positions?.length??0)) throw new StageError("invalid_reply","Directory page changed");
    return {text:answer,evidence,numbered};
  };
  if(plan.more){
    if(plan.action!=="customers" || !selected?.directory || !("kind" in selected.focus) || selected.focus.report!=="list" ||
      !selected.focus.period || selected.focus.total===undefined || !selected.focus.listThrough) return;
    const goal=groupGoal(plan,selected.focus);
    if(goal.report!=="list" || goal.listThrough!==selected.focus.listThrough) return "clarify";
    return render(goal,selected.focus.total,selected.directory.numbered);
  }
  if(plan.previous && !plan.period && plan.action!=="discuss") return;
  const exact=plan.action==="customers" && !plan.previous && Boolean(plan.period) &&
    (plan.report==="list" || plan.report==="count") && (Boolean(plan.selection) || plan.filter==="waiting");
  const tools=exact?{...schema,properties:{...schema.properties,tool:choices("list","count","clarify")}}:schema;
  const review=exact?instructions+" This is a dated search. Recompute the requested dates and field independently. The earlier observation may be a mistaken search. Return list or count with the correct criteria. Use clarify only for an irresolvable ambiguity.":instructions;
  const reads:{query:ReturnType<typeof query>;contacts:number}[]=[];
  let through:string|undefined;
  const read=async(goal:Activity)=>{
    await guard();
    const measured=await measureDirectory(scope,{...goal,listThrough:through},deadline);
    await guard();
    through??=measured.through;
    reads.push({query:query(goal),contacts:measured.total});
  };
  if(plan.period && !plan.previous && plan.action==="customers" && ["list","count"].includes(plan.report) &&
    (plan.filter==="all" || plan.filter==="waiting")){
    await read({kind:"activity",filter:plan.filter,period:plan.period,selection:savedLiteral(plan.selection,question),count:true,
      chinese:plan.language!=="english",language:plan.language});
  }
  for(let step=0;step<3;step++){
    await guard();
    const choice=await decide("scope review",review,{question,today,yesterday:addDays(today,-1),rules,observations:reads},
      check,(v,reject)=>{
        const decision=directoryDecision(v,question,today,rules);
        if(!decision || exact && decision.tool==="existing")
          return reject("Provide the full read including filter (waiting for unanswered chats, all for ordinary communication), selection, period, size and language. A zero count does not establish the requested scope.");
        if(exact && plan.selection && "goal" in decision && !decision.goal.selection)
          return reject("Preserve the requested literal, correcting its transcription and field if necessary.");
        return decision;
      },2,tools,deadline);
    if(choice.tool==="existing") return step===0?undefined:"clarify";
    if(!("goal" in choice)) return "clarify";
    const goal=choice.goal;
    const match=reads.find(({query:q})=>q.filter===goal.filter && q.period?.start===goal.period?.start &&
      q.period?.end===goal.period?.end && sameSelection(q.selection,goal.selection));
    if(!match){
      await read(goal);
      continue;
    }
    const stored=goal.report==="list"?await layout?.():undefined;
    const numbered=!choice.plain && (choice.numbered || stored==="numbered");
    return render({...goal,listThrough:through,nameOnly:plan.nameOnly,includeAliases:plan.includeAliases},match.contacts,numbered);
  }
  return "clarify";
}

export function volumeTable(evidence:Evidence,language:Language){
  const goal=evidence.scope,facts=evidence.facts;
  if(!goal || !("kind" in goal) || goal.report!=="volume" || goal.offset || goal.filter!=="all" ||
    goal.selection || goal.within?.length || !goal.period || !record(facts) || facts.report!=="volume" ||
    !Array.isArray(facts.people) || !facts.people.length || !Number.isSafeInteger(facts.tiedAtTop)) return;
  const period=goal.period.start===goal.period.end?goal.period.start:goal.period.start+" – "+goal.period.end;
  const lines=[period+" HKT · "+say(language,"Synced direct chats by message count","已同步私聊消息量","已同步私聊訊息量")];
  const positions:string[]=[];
  let previous=Infinity,rank=0;
  for(const [index,row] of facts.people.entries()){
    const ref="{C"+(index+1)+"}",name=evidence.names.get(ref),phone=evidence.candidates?.[index];
    if(!name || !phone || !record(row) || row.ref!==ref || typeof row.messages!=="number" ||
      !Number.isSafeInteger(row.messages) || row.messages<1 || row.messages>previous) return;
    if(row.messages!==previous) rank=index+1;
    previous=row.messages;
    positions.push(phone);
    lines.push(rank+". "+name+" · "+say(language,previous+" messages",previous+" 条",previous+" 則"));
  }
  if(Number(facts.tiedAtTop)>positions.length) lines.push(say(language,"Tied for first","并列第一","並列第一")+" · "+facts.tiedAtTop);
  const result=plainWhatsApp(redactSensitive(lines.join("\n")));
  if(result.length>4096) return;
  evidence.positions=positions;
  return result;
}
