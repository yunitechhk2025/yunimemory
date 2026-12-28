import {join} from "node:path";

type Job={script:string;env:NodeJS.ProcessEnv;args:string[]};

export function integrationLanes(database:string,urls:string[],work:string){
  const learning = { DATABASE_URL:urls[2], WA_AGENT_PHONE_NUMBER_ID:"learning-test",
    WA_AGENT_VERIFY_TOKEN:"fixture", WA_AGENT_APP_SECRET:"fixture" };
  const agent:Job[]=[];
  const other:Job[]=[];
  function job(script:string, env:NodeJS.ProcessEnv, args:string[]=[]) {
    const dir=join(work,String(agent.length+other.length));
    return {script,env:{MEDIA_DIR:join(dir,"media"),LINKED_AUTH_DIR:join(dir,"auth"),...env},args};
  }
  function add(...params:Parameters<typeof job>){other.push(job(...params))}
  agent.push(job("scripts/orchestrator-check.ts",{...learning,DATABASE_URL:urls[5],WA_AGENT_ACCESS_TOKEN:"fixture",ADMIN_PASSWORD:"fixture-admin"}));
  add("scripts/challenge.ts",{YUNI_TEST_DATABASE_URL:database},["--offline"]);
  for(const suite of ["original","unseen"])
    add("scripts/challenge.ts",{YUNI_TEST_DATABASE_URL:database},["--offline","--business="+suite,"--rounds=100"]);
  for(const suite of ["history","holdout","memory","memory-chat","memory-analysis","memory-transfer"])
    add("scripts/challenge.ts",{YUNI_TEST_DATABASE_URL:database},["--offline","--evidence="+suite]);
  add("scripts/online-check.ts",{YUNI_TEST_DATABASE_URL:database});
  add("scripts/intelligence/workflow.ts",{DATABASE_URL:urls[8]});
  add("scripts/speed-check.ts",{...learning,DATABASE_URL:urls[7],WA_AGENT_ACCESS_TOKEN:"fixture",ADMIN_PASSWORD:"fixture-admin"});
  add("scripts/activity-check.ts",{...learning,DATABASE_URL:urls[4],WA_AGENT_ACCESS_TOKEN:"fixture",ADMIN_PASSWORD:"fixture-admin"});
  add("scripts/brief-language-check.ts",{...learning,DATABASE_URL:urls[3],WA_AGENT_ACCESS_TOKEN:"fixture",LLM_API_KEY:"fixture",LLM_BASE_URL:"http://127.0.0.1:1"});
  add("scripts/gemini-video-key-check.ts", { ...learning, NODE_ENV: "test", GEMINI_VIDEO_REUSE_KEY: "true" });
  add("scripts/reply-preferences-check.ts", learning);
  add("scripts/learning-check.ts", learning);
  add("scripts/delivery-check.ts", learning);
  add("scripts/execution-check.ts", learning);
  add("scripts/number-a-check.ts", { ...learning, ADMIN_PASSWORD:"fixture-admin",
    MEDIA_DIR:join(work,"linked-media"), LINKED_AUTH_DIR:join(work,"linked-auth"), WA_HUMAN_PHONE_NUMBER_ID:"former", WA_HUMAN_VERIFY_TOKEN:"fixture", WA_HUMAN_APP_SECRET:"fixture" });
  add("scripts/boss-wiki-check.ts", { ...learning, ADMIN_PASSWORD:"fixture-admin" });
  add("scripts/customer-status-check.ts", { ...learning, ADMIN_PASSWORD:"fixture-admin" });
  add("scripts/demo-cases-smoke.ts", { YUNI_DEMO_TEST_DATABASE_URL: urls[0] });
  for(const reference of [false,true]){
    add("scripts/simulate.ts", {
    YUNI_SIM_REFERENCE:reference?"1":"0",
    DATABASE_URL: urls[reference?1:6], YUNI_SIM_START_APP: "1",
    MEDIA_DIR: join(work, reference?"reference-media":"current-media"), ADMIN_PASSWORD: "fixture-admin",
    LLM_API_KEY: "fixture-model", TRANSCRIBE_API_KEY: "fixture-speech", GEMINI_VIDEO_API_KEY: "fixture-video",
    WA_HUMAN_SOURCE: "cloud", WA_HUMAN_PHONE_NUMBER_ID: "fixture-human", WA_HUMAN_APP_SECRET: reference?"fixture-agent-secret":"fixture-human-secret",
    WA_HUMAN_VERIFY_TOKEN: "fixture-human-verify", WA_HUMAN_ACCESS_TOKEN: "fixture-human-token",
    WA_AGENT_PHONE_NUMBER_ID: "fixture-agent", WA_AGENT_APP_SECRET: "fixture-agent-secret",
    WA_AGENT_VERIFY_TOKEN: "fixture-agent-verify", WA_AGENT_ACCESS_TOKEN: "fixture-agent-token",
  });
  }
  return [agent,other];
}

export async function runLanes<T>(lanes:T[][],run:(task:T)=>Promise<void>,signal?:AbortSignal){
  let failed=false;
  const results=await Promise.allSettled(lanes.map(async lane=>{
    for(const task of lane){
      signal?.throwIfAborted();
      if(failed) return;
      try{await run(task)}catch(error){failed=true;throw error}
    }
  }));
  signal?.throwIfAborted();
  for(const result of results) if(result.status==="rejected") throw result.reason;
}
