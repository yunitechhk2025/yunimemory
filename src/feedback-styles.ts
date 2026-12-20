export const styles = {
  urgent_first: ["tasks", "urgent tasks first with deadlines when known", "緊急事項優先並列出已知期限", /^(?:urgent tasks first|急事優先)$/u],
  chronological: ["tasks", "tasks sorted by deadline", "按期限排列", /^(?:sort tasks by deadline|按期限排列)$/u],
  short: ["length", "concise", "簡短", /^(?:shorter|too long|keep it short|be brief|short replies|reply briefly|太長[啦了]?(?:，下次直接講重點就得)?|太长了?|簡短啲|简短点|直接講重點就得)$/u],
  detailed: ["length", "detailed", "詳細", /^(?:more detail(?:s)?|be detailed|too short|detailed replies|詳細啲|详细点|講詳細啲|太短了?)$/u],
  cantonese: ["language", "Cantonese", "廣東話", /^(?:(?:reply in |use )?cantonese|用廣東話(?:答我|回覆)?|用广东话(?:回答我)?)$/u],
  english: ["language", "English", "英文", /^(?:(?:reply in |use )?english|用英文(?:答我|回答我|回覆)?)$/u],
  mandarin: ["language", "Mandarin", "普通話", /^(?:(?:reply in |use )?mandarin|用普通[話话](?:答我|回答我|回覆)?)$/u],
  formal: ["tone", "formal", "正式", /^(?:more formal|be formal|formal replies|正式啲|正式点)$/u],
  casual: ["tone", "casual", "輕鬆", /^(?:more casual|be casual|casual replies|輕鬆啲|轻松点)$/u],
} as const;
type Style = keyof typeof styles;
type Key = typeof styles[Style][0];
type Entry = { active?: Style; pending?: Style; until?: number };
export type Preferences = Partial<Record<Key, Entry>>;
export const keys: Key[] = ["length", "language", "tone", "tasks"];
export const styleNames = Object.keys(styles) as Style[];

export function feedback(input: string) {
  const text = input.trim().toLowerCase().replace(/[.!。！]+$/u, "");
  const prefix = /^(?:always |from now on[, ]+|i prefer |next time[, ]+|以後|以后|下次|我鍾意|我喜欢)[，, ]*/u;
  const body = text.replace(prefix, "").replace(/^please | please$|^請|^请/gu, "");
  const style = styleNames.find(name => styles[name][3].test(body));
  if (style) return { style, explicit: prefix.test(text) || text.includes("，下次") };
}


export function inferredPreference(prefs: Preferences, style: Style) {
  const key = styles[style][0];
  const previous = prefs[key];
  if (previous?.active === style || (previous?.pending === style && (previous.until ?? 0) > Date.now())) {
    prefs[key] = {active: style};
  } else {
    prefs[key] = {active: previous?.active, pending: style, until: Date.now()+30*86400000};
  }
  return prefs;
}
