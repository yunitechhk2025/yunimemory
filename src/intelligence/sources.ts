import {redactSensitive} from "../sensitive.ts";

type Person={ref:string;messages:{source?:string;speaker:string;body:string|null}[]};

export function sourceLead(value:unknown,people:Person[]){
  if(!value || typeof value!=="object" || Array.isArray(value)) return;
  const {ref,source,term}=value as Record<string,unknown>;
  if(Object.keys(value).length!==3 || typeof term!=="string" || term.length<3 || term.length>48 ||
     term.trim()!==term || term!==redactSensitive(term) || !/^[\p{L}\p{N}][\p{L}\p{N}._-]+$/u.test(term) ||
     typeof source!=="string" || !/^M\d+$/u.test(source)) return;
  const message=people.find(p=>p.ref===ref)?.messages.find(m=>m.source===source);
  if(message?.body?.includes(term)) return term;
}

export function bindSources(answer:string,people:Person[]){
  let valid=true;
  const rendered=answer.replace(/(\{C[0-9]+\})(?:\[(M[0-9]+)\])?/gu,(_,ref,source)=>{
    const person=people.find(p=>p.ref===ref);
    if(!person || (source?!person.messages.some(m=>m.source===source && m.body):person.messages.some(m=>m.body))) valid=false;
    return ref;
  });
  if(valid && !/\[M\d+\]/u.test(rendered)) return rendered;
}
