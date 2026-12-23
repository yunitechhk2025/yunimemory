export const styles = {
  urgent_first: ["tasks", "urgent tasks first with deadlines when known", "緊急事項優先並列出已知期限", /^(?:urgent tasks first|急事優先)$/u],
  chronological: ["tasks", "tasks sorted by deadline", "按期限排列", /^(?:sort tasks by deadline|按期限排列)$/u],
  short: ["length", "concise", "簡短", /^(?:回复要直接[，,、 ]*少[长長]句|回覆要直接[，,、 ]*少[长長]句|shorter|too long|keep it short|be brief|short replies|reply briefly|太長[啦了]?(?:，下次直接講重點就得)?|太长了?|簡短啲|简短点|直接講重點就得)$/u],
  detailed: ["length", "detailed", "詳細", /^(?:more detail(?:s)?|be detailed|too short|detailed replies|詳細啲|详细点|講詳細啲|太短了?)$/u],
  simplified: ["language", "Simplified Chinese", "簡體中文", /^(?:(?:(?:reply|respond|answer)(?: to me)? in |use )?simplified chinese|(?:用|使用)?[簡简][體体](?:中文|字)?(?:[回答覆复]+我?)?)$/u],
  traditional: ["language", "Traditional Chinese", "繁體中文", /^(?:(?:(?:reply|respond|answer)(?: to me)? in |use )?traditional chinese|(?:用|使用)?繁[體体](?:中文|字)?(?:[回答覆复]+我?)?)$/u],
  cantonese: ["language", "Cantonese", "廣東話", /^(?:(?:reply in |use )?cantonese|用?(?:廣東話|广东话|粵語|粤语)(?:答我|回覆我?|回复我?|回答我?)?)$/u],
  english: ["language", "English", "英文", /^(?:(?:reply in |answer in |respond in |use )?english|用?英文(?:答我|回答我?|回覆我?|回复我?)?)$/u],
  mandarin: ["language", "Mandarin", "普通話", /^(?:(?:reply in |use )?mandarin|用普通[話话](?:答我|回答我|回覆)?)$/u],
  formal: ["tone", "formal", "正式", /^(?:more formal|be formal|formal replies|正式啲|正式点)$/u],
  casual: ["tone", "casual", "輕鬆", /^(?:more casual|be casual|casual replies|輕鬆啲|轻松点)$/u],
} as const;
type Style = keyof typeof styles;
type Key = typeof styles[Style][0];
type Entry = {
  active?: Style;
  pending?: Style;
  until?: number;
  trial?: { candidate: Style; incumbent: Style; until: number };
  scores?: { at: number; reversal: boolean }[];
};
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


const windowMs = 30 * 86400000;

export function expireEvidence(entry: Entry, now: number) {
  if ((entry.until ?? Infinity) <= now) {
    delete entry.pending;
    delete entry.until;
  }
  if (entry.trial && entry.trial.until <= now) delete entry.trial;
  if (entry.scores) entry.scores = entry.scores.filter(score => score.at + windowMs > now);
}

export function inferredPreference(prefs: Preferences, style: Style, now = Date.now()) {
  const key = styles[style][0];
  const entry = prefs[key] ??= {};
  expireEvidence(entry, now);
  const trial = entry.trial;
  if (trial) {
    if (style === trial.candidate || style === trial.incumbent) {
      entry.scores = [...(entry.scores ?? []), {at: now, reversal: style === trial.incumbent}].slice(-6);
    }
    delete entry.trial;
  }
  if (entry.active !== style && entry.pending !== style) {
    entry.pending = style;
    entry.until = now + windowMs;
    return prefs;
  }
  if (entry.active && entry.active !== style && !trial) {
    entry.trial = { candidate: style, incumbent: entry.active, until: entry.until! };
    const margin = entry.scores?.reduce((sum, score) => sum + (score.reversal ? 1 : -1), 0) ?? 0;
    if (margin >= 2) return prefs;
  }
  entry.active = style;
  delete entry.pending;
  delete entry.until;
  return prefs;
}
