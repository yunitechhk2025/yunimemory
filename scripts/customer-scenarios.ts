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
        name, "  "+name+"?  ", "what is info about "+name, "I mean "+name, "tell me about "+name,
        "Who is "+name+"?", "what do we know about "+name+"?", "show me "+name+"'s profile",
        "幫我查下 "+name+" 嘅資料", "我指的是"+name, "介绍一下"+name, name+"係邊個？"
      ];
      const status = [
        name+" status", "How's "+name+"?", "Any updates from "+name+"?", "Where do we stand with "+name+"?",
        name+" 最新狀態",name+"最近點呀？",name+"最近怎么样？", "跟进一下"+name+"的最新情况"
      ];
      const messages = [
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
