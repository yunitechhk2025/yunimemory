// Structured Cantonese brief. The model may rephrase this; if it fails, this text is sent as-is.
export interface ScheduleEvent {
  summary: string;
  location: string;
  allDay: boolean;
  startMs: number | null;
  endMs: number | null;
  when: string;
}

export interface MailLine {
  subject: string;
  sender: string;
  date: string;
}

export interface TodoLine {
  text: string;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function publicText(value: string): string {
  return value.replace(EMAIL, "…").replace(/@/g, "").replace(/\s+/g, " ").trim();
}

function lineFor(event: ScheduleEvent): string {
  const where = publicText(event.location);
  const place = where ? `（${where}）` : "";
  return `${event.when} ${publicText(event.summary) || "(無標題)"}${place}`;
}

function timed(events: ScheduleEvent[]): ScheduleEvent[] {
  return events
    .filter((event) => !event.allDay && event.startMs != null && event.endMs != null && event.endMs > event.startMs)
    .slice()
    .sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
}

function placeKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Timed events whose ranges overlap. Back-to-back meetings are not a clash. All-day events are not. */
export function clashPairs(events: ScheduleEvent[]): [ScheduleEvent, ScheduleEvent][] {
  const rows = timed(events);
  const pairs: [ScheduleEvent, ScheduleEvent][] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const start = rows[j].startMs ?? 0;
      const end = rows[i].endMs ?? 0;
      if (start >= end) break;
      pairs.push([rows[i], rows[j]]);
      if (pairs.length >= 6) return pairs;
    }
  }
  return pairs;
}

/** The next timed event is somewhere else, so the boss should leave travel time. No maps lookup. */
export function travelPairs(events: ScheduleEvent[]): [ScheduleEvent, ScheduleEvent][] {
  const rows = timed(events);
  const pairs: [ScheduleEvent, ScheduleEvent][] = [];
  for (let i = 1; i < rows.length; i++) {
    const from = placeKey(publicText(rows[i - 1].location));
    const to = placeKey(publicText(rows[i].location));
    if (from && to && from !== to) pairs.push([rows[i - 1], rows[i]]);
    if (pairs.length >= 6) break;
  }
  return pairs;
}

function todoLines(todos: TodoLine[], total: number): string[] {
  if (todos.length === 0) return ["冇未完成待辦。"];
  const lines = todos.map((todo) => `• ${todo.text}`);
  if (total > todos.length) lines.push(`仲有 ${total - todos.length} 項未完成。`);
  return lines;
}

export function buildMorningText(input: {
  dateLabel: string;
  events: ScheduleEvent[];
  mail: MailLine[];
  todos: TodoLine[];
  todoTotal: number;
  problems: string[];
}): string {
  const lines = [`早晨。今日係${input.dateLabel}。`];
  for (const problem of input.problems) lines.push(problem.endsWith("。") ? problem : `${problem}。`);

  lines.push("", "今日日程：");
  const shown = input.events.slice(0, 12);
  if (shown.length === 0) lines.push("今日日曆冇安排。");
  else {
    for (const event of shown) lines.push(`• ${lineFor(event)}`);
    if (input.events.length > shown.length) lines.push(`仲有 ${input.events.length - shown.length} 項。`);
  }

  const clashes = clashPairs(input.events);
  if (clashes.length === 0) lines.push("", "冇時間撞車。");
  else {
    lines.push("", "時間撞車：");
    for (const [a, b] of clashes) lines.push(`• 「${publicText(a.summary)}」${a.when} 同「${publicText(b.summary)}」${b.when} 時間重疊。`);
  }

  const trips = travelPairs(input.events);
  if (trips.length === 0) lines.push("", "連續行程冇轉區。");
  else {
    lines.push("", "跨區車程：");
    for (const [a, b] of trips) {
      lines.push(`• 「${publicText(a.summary)}」喺${publicText(a.location)}，下一場「${publicText(b.summary)}」喺${publicText(b.location)}，預留行車時間。`);
    }
  }

  lines.push("", "未讀郵件（近兩日）：");
  if (input.mail.length === 0) lines.push("近兩日冇未讀郵件。");
  else {
    for (const mail of input.mail) lines.push(`• ${publicText(mail.subject)} · ${publicText(mail.sender)} · ${publicText(mail.date)}`);
  }

  lines.push("", "未完成待辦：");
  lines.push(...todoLines(input.todos, input.todoTotal));
  return lines.join("\n");
}

export function buildFridayText(input: {
  dateLabel: string;
  mondayLabel: string;
  mondayEvents: ScheduleEvent[];
  todos: TodoLine[];
  todoTotal: number;
  problems: string[];
}): string {
  const lines = [`星期五收工前提示。今日係${input.dateLabel}。`];
  for (const problem of input.problems) lines.push(problem.endsWith("。") ? problem : `${problem}。`);
  lines.push("", "未完成待辦：");
  lines.push(...todoLines(input.todos, input.todoTotal));
  lines.push("", `星期一（${input.mondayLabel}）最早嘅安排：`);
  const first = input.mondayEvents.slice(0, 3);
  if (first.length === 0) lines.push("星期一暫時冇安排。");
  else {
    for (const event of first) lines.push(`• ${lineFor(event)}`);
    if (input.mondayEvents.length > first.length) lines.push(`星期一仲有 ${input.mondayEvents.length - first.length} 項。`);
  }
  return lines.join("\n");
}
