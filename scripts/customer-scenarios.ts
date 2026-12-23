export const directory = [
  {saved:"Skyler Lau", names:["skyler","SKYLER LAU"], phone:"85290001211", marker:"WA_MARKER"},
  {saved:"陳小明",names:["陳小明"],phone:"85290001214",marker:"CHEN_MARKER"},
  {saved:"Robin Ma",names:["robin ma"],phone:"85290001215",marker:"MA_MARKER"},
  {saved:"Robin Yu",names:["Robin Yu"],phone:"85290001216",marker:"YU_MARKER"},
];

export function* customerScenarios() {
  for (const person of directory) {
    for (const name of person.names) {
      const overview = [
        ...overviewCases(name),
        name, "  "+name+"?  ", "what is info about "+name, "I mean "+name, "tell me about "+name,
        "Who is "+name+"?", "what do we know about "+name+"?", "show me "+name+"'s profile",
        "幫我查下 "+name+" 嘅資料", "我指的是"+name, "介绍一下"+name, name+"係邊個？"
      ];
      const status = [
        "My customer "+name+" status","Any updates on our client "+name+"?","我嘅客戶 "+name+" 最近點呀？",
        name+" status", "How's "+name+"?", "Any updates from "+name+"?", "Where do we stand with "+name+"?",
        name+" 最新狀態",name+"最近點呀？",name+"最近怎么样？", "跟进一下"+name+"的最新情况"
      ];
      const messages = [
        "What did my customer "+name+" say?", "Show me the last message from our client "+name,"我個客 "+name+"講咗咩？",
        "what did "+name+" send me recently", "What did "+name+" say?", "Latest messages from "+name,
        "Show me the last message from "+name, "What was "+name+"'s last message?",
        name+"最後一條訊息係咩？",name+"最后一条消息是什么？",name+"发了什么消息给我",name+"最近讲了什么？", name+"最近講咗咩？",name+"上次講咗咩？"
      ];
      for (const kind of ["overview","status","messages"] as const) {
        for (const text of ({overview,status,messages})[kind]) yield {person,kind,text};
      }
    }
  }
}

export function overviewCases(name:string) {
  const cases:string[]=[];
  for (const owner of ["my","our","the"]) {
    for (const role of ["customer","client"]) {
      const person=`${owner} ${role} ${name}`;
      cases.push(person,`Tell me about ${person}.`,`Who is ${person}?`,
        `Can you show me ${person}'s profile?`,`Information about ${person}`,
        `What do we know about ${person}?`,`What about ${person}?`,
        `WhatsApp: ${person}`,`I meant ${person}`,`${owner} ${role} named ${name}`);
    }
  }
  for (const label of ["我的客户","我们的客户","我的客戶","我哋嘅客戶","我個客","我嘅客"]) {
    const person=label+" "+name;
    cases.push(person,`幫我睇下${person}`,`介绍一下${person}`,`${person}嘅資料`,`${person}是谁？`);
  }
  return [...cases,`MY   CUSTOMER:   ${name}!`,`my client, ${name}`,`我嘅客人${name}`,
    `我的客户${name}`,`我指的是我的客户${name}`,`my customer ${name} on WhatsApp`];
}
