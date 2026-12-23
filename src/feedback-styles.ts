export const styles = {
  urgent_first: ["tasks", "urgent tasks first with deadlines when known", "緊急事項優先並列出已知期限"],
  chronological: ["tasks", "tasks sorted by deadline", "按期限排列"],
  short: ["length", "concise", "簡短"],
  detailed: ["length", "detailed", "詳細"],
  simplified: ["language", "Simplified Chinese", "簡體中文"],
  traditional: ["language", "Traditional Chinese", "繁體中文"],
  cantonese: ["language", "Cantonese", "廣東話"],
  english: ["language", "English", "英文"],
  mandarin: ["language", "Mandarin", "普通話"],
  formal: ["tone", "formal", "正式"],
  casual: ["tone", "casual", "輕鬆"],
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
