import type {CustomerFocus} from "../../src/conversation/follow-up.ts";

const expected=["Avery …1100","Max …1102","June …1103","Ira …1104","Juneau …1105","Ellis …1106","Sam …1107","Robin …1101","Chris …1108"];

export function matchesOverview(text:string,scope?:CustomerFocus){
  if(!scope || !("kind" in scope) || scope.report!=="list" || scope.filter!=="all" || scope.period ||
    scope.selection || scope.total!==expected.length || scope.shown!==expected.length || scope.offset!==0 || text.length>4096) return false;
  const lines=text.trim().split(/\r?\n/u).map(line=>line.trim()).filter(Boolean);
  const header=lines.slice(0,-expected.length).join(" ");
  return /\p{Script=Han}/u.test(header) && /(?:^|\D)9(?:\D|$)|九/u.test(header) && !/…\d{4}/u.test(header) &&
    expected.every((label,i)=>lines[lines.length-expected.length+i]===label);
}
