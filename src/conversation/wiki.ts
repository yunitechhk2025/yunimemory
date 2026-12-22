import { estimateTextTokens, fitTextTokens } from "../context-budget.ts";
import { redactSensitive } from "../sensitive.ts";

const stop = new Set("the this that about what which where when who how why and for with could would please does did can you tell our have was are will has from your staff customer wiki 請問 请问 可以 幫我 帮我 什麼 什么 點樣 幾時 係咪 我想 知道".split(" "));

export function wikiTerms(question:string) {
  const words = redactSensitive(question).normalize("NFKC").toLowerCase()
    .match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? [];
  const terms = new Set<string>();
  for (const word of words) {
    if (/\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      for (let i=1;i<chars.length && terms.size<24;i++) {
        const pair = chars[i-1]+chars[i];
        if (!stop.has(pair)) terms.add(pair);
      }
    } else if (word.length >= 3 && word.length <= 64 && !stop.has(word)) terms.add(word);
    if (terms.size >= 24) break;
  }
  return [...terms];
}

export function excerpt(content:string, terms:string[]) {
  const text = redactSensitive(content).replace(/\s+/gu," ").trim();
  const lower = text.toLowerCase();
  const matches = terms.map(term=>lower.indexOf(term)).filter(i=>i>=0);
  const position = matches.length ? Math.min(...matches) :
    Math.max(text.indexOf("[Voice transcript]"),text.indexOf("[AI image note]"),text.indexOf("[AI video note]"));
  const start = Math.max(0,position-80);
  return fitTextTokens((start ? "…" : "") + text.slice(start,start+420) + (text.length>start+420 ? "…" : ""),320);
}

export interface WikiEvidence {
  ref:string;
  time:string;
  speaker:string;
  kind:string;
  topics:string[];
  excerpt:string;
}

export function wikiContext(source:string, entries:WikiEvidence[], tokens:number, maxChars:number) {
  const evidence:WikiEvidence[] = [];
  const seen = new Set<string>();
  const context = {source,timezone:"Asia/Hong_Kong",evidence};
  for (const item of entries) {
    const key = JSON.stringify([item.speaker,item.kind,item.topics,item.excerpt]);
    if (!item.excerpt || seen.has(key)) continue;
    const candidate = JSON.stringify({...context,evidence:[...evidence,item]});
    if (candidate.length > maxChars || estimateTextTokens(candidate)>tokens) continue;
    evidence.push(item);
    seen.add(key);
  }
  return evidence.length ? JSON.stringify(context) : null;
}
