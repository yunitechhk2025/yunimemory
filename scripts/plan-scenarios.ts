export function* planScenarios(){
  for(const [label,date] of [["昨天","yesterday"],["今天","today"],["上周","last week"]]){
    for(const [filter,phrase] of [
      ["inbound","咱们的生意号上都有哪些人找过来"],
      ["outbound","咱们主动敲过几个客户"],
      ["waiting","哪些客户的消息还搁着没回"],
      ["all","咱们的 WhatsApp 都有谁冒过泡"],
    ]){
      for(const prefix of ["","替我瞧瞧，","麻烦告诉我，"]){
        yield {text:prefix+label+phrase+"？",date,when:label,filter,count:filter==="outbound"};
      }
    }
  }
  for(const date of ["yesterday","today","last week"]){
    for(const [filter,phrase] of [
      ["inbound","Which clients popped into our inbox"],
      ["outbound","Who did we ping on WhatsApp"],
      ["waiting","Which customers are still waiting on us from"],
      ["all","How many distinct clients were in touch"]
    ]){
      yield {text:phrase+" "+date+"?",date,when:date,filter,count:filter==="all"};
    }
  }
}
