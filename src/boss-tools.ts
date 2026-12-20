// Boss-only tools on top of Drive, Calendar and Gmail drafts.
// Offered when an authorized boss has connected Google.
import { GOOGLE_TOOLS, createGoogleDoc, googleConnected, runGoogleTool } from "./google.ts";
import { addDays, hkDateLabel, hongKongNow } from "./hk-time.ts";
import type { Tools } from "./llm.ts";
import { addTodo, addTodos, completeTodo, listOpenTodoText } from "./todos.ts";

export const CLARIFY_INSTRUCTIONS =
  "先判斷老板的要求够不够清楚才动手。以下情况要用 ask_clarifying_question 反问，不要猜，也不要把一堆可能结果全部列出来：" +
  "不知道是哪一个人、哪一个聊天、哪一天或几点、哪一个文件或哪一条待办；工具找到多于一个可能，或者一个都对不上；" +
  "要做的事会改动或删除东西，但老板没讲清楚是哪一个。\n" +
  "每次只问一条短问题，可以附最多 3 个最可能的选项（名称加电话尾 4 位、日期或文件名）。" +
  "问之前可以先用工具查，用查到的结果令问题更具体。\n" +
  "老板回答之后，把他这句和你上一条问题合起来理解，继续完成原本的要求，不要从头再问。" +
  "仍然不清楚就再问一条更窄的问题。同一件事已经问过两次，就用目前最合理的理解去做，并在回复里讲明你假设了什么。\n" +
  "要求已经清楚就直接做，不要为了确认而多问。老板一句话要做几件清楚的事，照做，不要逐件问。\n";

export const BOSS_EXTRA_INSTRUCTIONS =
  "老板交代的事，即使同客服范围无关，都要用工具做完。\n" +
  "待办：todo_add 把老板刚说的一件事记成未完成；todo_list 只列出未完成；" +
  "todo_complete 用老板的短句标记完成。如果工具说有好几条都可能，先问老板是哪一条，不要猜，也不要自己挑。" +
  "只有老板选定之后才把那一条的 id 传回去。\n" +
  "老板一句话里要做几件事，就必须在这一轮里把每一件都调用对应工具做完，然后才用几句话总结做了什么。" +
  "例如「听日三点见客户，记低 to-do，同埋起草封报价邮件」要在同一轮调用 calendar_create_event、todo_add 和 gmail_create_draft。" +
  "不要只做第一件就停，不要问要不要继续，也不要说其余的稍后再做。你不能发送邮件，草稿不要填收件人。\n" +
  "会议纪要：老板口述会后要点（通常是语音，你看到的已经是转写）时，先整理成正式纪要，然后只调用一次 save_meeting_notes。" +
  "minutes 写正文。action_items 只放要跟进的事项，工具会把它们写进文档末尾，并各自记成未完成待办。" +
  "把文档名称和链接回复给老板。不要把文档电邮给任何人。";

/** So 「听日三点」 resolves without asking the boss to repeat the date. */
export function bossTimeLine(now = new Date()): string {
  const hk = hongKongNow(now);
  const hour = String(Math.floor(hk.minutes / 60)).padStart(2, "0");
  const minute = String(hk.minutes % 60).padStart(2, "0");
  const tomorrow = hkDateLabel(addDays(hk.date, 1));
  return (
    `现在是香港时间 ${hkDateLabel(hk.date)} ${hour}:${minute}。听日是${tomorrow}。` +
    "「听朝」是早上。只给了开始时间的会议，默认一小时，并在总结里说明。" +
    "单独的「三点」按下午 15:00 理解；老板讲了早上、上午或听朝，就用上午的时间。"
  );
}

const EXTRA_TOOLS = [
  {
    type: "function",
    function: {
      name: "todo_add",
      description: "Add one open to-do from what the boss just said. Call once per item. Does not email anyone.",
      parameters: {
        type: "object",
        properties: { text: { type: "string", description: "The to-do, in the boss's words, one item." } },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "todo_list",
      description: "List open to-dos. Omit query for a general list.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Optional literal keyword to find in open to-do text, ignoring case." } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "todo_complete",
      description: "Mark one open to-do done from a short phrase the boss used. If several could match, this returns the candidates and marks none; ask the boss which one, then call again with id. Do not guess.",
      parameters: {
        type: "object",
        properties: {
          phrase: { type: "string", description: "Short distinguishing phrase, not the whole chat message." },
          id: { type: "integer", description: "Only after the boss picked one candidate." },
        },
        required: ["phrase"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_meeting_notes",
      description: "Turn post-meeting notes into one Google Doc in the boss's Drive and add each action item as an open to-do. Call once. Does not email the doc or anyone else.",
      parameters: {
        type: "object",
        properties: {
          minutes: { type: "string", description: "Formal minutes in the boss's language. Plain text." },
          action_items: {
            type: "array",
            items: { type: "string" },
            description: "Follow-ups to store as open to-dos. Empty array if there are none.",
          },
        },
        required: ["minutes", "action_items"],
      },
    },
  },
];

export const BOSS_TOOLS: object[] = [...GOOGLE_TOOLS, ...EXTRA_TOOLS];

/** Google tools are available when the account is connected. */
export function bossToolSet(google: boolean): Tools {
  return {
    definitions: google ? [...BOSS_TOOLS] : [],
    async run(name, args) {
      if (!google || !await googleConnected()) throw new Error("Google access expired");
      return runBossTool(name, args);
    },
  };
}

function meetingTitle(now = new Date()): string {
  const hk = hongKongNow(now);
  const hour = String(Math.floor(hk.minutes / 60)).padStart(2, "0");
  const minute = String(hk.minutes % 60).padStart(2, "0");
  return `会议纪要 ${hk.date} ${hour}:${minute} 香港时间`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function actionItems(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string" && value.trim()) {
    return value.split(/\n+/).map((line) => line.replace(/^[-*•\d.、\s]+/, "").trim()).filter(Boolean);
  }
  return [];
}

function minutesHtml(title: string, minutes: string, actions: string[]): string {
  const paragraphs = escapeHtml(minutes).split(/\n{2,}/).map((part) => `<p>${part.replace(/\n/g, "<br>")}</p>`).join("\n");
  const list = actions.length
    ? `<h2>跟进事项</h2><ul>${actions.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`
    : "";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>${escapeHtml(title)}</h1>${paragraphs}${list}</body></html>`;
}

function minutesPlain(title: string, minutes: string, actions: string[]): string {
  const list = actions.length ? `\n\n跟进事项\n${actions.map((item) => `- ${item}`).join("\n")}` : "";
  return `${title}\n\n${minutes}${list}`;
}

async function saveMeetingNotes(args: Record<string, unknown>): Promise<string> {
  const minutes = typeof args.minutes === "string" ? args.minutes.trim().slice(0, 20_000) : "";
  if (!minutes) return "Need the minutes text before a document can be created.";
  const actions = actionItems(args.action_items).slice(0, 30);
  const title = meetingTitle();
  const doc = await createGoogleDoc(title, minutesHtml(title, minutes, actions), minutesPlain(title, minutes, actions));
  let todos = "No action items, so no to-dos were added.";
  if (actions.length) {
    try {
      const added = await addTodos(actions);
      todos = added.length
        ? `Added ${added.length} open to-do${added.length === 1 ? "" : "s"}:\n${added.map((row) => `#${row.id} ${row.text}`).join("\n")}`
        : "No action items were stored.";
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      todos = `The document was created, but the to-dos could not be saved: ${message.slice(0, 200)}`;
    }
  }
  return `Google Doc created: ${doc.name}\n${doc.link}\n${todos}\nThe document was not emailed.`;
}

async function runBossTool(name: string, args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? args[key] as string : "");
  switch (name) {
    case "todo_add": return addTodo(text("text"));
    case "todo_list": return listOpenTodoText(text("query"));
    case "todo_complete": return completeTodo(args);
    case "save_meeting_notes": return saveMeetingNotes(args);
    default: return runGoogleTool(name, args);
  }
}
