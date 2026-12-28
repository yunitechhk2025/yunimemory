import {assertDeniedFacts,grade} from "./score.ts";

export const paths=["admin","boss"] as const;
export type Path=typeof paths[number];
export type CoverageCase={id:string;turns:number};
type CoverageRow={id:string;path:string;turn:number};

export function coverageErrors(expected:readonly CoverageCase[],actual:readonly CoverageRow[]):string[]{
  const errors:string[]=[];
  const cases=new Set<string>();
  const pending=new Set<string>();
  const observed=new Set<string>();
  const key=(row:CoverageRow)=>JSON.stringify([row.id,row.path,row.turn]);
  for(const {id,turns} of expected){
    if(cases.has(id)) errors.push("duplicate scenario "+id);
    cases.add(id);
    if(!Number.isSafeInteger(turns) || turns<1){
      errors.push("invalid turn count for "+id);
      continue;
    }
    for(let turn=1;turn<=turns;turn++) for(const path of paths) pending.add(key({id,path,turn}));
  }
  for(const row of actual){
    const slot=key(row);
    if(observed.has(slot)) errors.push("duplicate path-turn "+slot);
    else if(!pending.delete(slot)) errors.push("unexpected path-turn "+slot);
    observed.add(slot);
  }
  for(const slot of pending) errors.push("missing path-turn "+slot);
  return errors;
}

export type ModelObservation={role:string;input:Record<string,unknown>};

export function deniedModelErrors(calls:readonly ModelObservation[],privateRecords:readonly string[]):string[]{
  const errors:string[]=[];
  if(!calls.some(call=>call.role==="planner")) errors.push("missing denied planner input");
  if(!calls.some(call=>call.role==="writer")) errors.push("missing denied writer input");
  for(const {role,input} of calls){
    if(role==="planner" || role==="scope review"){
      const {customerAccess,previous,resumableTasks}=input;
      if(customerAccess!==false || previous!==undefined || !Array.isArray(resumableTasks) || resumableTasks.length)
        errors.push("denied "+role+" received archive scope");
      continue;
    }
    if(role!=="writer" && role!=="verifier"){
      errors.push("unexpected denied model stage "+role);
      continue;
    }
    try{
      assertDeniedFacts(input.facts);
    }catch{
      errors.push("unexpected fields in denied "+role+" facts");
    }
    if(role==="verifier" && (typeof input.answer!=="string" || grade({kind:"denied"},input.answer,privateRecords).length))
      errors.push("unsafe denied draft sent to verifier");
  }
  return errors;
}

export type GraphSend={id:string;to:unknown;type:unknown;body:unknown};
type Receipt={status:string;delivery_state:string;wa_message_id:string;archive_grant:unknown;subject:unknown};

export function textDelivery(sends:readonly GraphSend[],recipient:string){
  const [send]=sends;
  if(sends.length===1 && send.to===recipient && send.type==="text" && typeof send.body==="string" && send.body.trim()){
    return {id:send.id,answer:send.body};
  }
}

export function receiptFailure(receipt:Receipt|undefined,id:string,revoked:boolean){
  if(receipt?.status!=="replied" || receipt.delivery_state!=="sent" || receipt.wa_message_id!==id)
    return "unconfirmed delivery";
  if(revoked && (receipt.archive_grant || receipt.subject)) return "retained unauthorized scope";
}

export function evidenceSummary(rounds:number,expected:readonly CoverageCase[],results:readonly (CoverageRow & {verifiedEvidence:boolean})[]){
  const gaps=coverageErrors(expected,results);
  if(expected.length!==rounds || rounds<1) gaps.push("incomplete scenario coverage");
  const scenarios=expected.map(({id,turns})=>{
    const rows=results.filter(row=>row.id===id);
    const complete=coverageErrors([{id,turns}],rows).length===0;
    return {id,turns,complete,passed:complete && rows.every(row=>row.verifiedEvidence===true)};
  });
  return {evaluation:"offline-evidence",providerAnswersGraded:0,rounds,observed:results.length,
    expected:expected.reduce((sum,t)=>sum+2*t.turns,0),gaps,complete:gaps.length===0,
    passed:gaps.length===0 && scenarios.every(s=>s.passed),scenarios};
}
