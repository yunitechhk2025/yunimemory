import { hkDayRange } from "../../hk-time.ts";
import { google } from "./client.ts";

const CALENDAR = "https://www.googleapis.com/calendar/v3/calendars/primary";
const HK = "Asia/Hong_Kong";
const CALENDAR_DESCRIPTION_LIMIT = 2_500;

function hkTime(iso: string | undefined, date: string | undefined): string {
  if (date) return `${date} all day`;
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-HK", {
    timeZone: HK, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(iso));
}

interface CalWhen { dateTime?: string; date?: string; timeZone?: string }
interface CalEvent {
  id: string;
  summary?: string;
  location?: string;
  description?: string;
  status?: string;
  htmlLink?: string;
  start?: CalWhen;
  end?: CalWhen;
  attendees?: { email?: string }[];
}

function eventBound(value: string): CalWhen {
  const v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return { date: v };
  const parsed = new Date(v);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`"${value}" is not a time. Use 2026-12-08T15:00:00+08:00, or 2026-12-08 for an all-day event.`);
  }
  return { dateTime: parsed.toISOString(), timeZone: HK };
}

function describeEvent(event: CalEvent, includeId = true): string {
  const when = `${hkTime(event.start?.dateTime, event.start?.date)} – ${hkTime(event.end?.dateTime, event.end?.date)}`;
  const where = event.location ? ` @ ${event.location}` : "";
  const guests = event.attendees?.length ? ` · ${event.attendees.length} guests` : "";
  const id = includeId ? ` id=${event.id}` : "";
  return `${when} ${event.summary || "(no title)"}${where}${guests}${id}`;
}

/** Upcoming week, used by the admin connection test. */
export async function upcomingEvents(query = ""): Promise<string> {
  return listEvents({ query, include_event_ids: true }, true);
}

export async function listEvents(args: Record<string, unknown>, adminTest = false): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  const query = text("query");
  const start = text("time_min");
  const end = text("time_max");
  const now = new Date();
  const inOneWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const min = start ? eventBound(start) : { dateTime: now.toISOString() };
  const max = end ? eventBound(end) : { dateTime: inOneWeek.toISOString() };
  const includeIds = args.include_event_ids === true;
  const includeDetails = args.include_details === true;
  const fields = ["summary", "location", "start(date,dateTime)", "end(date,dateTime)"];
  if (includeIds) fields.push("id");
  if (includeDetails || adminTest) fields.push("attendees(responseStatus)");
  if (includeDetails) fields.push("description");
  const params = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "15",
    timeMin: min.dateTime ?? `${min.date}T00:00:00+08:00`,
    timeMax: max.dateTime ?? `${max.date}T00:00:00+08:00`,
    fields: `nextPageToken,items(${fields.join(",")})`,
  });
  if (query) params.set("q", query);
  const result = (await google(`${CALENDAR}/events?${params}`)) as { items?: CalEvent[]; nextPageToken?: string };
  const lines = (result.items ?? []).map((event) => {
    const summary = describeEvent(event, includeIds);
    if (!includeDetails) return summary;
    const description = event.description?.replace(/\s+/g, " ").trim();
    if (!description) return summary;
    const truncated = description.length > CALENDAR_DESCRIPTION_LIMIT ? "… (description shortened)" : "";
    return `${summary}\nDescription: ${description.slice(0, CALENDAR_DESCRIPTION_LIMIT)}${truncated}`;
  });
  if (result.nextPageToken && !adminTest) lines.push("More events matched. Use a narrower date range or keyword to retrieve them.");
  if (lines.length) return lines.join("\n");
  if (start || end) return "No events in that range.";
  return query ? `No events matching "${query}" in the next 7 days.` : "No events in the next 7 days.";
}

function eventId(value: unknown): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!/^[\w-]{5,1024}$/.test(id)) throw new Error("Invalid event id. List the calendar first and use the id shown.");
  return id;
}

export async function createEvent(args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  const summary = text("summary");
  if (!summary || !text("start") || !text("end")) return "Need a title, a start and an end.";
  const start = eventBound(text("start"));
  const end = eventBound(text("end"));
  if (start.date && end.date && end.date <= start.date) {
    const next = new Date(`${start.date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    end.date = next.toISOString().slice(0, 10);
  }
  const body: Record<string, unknown> = { summary, start, end };
  if (text("location")) body.location = text("location");
  if (text("description")) body.description = text("description").slice(0, 8000);
  const created = (await google(`${CALENDAR}/events?sendUpdates=none`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })) as CalEvent;
  if (!created?.id) throw new Error("Missing created event ID");
  return `Created: ${describeEvent(created)}\n${created.htmlLink ?? ""}`.trim();
}

export async function updateEvent(args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  const id = eventId(args.event_id);
  const existing = (await google(`${CALENDAR}/events/${id}`)) as CalEvent;
  const patch: Record<string, unknown> = {};
  if (text("summary")) patch.summary = text("summary");
  if (text("start")) patch.start = eventBound(text("start"));
  if (text("end")) patch.end = eventBound(text("end"));
  if (text("location")) patch.location = text("location");
  if (text("description")) patch.description = text("description").slice(0, 8000);
  if (Object.keys(patch).length === 0) return "Nothing to change. Give a new time, place or title.";
  if (existing?.id !== id) throw new Error("Unexpected calendar event ID");
  const notify = existing.attendees?.length ? "all" : "none";
  const updated = (await google(`${CALENDAR}/events/${id}?sendUpdates=${notify}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  })) as CalEvent;
  if (updated?.id !== id) throw new Error("Unexpected updated event ID");
  return `Updated: ${describeEvent(updated)}`;
}

export async function cancelEvent(args: Record<string, unknown>): Promise<string> {
  const id = eventId(args.event_id);
  const existing = (await google(`${CALENDAR}/events/${id}`)) as CalEvent;
  if (existing?.id !== id) throw new Error("Unexpected calendar event ID");
  const notify = existing.attendees?.length ? "all" : "none";
  await google(`${CALENDAR}/events/${id}?sendUpdates=${notify}`, { method: "DELETE" });
  const told = notify === "all" ? " Guests were notified." : "";
  return `Cancelled: ${describeEvent(existing)}.${told}`;
}

export interface DatedEvent {
  summary: string;
  location: string;
  allDay: boolean;
  startMs: number | null;
  endMs: number | null;
  when: string;
}

/** Events on one Hong Kong calendar date. Attendees are not requested, so no addresses are read. */
export async function eventsOnHongKongDate(isoDate: string): Promise<DatedEvent[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return [];
  const { timeMin, timeMax } = hkDayRange(isoDate);
  const params = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "40",
    timeMin,
    timeMax,
    timeZone: HK,
    fields: "items(id,summary,location,status,start,end)",
  });
  const result = (await google(`${CALENDAR}/events?${params}`)) as { items?: CalEvent[] };
  return (result.items ?? []).filter((event) => event.status !== "cancelled").map(datedEvent);
}

function hkClock(ms: number): string {
  return new Intl.DateTimeFormat("en-HK", {
    timeZone: HK, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(ms));
}

function datedEvent(event: CalEvent): DatedEvent {
  const summary = (event.summary || "(無標題)").replace(/\s+/g, " ").trim();
  const location = (event.location || "").replace(/[\r\n]+/g, " ").trim();
  if (event.start?.date && !event.start.dateTime) {
    return { summary, location, allDay: true, startMs: null, endMs: null, when: "全日" };
  }
  const startMs = event.start?.dateTime ? new Date(event.start.dateTime).getTime() : NaN;
  const endMs = event.end?.dateTime ? new Date(event.end.dateTime).getTime() : NaN;
  const timed = !Number.isNaN(startMs) && !Number.isNaN(endMs);
  return {
    summary,
    location,
    allDay: false,
    startMs: Number.isNaN(startMs) ? null : startMs,
    endMs: Number.isNaN(endMs) ? null : endMs,
    when: timed ? `${hkClock(startMs)}–${hkClock(endMs)}` : "時間未明",
  };
}
