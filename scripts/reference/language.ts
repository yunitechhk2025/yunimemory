import {feedback, styles, type Preferences} from "./feedback-styles.ts";

export const languages = ["english","simplified","traditional","cantonese","mandarin"] as const;
export type Language = typeof languages[number];

export function isSimplified(lang?:Language) {
  return lang==="simplified" || lang==="mandarin";
}

export function say(lang:Language|undefined, english:string, simplified:string, traditional:string, cantonese=traditional) {
  return isSimplified(lang) ? simplified : lang==="traditional" ? traditional : lang==="cantonese" ? cantonese : english;
}

export function writtenLanguage(text:string):Language {
  if (!/\p{Script=Han}/u.test(text)) return "english";
  if (/[唔嘅喺佢哋咩咗]/u.test(text)) return "cantonese";
  return /[谁么号吗们户简体这读话复说个规则现记确听错过没发给]/u.test(text) ? "simplified" : "traditional";
}

export function languageInstruction(lang?:Language) {
  return lang ? "Write this reply in "+styles[lang][1]+", regardless of the input language. Preserve names and original quotations." : "";
}

export function ruleLanguage(text:string):Language|undefined {
  const plain=text.trim().replace(/[.!。！]+$/u,"");
  const exception=/[，, ]*(?:且)?[该該]?例外只限(?:当次|當次|本次)[对對][话話][，, ]*下次[对對][话話]自[动動]恢[复復]用([简簡][体體]中文|繁[体體]中文|英文)$/u.exec(plain);
  const body=plain.slice(0,exception?.index)
    .replace(/^(?:no matter (?:what|which) language I (?:use|speak|write|type)(?: or (?:write|speak|type))?|(?:不[論论]|無論|无论)我用什[麼么][語语]言(?:[寫写]|[說说]|[講讲])?(?:或[講讲說说])?)[,， ]*/iu,"")
    .replace(/^(?:都|一律|[請请]|please )/iu,"")
    .replace(/[,， ]*(?:unless I (?:say|state|states|specify|request|ask) otherwise|除非我(?:另有[說说]明|明[說说]例外|另有要求|另有指示))$/iu,"").trim();
  const style=feedback(body)?.style;
  if(exception && feedback(exception[1])?.style!==style) return;
  return languages.find(lang=>lang===style);
}

export function savedLanguage(rules:string[],prefs?:Preferences,paused=false) {
  for(const rule of rules.slice().reverse()) {
    const lang=ruleLanguage(rule);
    if(lang) return lang;
  }
  if(!paused) return languages.find(lang=>lang===prefs?.language?.active);
}

export function languageRequest(input:string) {
  const text=input.trim().replace(/[.!。！]+$/u,"");
  const temporary=/^(?:this time(?: only)?|just this once|for this (?:reply|answer)|今次|這次|这次|本次|這一條|这一条)[,， ]*/iu;
  const correction=/^(?:i (?:meant|mean)\b|我係講|我指的是|我是[說说])\s*/iu;
  const standing=/^(?:from now on\b|going forward\b|always\b|i prefer\b|(?:[請请])?(?:[記记]住[，, ]*)?(?:以[後后]|今[後后]|往[後后])|(?:我)?(?:刚刚|剛剛|刚才|剛才|頭先)有?(?:说过|說過|講過)[，,：: ]*(?:以[後后])?)[,， ]*/iu;
  const prefix=[temporary,correction,standing].find(re=>re.test(text));
  if(!prefix) {
    const lang=ruleLanguage(text);
    if(lang && /^(?:不[論论]|無論|无论|no matter |一律)/iu.test(text)) return {lang,body:text,save:true};
    return;
  }
  const body=text.replace(prefix,"").trim();
  const lang=ruleLanguage(body);
  if(lang) return {lang,body:/^always /iu.test(text) ? text : body,save:prefix===standing};
}

export function oneTurn(input?:string|null) {
  if(!input) return;
  const match=/^([^:：,，\n]{1,65})[，,:：\n]\s*(.+)$/su.exec(input.trim());
  if(!match || /^\//u.test(match[2])) return;
  const directive=languageRequest(match[1]);
  if(directive && !directive.save) return {lang:directive.lang,question:match[2]};
  const instruction=match[1].trim().replace(/^[请請]/u,"");
  if(/^(?:用|使用)中文(?:回答|回复|回覆|答我)$/u.test(instruction)) {
    return {lang:match[1].includes("覆") || match[1].includes("請") ? "traditional" as const : "simplified" as const,question:match[2]};
  }
  if(/^(?:用|使用)(?:简体|簡體|繁体|繁體|普通|广东|廣東|英文)/u.test(instruction)) {
    const lang=ruleLanguage(instruction);
    if(lang) return {lang,question:match[2]};
  }
}
