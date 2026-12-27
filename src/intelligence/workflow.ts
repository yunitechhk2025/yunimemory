import {Annotation,END,START,StateGraph} from "@langchain/langgraph";

export const executionMode=process.env.YUNI_EXECUTION_MODE==="native"?"native":"hybrid";

type Gate=()=>Promise<boolean>;
type Step=()=>Promise<void>;
const control=Annotation.Root({proceed:Annotation<boolean>()});

export async function scheduleWorkflow<T>(confirmation:boolean,authorize:Gate,propose:()=>Promise<T>,apply:()=>Promise<T>){
  if(executionMode==="native"){
    if(!await authorize()) return;
    return confirmation?apply():propose();
  }
  let result:T|undefined;
  const graph=new StateGraph(control)
    .addNode("authorize",async()=>({proceed:await authorize()}))
    .addNode("propose",async()=>{result=await propose();return {proceed:false}})
    .addNode("apply",async()=>{result=await apply();return {proceed:false}})
    .addEdge(START,"authorize")
    .addConditionalEdges("authorize",state=>!state.proceed?END:confirmation?"apply":"propose")
    .addEdge("propose",END).addEdge("apply",END)
    .compile();
  await graph.invoke({proceed:false},{callbacks:[],runName:"Yuni schedule"});
  return result;
}

export async function reportWorkflow(authorize:Gate,collect:Gate,compose:Step,deliver:Gate){
  if(executionMode==="native"){
    if(!await authorize() || !await collect()) return false;
    await compose();
    return deliver();
  }
  const graph=new StateGraph(control)
    .addNode("authorize",async()=>({proceed:await authorize()}))
    .addNode("collect",async()=>({proceed:await collect()}))
    .addNode("compose",async()=>{await compose();return {proceed:true}})
    .addNode("deliver",async()=>({proceed:await deliver()}))
    .addEdge(START,"authorize")
    .addConditionalEdges("authorize",state=>state.proceed?"collect":END)
    .addConditionalEdges("collect",state=>state.proceed?"compose":END)
    .addEdge("compose","deliver").addEdge("deliver",END)
    .compile();
  return (await graph.invoke({proceed:false},{callbacks:[],runName:"Yuni report"})).proceed;
}

export async function conversationWorkflow<T>(authorize:Gate,restore:()=>Promise<T>,respond:(state:T)=>Promise<void>){
  let state:T;
  const read=async()=>{
    if(!await authorize()) return false;
    state=await restore();
    return authorize();
  };
  if(executionMode==="native"){
    if(await read()) await respond(state!);
    return;
  }
  const graph=new StateGraph(control)
    .addNode("restore",async()=>({proceed:await read()}))
    .addNode("respond",async()=>{await respond(state);return {proceed:false}})
    .addEdge(START,"restore")
    .addConditionalEdges("restore",s=>s.proceed?"respond":END)
    .addEdge("respond",END).compile();
  await graph.invoke({proceed:false},{callbacks:[],runName:"Yuni conversation"});
}
