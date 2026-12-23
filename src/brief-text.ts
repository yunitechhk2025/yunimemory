import {say,type Language} from "./language.ts";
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

function lineFor(event: ScheduleEvent,lang:Language): string {
  const where = publicText(event.location);
  const place = where ? `（${where}）` : "";
  return `${event.when} ${publicText(event.summary) || say(lang,"(untitled)","(无标题)","(無標題)")}${place}`;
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

function todoLines(todos: TodoLine[], total: number,lang:Language): string[] {
  if (todos.length === 0) return [say(lang,"No open tasks.","没有未完成的任务。","沒有未完成的任務。","冇未完成待辦。")];
  const lines = todos.map((todo) => `• ${todo.text}`);
  if (total > todos.length) lines.push("+"+(total-todos.length)+" "+say(lang,"more tasks","项待办","項待辦"));
  return lines;
}

function schedule(events:ScheduleEvent[],limit:number,lang:Language) {
  if(!events.length) return [say(lang,"No scheduled events.","没有安排。","沒有安排。","暫時冇安排。")];
  const lines=events.slice(0,limit).map(event=>"• "+lineFor(event,lang));
  if(events.length>limit) lines.push("+"+(events.length-limit)+" "+say(lang,"more events","项日程","項日程"));
  return lines;
}

export function buildMorningText(input: {
  dateLabel: string;
  events: ScheduleEvent[];
  mail: MailLine[];
  todos: TodoLine[];
  todoTotal: number;
  problems: string[];
},lang:Language="cantonese"): string {
  const lines = [say(lang,"Good morning","早上好","早安","早晨")+" · "+input.dateLabel, ...input.problems];
  lines.push("",say(lang,"Today’s schedule","今天的日程","今天的日程","今日日程"),...schedule(input.events,12,lang));
  const clashes=clashPairs(input.events);
  if(!clashes.length) lines.push("",say(lang,"No scheduling conflicts.","没有时间冲突。","沒有時間衝突。","冇時間撞車。"));
  else {
    lines.push("",say(lang,"Overlapping events","时间重叠","時間重疊"));
    for(const [a,b] of clashes) lines.push(`• ${publicText(a.summary)} ${a.when} / ${publicText(b.summary)} ${b.when}`);
  }
  const trips=travelPairs(input.events);
  if(trips.length) {
    lines.push("",say(lang,"Allow travel time","预留行车时间","預留行車時間"));
    for(const [a,b] of trips) lines.push(`• ${lineFor(a,lang)} → ${lineFor(b,lang)}`);
  }
  lines.push("",say(lang,"Unread mail (last two days)","近两天的未读邮件","近兩天的未讀郵件"));
  if(!input.mail.length) lines.push(say(lang,"No unread mail.","没有未读邮件。","沒有未讀郵件。","冇未讀郵件。"));
  for(const mail of input.mail) lines.push(`• ${publicText(mail.subject)} · ${publicText(mail.sender)} · ${publicText(mail.date)}`);
  lines.push("",say(lang,"Open tasks","未完成的任务","未完成待辦"),...todoLines(input.todos,input.todoTotal,lang));
  return lines.join("\n");
}

export function buildFridayText(input: {
  dateLabel: string;
  mondayLabel: string;
  mondayEvents: ScheduleEvent[];
  todos: TodoLine[];
  todoTotal: number;
  problems: string[];
},lang:Language="cantonese"): string {
  return [say(lang,"Friday wrap-up","周五提醒","週五提醒","星期五收工前提示")+" · "+input.dateLabel,...input.problems,"",
    say(lang,"Open tasks","未完成的任务","未完成待辦"),...todoLines(input.todos,input.todoTotal,lang),"",
    say(lang,"Monday’s first events","周一最早的安排","星期一最早的安排")+" · "+input.mondayLabel,
    ...schedule(input.mondayEvents,3,lang)].join("\n");
}
