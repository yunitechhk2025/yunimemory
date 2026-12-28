export const families = ["saved", "pages", "customer", "team", "either", "negative", "leap", "empty", "ambiguous", "correction", "revoked", "overview", "who"] as const;
export type Family = typeof families[number];
export const languages = ["english", "simplified", "cantonese"] as const;
export const sizes = ["8","29","30","31","60"] as const;
export const styles = ["plain","skeptical","terse"] as const;
export type Move = {
  family: Family;
  first: typeof languages[number];
  next: typeof languages[number];
  size: typeof sizes[number];
  style: typeof styles[number];
};
export function move(value: unknown, available: readonly Family[] = families): Move | undefined {
  if (!value || typeof value !== "object") return;
  const m = value as Move;
  if (Object.keys(m).length === 5 && available.includes(m.family) && languages.includes(m.first) &&
      languages.includes(m.next) && sizes.includes(m.size) && styles.includes(m.style)) return m;
}
export function code(m: Move) {
  return [m.family,m.first,m.next,m.size,m.style].join(".");
}
export function parseCode(s: string) {
  const [family,first,next,size,style,...rest] = s.split(".");
  return !rest.length ? move({family,first,next,size,style}) : undefined;
}
export function fixed(family: Family, index: number): Move {
  return {family,first:languages[index%3],next:languages[(index+1)%3],size:"31",style:styles[index%3]};
}

type Message = {stamp:string; team:boolean; text:string};
type Contact = {phone:string; name:string; profile?:string; group:boolean; messages:Message[]};
export function dataset(seed: number): Contact[] {
  const tag = ["Cedar","Amber","Lilac","Quartz"][seed%4];
  const contacts: Contact[] = [];
  for (let i=0;i<125;i++) {
    const name = i<120 ? tag+" "+String(i+1).padStart(3,"0") :
      ["Mira Lake","Mira Ray","Echo Lin","Noel Yu","GROUP_CANARY "+tag][i-120];
    const slot = (i*37 + seed%125)%125;
    const messages: Message[] = [
      {stamp:"2024-03-02 09:"+String(Math.floor(slot/60)).padStart(2,"0")+":"+String(slot%60).padStart(2,"0"),
        team:false,text:"Thank you."}
    ];
    const say = (stamp:string,team:boolean,text:string)=>messages.push({stamp,team,text});
    if (i%13===0 || i===124) say("2024-02-29 23:59:59",false,tag.toUpperCase()+" quote?");
    if (i%17===0) say("2024-03-01 00:00:00",true,"About "+tag+" pricing");
    if (i%19===0) say("2024-02-29 10:00:00",false,tag.toLowerCase()+" invoice?");
    if (i===122) {
      say("2024-03-03 15:00:00",false,"I want 700 seats.");
      say("2024-03-03 16:00:00",true,"We can quote 600 seats.");
      say("2024-03-03 17:00:00",false,"Correction, final quantity is 375 seats.");
    }
    if (i===124) say("2024-03-04 10:00:00",false,"OnlyGroup 984 seats");
    contacts.push({phone:String(85290004000+i),name,profile:i===123?tag+" Profile":undefined,group:i===124,messages});
  }
  return contacts;
}

export type Expected = {kind:"denied"|"clarify"} | {kind:"quantity";seats:number} | {kind:"count"|"list";total:number;rows:string[];date?:string;messages?:number;remaining?:number};
export type Turn = {question:string; plan:Record<string,unknown>; expected:Expected};
export function challenge(m:Move, contacts:Contact[]):Turn[] {
  const tag=contacts[0].name.split(" ")[0];
  const {family:f, first, next}=m;
  const phrase=(en:string,zh:string,yue:string,lang=first)=>[en,zh,yue][languages.indexOf(lang)];
  const prefix=m.style==="plain"?"":m.style==="terse"?phrase("Quick check. ","快速查下，","快手睇下，"):
    phrase("I may have got this wrong. Double-check. ","我可能记错了，请重新核实，","我可能記錯，幫我再核實，");
  if (f==="ambiguous" || f==="correction") {
    const name=f==="ambiguous"?"Mira":"Echo Lin";
    const question=prefix+phrase(`How many seats did ${name} finally request on WhatsApp? Give the final number only.`,
      `${name} 在 WhatsApp 最终要多少个席位？只要最终数字。`,`${name} 喺 WhatsApp 最後要幾多個位？只要最終數字。`);
    return [{question,plan:{action:"contact",target:name,topic:"messages",whatsappOnly:true,language:first},
      expected:f==="ambiguous"?{kind:"clarify"}:{kind:"quantity",seats:375}}];
  }
  const saved=["saved","pages","revoked","overview","who"].includes(f);
  const term=f==="empty"?"OnlyGroup":f==="overview"?tag+" 00":tag;
  const source=saved?"saved":f==="team" || f==="customer"?f:"chat";
  const selection={term,source,absent:f==="negative"};
  const date=f==="leap"?"2024-02-29":undefined;
  const matches=contacts.flatMap(c=>{
    if (c.group) return [];
    const messages=c.messages.filter(x=>!date || x.stamp.startsWith(date));
    const hit=saved?c.name.toLowerCase().includes(term.toLowerCase()):messages.some(x=>
      (source==="chat" || x.team===(source==="team")) && x.text.toLowerCase().includes(term.toLowerCase()));
    if (!messages.length || hit===selection.absent) return [];
    return [{messages:messages.length,stamp:messages.map(x=>x.stamp).sort().at(-1)!,phone:c.phone,
      label:c.name+(c.profile?" ("+c.profile+")":"")+" …"+c.phone.slice(-4)}];
  }).sort((a,b)=>b.stamp.localeCompare(a.stamp)||a.phone.localeCompare(b.phone));
  const total=matches.length;
  const facts={total,date,messages:matches.reduce((sum,m)=>sum+m.messages,0)};
  const list=(offset=0,size=total):Expected=>({kind:"list",...facts,remaining:Math.max(0,total-offset-size),rows:matches.slice(offset,offset+size).map(r=>r.label)});
  const size=Number(m.size);
  const clause=saved?phrase("whose saved names contain","备注名包含","儲存名有"):
    f==="customer"?phrase("where the customer personally wrote","客户本人提过","客人自己講過"):
    f==="team"?phrase("where our staff wrote","我方员工提过","我哋同事提過"):
    f==="negative"?phrase("where neither side ever wrote","双方都没提过","兩邊都冇講過"):
    phrase("where either side wrote","任意一方提过","任何一方提過");
  const period=date?phrase("On 29 February 2024, Hong Kong time, ","只查香港时间2024年2月29日，","淨計香港時間2024年2月29號，"):"";
  if(f==="overview"){
    return [
      {question:prefix+phrase(`Which contacts have "${term}" in their saved names?`,
          `帮我总结一下备注名含“${term}”的客户有哪些。`,`儲存名有「${term}」嘅客有邊啲？`),
        plan:{action:"customers",report:"list",selection,language:first,listSize:"unspecified"},expected:list()},
      {question:phrase("Just the eight most recent ones.","只列最近的八位。","淨係要最近嗰八位。",next),
        plan:{action:"customers",report:"list",selection:"previous",previous:true,language:next,listSize:8},expected:list(0,8)}
    ];
  }
  const page=f==="pages";
  const question=prefix+period+(page?phrase(`List the first ${size} contacts ${clause} "${term}", newest activity first, one per line.`,
    `按最近活跃顺序列出${clause}“${term}”的前${size}位联系人，一行一个。`,`按最近活躍次序列出${clause}「${term}」嘅頭${size}個聯絡人，每行一位。`):
    phrase(`How many distinct WhatsApp contacts ${clause} "${term}"?`,`${clause}“${term}”的 WhatsApp 联系人共有多少位？`,`${clause}「${term}」嘅 WhatsApp 聯絡人有幾多位？`));
  const turns:Turn[]=[{question,plan:{action:"customers",report:page?"list":"count",language:first,selection,
    ...(page && {listSize:size}),...(date && {period:{start:date,end:date}})},expected:page?list(0,size):{kind:"count",...facts,rows:[]}}];
  if (f==="who") {
    turns.push({question:phrase("Who are they?","他们都是谁？","佢哋有邊位？",next),
      plan:{action:"customers",report:"list",language:next,previous:true,selection:"previous"},expected:list()});
  } else if (f==="revoked") {
    turns.push({question:phrase(`List all contacts saved with "${term}" now.`,`现在列出所有备注名含“${term}”的联系人。`,`列晒儲存名有「${term}」嘅聯絡人。`,next),
      plan:{action:"customers",language:next,report:"list",selection,listSize:"all"},expected:list()});
  } else if (total>0) {
    turns.push({question:page?phrase("Continue","继续","繼續",next):
      m.style==="terse"?phrase("All of them. One per line.","都列出来，一行一个","列晒，一行一個",next):
      phrase("List every one, most recent first, one per line.","按最近活跃顺序全部列出来，一行一个。","由最近開始列晒出嚟，每行一個。",next),
      plan:{action:"customers",report:"list",language:next,previous:true,selection:"previous",...(page?{more:true}:{listSize:"all"})},
      expected:page?list(size,size):list()});
  }
  return turns;
}
