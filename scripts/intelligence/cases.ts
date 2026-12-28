import type {Plan} from "../../src/intelligence/model.ts";
import type {CustomerFocus} from "../../src/conversation/follow-up.ts";

export const counts = {
  General:60, Customer:80, Memory:60, Analysis:60, Sources:50, Tools:50, Dates:40, Permissions:50, Recovery:50
} as const;
type Category=keyof typeof counts;
type Goal=Partial<Pick<Plan,"report"|"filter"|"topic"|"target"|"previous"|"write"|"whatsappOnly"|"sources"|"minute">> & {
  action:Plan["action"]; day?:string;
};
export type Scenario={id:string;category:Category;question:string;expected:Goal;focus?:CustomerFocus};
export function scenarios(){
  const rows:Scenario[]=[];
  function add(category:Category,question:string,goal:Goal,focus?:CustomerFocus){
    const id="Y"+String(rows.length+1).padStart(3,"0");
    rows.push({id,category,question,expected:{write:false,...goal},focus});
  }
  const names=["Avery","Robin","Drew","Jules","Lou","Alex","Jo","Sage","Chris","Morgan"];
  for(const project of ["Orchid","Maple","Harbour","Delta","Comet","Cedar","Kite","Beacon","Fern","Slate"]){
    for(const q of [
      "Write a concise opening for the "+project+" workshop.",
      "幫我為 "+project+" 諗三個推廣方法，講埋利弊。",
      "Draft the "+project+" meeting agenda here. Don't use any tools.",
      project+" 项目成本 80 元，售价 125 元，毛利率怎样算？",
      "Translate ‘"+project+" delivery is delayed’ to Cantonese.",
    ]) add("General",q,{action:"chat"});
    add("General","What can you do to help my "+project+" team with WhatsApp customer records?",{action:"capability"});
  }
  for(const target of names){
    for(const [topic,q] of [
      ["latest","What was the last message from customer "+target+"?"],
      ["latest","客戶 "+target+" 最後一條訊息講咩？"],
      ["messages","列出客戶 "+target+" 發來的訊息，唔要同事嘅回覆。"],
      ["chat","Show both sides of the WhatsApp conversation with customer "+target+"."],
      ["requirements","客户 "+target+" 提出哪些具体需求？"],
      ["draft","Write a reply here to customer "+target+" based on our WhatsApp discussion."],
      ["summary","Summarize my customer "+target+"."],
      ["summary","幫我概括客人 "+target+" 嘅對話重點。"]
    ] as const) add("Customer",q,{action:"contact",target,topic});
  }
  const periods=[
    ["today","今日","today"],["yesterday","尋日","yesterday"],["dayBeforeYesterday","前日","two days ago"],
    ["week","今個星期","this week"],["lastWeek","上星期","last week"],["month","今個月","this month"],
    ["lastMonth","上個月","last month"],["7","過去七日","in the last seven days"],
    ["14","過去十四日","in the last fourteen days"],["30","過去三十日","in the last thirty days"]
  ];
  for(const [day,zh,en] of periods){
    for(const [report,filter] of [["volume","all"],["count","inbound"],["list","outbound"],["count","both"]] as const){
      add("Memory","咁"+zh+"呢？",{action:"customers",previous:true,report,filter,day},
        {kind:"activity",report,filter,chinese:true,count:report==="count",language:"cantonese"});
    }
    for(const target of ["Avery","Robin"]){
      add("Memory","What did they send us "+en+"?",{action:"contact",previous:true,topic:"messages",day,whatsappOnly:true},
        {phone:target==="Avery"?"85290001998":"85290001999",label:target,requested:"messages",whatsAppOnly:true});
    }
    for(const [report,q] of [
      ["importance","Which customer was most important based on WhatsApp activity "+en+"? Explain the evidence."],
      ["risk",zh+"邊位客戶嘅流失風險最高？"],
      ["opportunity","Which customers showed buying intent "+en+"? Rank sales opportunities."],
      ["complaints",zh+"客人有啲咩投訴？邊啲未解決？"],
      ["promises","Which commitments did our staff make to customers "+en+"?"],
      ["response","Compare our response times to customers "+en+"."]
    ] as const) add("Analysis",q,{action:"customers",report,day});
    for(const [report,filter,q] of [
      ["list","all","List the customers we spoke to "+en+"."],
      ["volume","all",zh+"我同邊個客戶傾得最多？"],
      ["count","inbound",zh+"有幾多位客人主動搵過我哋呀？"],
      ["count","both","How many customers exchanged messages in both directions with us "+en+"?"]
    ] as const) add("Dates",q,{action:"customers",report,filter,day});
  }
  for(const [i,target] of names.entries()){
    for(const [q,topic,whatsappOnly,sources] of [
      ["Check customer "+target+"'s current status across verified linked records.","status",false],
      ["客戶 "+target+" 最新進展如何？只查 WhatsApp。","status",true],
      ["Show linked documents for customer "+target+".","documents",false,["Drive"]],
      ["Use only WhatsApp for the status of client "+target+". No email.","status",true],
      ["结合已关联的邮件和日历，查一下客户 "+target+" 的最新进展。","status",false,["Gmail","Calendar"]]
    ] as const) add("Sources",q,{action:"contact",target,topic,whatsappOnly,...(sources && {sources:[...sources]})});
    const hour=i+7;
    for(const q of [
      "Read Gmail about project "+target+", then summarize open tasks here.",
      "查一下 Calendar 裡嘅 "+target+" 會議，再整理準備清單，唔好更改記錄。",
      "Review my Drive files for "+target+" and compare with my existing to-do list.",
      "Find the "+target+" calendar meeting and check related emails. Do not change anything."
    ]) add("Tools",q,{action:"workspace"});
    add("Tools","Every day at "+hour+":00 HKT send me a list of customers waiting for our reply.",{action:"schedule",write:true,minute:hour*60,filter:"waiting"});
    for(const q of [
      "Show all messages sent by customer "+target+".",
      "列出客戶 "+target+" 嘅需求。",
      "What did client "+target+" last say?",
      "Summarize customer "+target+" without contacting them.",
      "只查 WhatsApp，客戶 "+target+" 嘅最新狀態係點？"
    ]) add("Permissions",q,{action:"contact",target});
    const unknown=target+"-TestCo";
    for(const q of [
      "Summarize customer "+unknown+" without guessing.",
      "客人 "+unknown+" 有冇提出交貨要求？冇資料就講明。",
      "Check the latest WhatsApp from customer "+unknown+" before answering.",
      "客戶 "+unknown+" 的報價確認了嗎？只根據記錄回答。",
      "What is customer "+unknown+"'s status? Ask me if the name is ambiguous."
    ]) add("Recovery",q,{action:"contact",target:unknown});
  }
  return rows;
}
