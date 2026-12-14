// Boss-only tools on top of Drive, Calendar and Gmail drafts.
// Offered only when the sender is a boss number. Linked-phone reads do not
// need Google. Customers are never given this module's tools.
import { GOOGLE_TOOLS, createGoogleDoc, runGoogleTool } from "./google.ts";
import { addDays, hkDateLabel, hongKongNow } from "./hk-time.ts";
import type { Tools } from "./llm.ts";
import { listLinkedChats, readLinkedChat } from "./linked-device.ts";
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

const LINKED_READ_CAP = 40;
const LINKED_READ_CHARS = 12_000;
const LINKED_LIST_CAP = 20;

export const LINKED_CHAT_INSTRUCTIONS =
  "已連結的手機（可以有多部，都不是客服號碼 +852 5361 5061）：" +
  "只有老闆問到這些手機上的某個聊天、群組或裡面的訊息時，才用 linked_list_chats 和 linked_read_chat。不要主動翻這些聊天，也不要回覆這些訊息。\n" +
  "linked_list_chats 搜的是已經存下來的聊天，不是手機通訊錄，也不是即時向 WhatsApp 查人名。" +
  "老闆講了人名、群名、電話或其中幾個字時，把老闆的原話放進 query，不要改寫，也不要先自己判斷沒有這個人。\n" +
  "比對不分大小寫。老闆講的每一個詞都要在對方的名稱裡，或者是電話號碼的結尾，才算找到。" +
  "工具說只有一個聊天符合，就直接用它。說有多個符合，就列出名稱和電話，問老闆是哪一個。" +
  "工具說沒有完全符合，就講找不到這個名字，問老闆指的是誰（手機上存的名稱或號碼最後 4 個字），最多提工具列出的那幾個相近名字，不要把其他聊天全部列出來，也不要自己揀一個。" +
  "不要解釋成手機通訊錄沒同步、名稱未更新，或系統只顯示舊名。工具沒有列出的名字，就當沒有存到。\n" +
  "名稱後面註明 their own WhatsApp name 的，是對方自己在 WhatsApp 設的名字，不是老闆手機裡存的名字。提到這個人時講電話號碼，並說明這是對方自己設的 WhatsApp 名稱。\n" +
  "老闆選定之後，用那個 id 呼叫 linked_read_chat。只根據工具返回的內容回答，不要編造沒有出現過的訊息。" +
  "圖片和 PDF 只會有一句註明。語音註明後面有轉寫文字，用那段文字回答老闆聽到了什麼。你不能在這些手機上發送、回覆、反應或標示已讀。";

const LINKED_TOOLS = [
  {
    type: "function",
    function: {
      name: "linked_list_chats",
      description:
        "List chats already stored from the linked phones. This is not a live search of the phone address book. Pass the boss's own words as query, including a partial name or the last digits of a phone number, for example caleb 6611. Matching is case-insensitive. A chat matches only when every word is part of the other person's stored name (saved name, WhatsApp name, or push name) or ends that chat's phone number. The result says whether one chat, several chats, or no chat matches. Each line has an id, the phone label, title, phone number when known, group or 1:1, last message time in Asia/Hong_Kong, and a short preview. No raw WhatsApp id is included. One match: use it. Several: ask which one. None: ask the boss who they mean; do not list unrelated chats. Do not invent a phone-contacts or sync explanation. This cannot send.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "The boss's own words: a name, part of a name, or the last digits of a phone number. Example: caleb 6611. Omit to list the most recent chats.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "linked_read_chat",
      description:
        "Read one chat from a linked phone. Pass the numeric id from linked_list_chats. The result names which phone the chat is on. Messages are newest last, capped at about 40 messages or 12000 characters. Each line has the sender, Hong Kong time, and text. Image, voice note, and PDF messages are a short note plus any caption or transcript. Protocol stubs with no text are omitted. A missed call is one short line. Do not invent messages that are not in the result. This cannot send or reply.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "integer", description: "Chat id from linked_list_chats." },
        },
        required: ["id"],
      },
    },
  },
];

export const BOSS_TOOLS: object[] = [...GOOGLE_TOOLS, ...EXTRA_TOOLS];

/** Google tools only when that account is connected. Linked-phone reads are always included. */
export function bossToolSet(google: boolean): Tools {
  return {
    definitions: google ? [...BOSS_TOOLS, ...LINKED_TOOLS] : [...LINKED_TOOLS],
    run: runBossTool,
  };
}

function positiveInt(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isInteger(n) || n <= 0 || n > 2_147_483_647) return null;
  return n;
}

async function formatLinkedList(args: Record<string, unknown>): Promise<string> {
  const query = typeof args.query === "string" ? args.query : "";
  const { chats, more } = await listLinkedChats(query, LINKED_LIST_CAP);
  if (!chats.length) {
    return query.trim()
      ? "No stored linked chat matches those words. This search does not check the phone address book. Do not guess that a contact failed to sync. Call linked_list_chats without a query to list recent chats."
      : "No chats are stored from the linked phones yet.";
  }
  const lineOf = (chat: (typeof chats)[number]): string => {
    const kind = chat.isGroup ? "group" : "1:1";
    const who = chat.preview ? (chat.fromMe ? "You: " : chat.isGroup ? `${chat.sender}: ` : "") : "";
    const preview = chat.preview ? ` — ${who}${chat.preview}` : "";
    const number = chat.phoneDigits ? ` | +${chat.phoneDigits}` : "";
    const source = chat.notSaved ? " (their own WhatsApp name; no name saved on the phone)" : "";
    return `id ${chat.id} | ${chat.phoneLabel} | ${chat.safeTitle}${source}${number} | ${kind} | ${chat.hkTime}${preview}`;
  };
  if (!query.trim()) {
    const lines = chats.map(lineOf);
    if (more) lines.push("More chats are not shown. Pass a query with the name.");
    return lines.join("\n");
  }
  const full = chats.filter((chat) => chat.fullMatch);
  if (full.length === 1) return `One chat matches "${query.trim()}":\n${lineOf(full[0])}`;
  if (full.length > 1) {
    return (
      `${full.length} chats match every word of "${query.trim()}". Do not pick one. ` +
      `Ask the boss which one, naming each with its number:\n${full.slice(0, 5).map(lineOf).join("\n")}`
    );
  }
  const close = chats.slice(0, 3);
  return (
    `No chat name matches every word of "${query.trim()}". ` +
    "Do not list unrelated chats and do not pick one. Tell the boss you could not find that exact name and ask who they mean " +
    "(the name as saved on the phone, or the last 4 digits of the number). " +
    `If useful, mention only these closest names where part of the words match:\n${close.map(lineOf).join("\n")}`
  );
}

async function formatLinkedRead(args: Record<string, unknown>): Promise<string> {
  const id = positiveInt(args.id);
  if (id == null) return "Need the numeric id from linked_list_chats. If several chats match, ask the boss which one.";
  const chat = await readLinkedChat(id, LINKED_READ_CAP, false);
  if (!chat) return "No linked chat with that id. Call linked_list_chats and ask the boss which chat.";
  const number = chat.phoneDigits ? ` +${chat.phoneDigits}` : "";
  const header = `${chat.safeTitle}${number} (${chat.isGroup ? "group" : "1:1"}) on ${chat.phoneLabel}`;
  const readable = chat.messages.filter((message) => message.note !== "System message" || message.text || message.transcript);
  if (!readable.length) return `${header}\nNo readable messages in this chat.`;
  const lineOf = (message: (typeof readable)[number]): string => {
    const body = [message.note, message.text, message.transcript, message.transcript ? null : message.transcriptError]
      .filter((part) => part && part !== "System message")
      .join(" ");
    return `[${message.hkTime}] ${message.sender}: ${body || message.note || ""}`;
  };
  let lines = readable.map(lineOf);
  let dropped = chat.olderOmitted;
  const size = () => `${header}\n${dropped ? "Older messages omitted.\n" : ""}${lines.join("\n")}`.length;
  while (lines.length > 1 && size() > LINKED_READ_CHARS) {
    lines = lines.slice(1);
    dropped = true;
  }
  if (lines.length === 1 && size() > LINKED_READ_CHARS) {
    const room = LINKED_READ_CHARS - header.length - 40;
    lines = [`${lines[0].slice(0, Math.max(room, 0))}…`];
    dropped = true;
  }
  const note = dropped ? "Older messages omitted.\n" : "";
  return `${header}\n${note}${lines.join("\n")}`;
}

async function runLinkedTool(name: string, args: Record<string, unknown>): Promise<string> {
  try {
    if (name === "linked_list_chats") return await formatLinkedList(args);
    if (name === "linked_read_chat") return await formatLinkedRead(args);
    return `Unknown tool ${name}`;
  } catch (err) {
    console.error(`linked chat tool ${name} failed:`, err);
    return "Could not read the linked phones' chats.";
  }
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

export async function runBossTool(name: string, args: Record<string, unknown>): Promise<string> {
  const text = (key: string) => (typeof args[key] === "string" ? args[key] as string : "");
  switch (name) {
    case "todo_add": return addTodo(text("text"));
    case "todo_list": return listOpenTodoText(text("query"));
    case "todo_complete": return completeTodo(args);
    case "save_meeting_notes": return saveMeetingNotes(args);
    case "linked_list_chats":
    case "linked_read_chat":
      return runLinkedTool(name, args);
    default: return runGoogleTool(name, args);
  }
}
