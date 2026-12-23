import {styles} from "./feedback-styles.ts";

export const languages = ["english","simplified","traditional","cantonese","mandarin"] as const;
export type Language = typeof languages[number];

export function isSimplified(lang?:Language) {
  return lang==="simplified" || lang==="mandarin";
}

export function say(lang:Language|undefined, english:string, simplified:string, traditional:string, cantonese=traditional) {
  return isSimplified(lang) ? simplified : lang==="traditional" ? traditional : lang==="cantonese" ? cantonese : english;
}

export function languageInstruction(lang?:Language) {
  return lang ? "Write this reply in "+styles[lang][1]+", regardless of the input language. Preserve names and original quotations." : "";
}
