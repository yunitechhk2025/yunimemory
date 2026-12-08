// Civil time in Hong Kong. The zone has no daylight saving, so +08:00 is stable.
export const HK = "Asia/Hong_Kong";

export const MORNING_BRIEF_MINUTES = 8 * 60 + 30;
export const FRIDAY_BRIEF_MINUTES = 18 * 60;

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_ZH = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

export interface HkNow {
  /** YYYY-MM-DD in Hong Kong. */
  date: string;
  /** Minutes since midnight in Hong Kong. */
  minutes: number;
  /** Sun, Mon, Tue, Wed, Thu, Fri, Sat. */
  weekday: string;
}

export function hongKongNow(now = new Date()): HkNow {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: HK,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((part) => [part.type, part.value]));
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: hour * 60 + Number(parts.minute),
    weekday: parts.weekday,
  };
}

export function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  const m = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const d = String(utc.getUTCDate()).padStart(2, "0");
  return `${utc.getUTCFullYear()}-${m}-${d}`;
}

/** Noon in Hong Kong, so the calendar date cannot shift across the zone boundary. */
function noon(isoDate: string): Date {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 4, 0, 0));
}

export function weekdayShort(isoDate: string): string {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: HK, weekday: "short" }).format(noon(isoDate));
  return WEEKDAY_SHORT.includes(name) ? name : name;
}

export function hkDateLabel(isoDate: string): string {
  const [, month, day] = isoDate.split("-").map(Number);
  const idx = WEEKDAY_SHORT.indexOf(weekdayShort(isoDate));
  return `${month}月${day}日${WEEKDAY_ZH[idx] ?? ""}`;
}

/** The Monday after this Hong Kong date. Friday plus three days. */
export function nextMonday(isoDate: string): string {
  const idx = WEEKDAY_SHORT.indexOf(weekdayShort(isoDate));
  const delta = (1 - idx + 7) % 7 || 7;
  return addDays(isoDate, delta);
}

/** Half-open range covering one Hong Kong calendar date, for the Calendar API. */
export function hkDayRange(isoDate: string): { timeMin: string; timeMax: string } {
  return {
    timeMin: `${isoDate}T00:00:00+08:00`,
    timeMax: `${addDays(isoDate, 1)}T00:00:00+08:00`,
  };
}
