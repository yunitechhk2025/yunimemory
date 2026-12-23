const english = [
  ["all","Who did I talk to","Who did we chat with","Which customers did we speak to","Who did I communicate with"],
  ["inbound","Who messaged me","Which customers contacted us","Who texted us","Who contacted me"],
  ["outbound","Who did I contact","Which customers did we message","Who did we text","Who did I message"],
  ["waiting","Who is waiting for a reply","Which customers haven't received a reply","Which customers need a reply","Who needs a reply"],
  ["new","Show me new customers","List new clients","Which customers are new","Show new clients"]
] as const;
const chinese = [
  ["all","我跟谁沟通","我同邊個傾過","我跟誰聊天","我和哪些客户聊过"],
  ["inbound","谁联系了我","邊個搵過我","哪些客户给我发消息","哪些客戶聯絡了我們"],
  ["outbound","我主动联系了谁","我聯絡咗邊個","我哋搵過邊個","我们联系了哪些客户"],
  ["waiting","我还没回复哪些客户","邊啲客未覆","哪些客户在等回复","哪些客戶等緊回覆"],
  ["new","有哪些新客户","有邊啲新客","有哪些新客戶","有哪几个新客户"]
] as const;

export const voiceQuestions = [
  "我都跟哪些客户交流过？",
  "昨天我跟谁对话过通过 WhatsApp Business？",
  "who did I chat with yesterday?"
];

export function* activityScenarios() {
  for(const [label,date] of [["","all"],["今天","today"],["昨天","yesterday"]]) {
    for(const text of ["谁的消息我还没回过","我还没回过谁的信息","我还没有回复哪些客户的消息","邊個嘅訊息我仲未覆","我没回过谁信息"])
      yield {text:label+text+"？",filter:"waiting",date,count:false};
  }
  for(const [i,text] of voiceQuestions.entries()) {
    yield {text,filter:"all",date:i===0?"all":"yesterday",count:false};
  }
  yield {text:"我在 WhatsApp 上周跟谁沟通过？",filter:"all",date:"last week",count:false};
  yield {text:"WhatsApp Business 上个月我跟哪些客户聊过？",filter:"all",date:"last month",count:false};
  for(const [when,date] of [["","all"],["今天","today"],["昨天","yesterday"],["这周","this week"]]) {
    for(const action of ["聊过天","有过交流","沟通过","进行过对话"]) {
      yield {text:"我"+when+"跟哪些客户"+action+"，一共多少位？",filter:"all",date,count:true};
      for(const channel of ["通过 WhatsApp Business","在WhatsApp上","用 Whats App 商业版"]) {
        for(const text of [
          when+(when?"，我":"我")+channel+"都跟哪些客户"+action+"？",
          "我"+when+"和谁"+action+"，"+channel+"？",
          channel+"，"+when+"都有哪些客户跟我"+action+"？"
        ]) {
          yield {text,filter:"all",date,count:false};
        }
      }
    }
  }
  for(const text of ["昨天和我有过交流的客户有哪些？","我昨天都跟谁聊过？","昨天通过 WhatsApp Business 和哪些客户有过沟通？",
    "昨天我跟谁对话过，透过 WhatsApp Business？","昨天我有跟哪几位客户聊过天？","昨天我跟谁聊过天？",
    "尋日我喺 WhatsApp Business 同邊啲客傾過偈？","昨天我透過 WhatsApp Business 跟哪些客戶交流過？",
    "Who did I chat with yesterday on WhatsApp Business?"]) {
    yield {text,filter:"all",date:"yesterday",count:false};
  }
  for(const text of ["how many custom do i have","How many customers do I have?","我有幾多個客？","我的客户有多少个？"]) {
    yield {text,filter:"all",date:"all",count:true};
  }
  for(const text of ["我今天 WhatsApp 跟谁沟通？","我今日WhatsApp同邊個傾過？","Who did I chat with on WhatsApp today?"]) {
    yield {text,filter:"all",date:"today",count:false};
  }
  yield {text:"今日邊個 WhatsApp 我？",filter:"inbound",date:"today",count:false};
  yield {text:"今个月有几个新客户？",filter:"new",date:"this month",count:true};
  for(const [filter,...phrases] of english) for(const phrase of phrases) {
    const forms=/^(?:Show|List)/u.test(phrase)?["","Please ","Can you "]:["","Please tell me ","Can you tell me "];
    for(const prefix of forms) for(const source of [""," on WhatsApp"," via WhatsApp"]) {
      for(const date of ["today","yesterday","this week","last week","this month","last month"]) {
        yield {text:prefix+(prefix?phrase[0].toLowerCase()+phrase.slice(1):phrase)+source+" "+date+"?",filter,date,count:false};
      }
    }
  }
  for(const [filter,...phrases] of chinese) for(const phrase of phrases) {
    const hk=/邊|哋|搵|嘅|咗|緊|係|誰|聯|戶/u.test(phrase);
    for(const prefix of hk?["","請問","幫我睇下"]:["","请问","帮我看看"]) for(const source of [""," WhatsApp ","WhatsApp"]) {
      for(const [period,date] of [["今天","today"],["今日","today"],["昨天","yesterday"],["尋日","yesterday"],["这周","this week"],["上星期","last week"],["今个月","this month"],["上個月","last month"]]) {
        yield {text:prefix+period+source+phrase+"？",filter,date,count:false};
      }
    }
  }
}
