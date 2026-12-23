import type { ChatMessage, Tools } from "./llm.ts";
import { redactSensitive } from "./sensitive.ts";

type Call = NonNullable<ChatMessage["tool_calls"]>[number];
type Field = { type: string; items?: Field };
type Parameters = { properties: Record<string, Field>; required?: string[] };
type Definition = { function?: { name: string; parameters?: Parameters } };

function matches(field: Field, value: unknown): boolean {
  if (field.type === "integer") return Number.isSafeInteger(value);
  if (field.type === "array") return Array.isArray(value) && value.every(item => field.items && matches(field.items, item));
  return (field.type === "string" || field.type === "boolean") && typeof value === field.type;
}

function valid(parameters: Parameters, args: Record<string, unknown>): boolean {
  if (parameters.required?.some(key => !Object.hasOwn(args, key))) return false;
  return Object.entries(args).every(([key, value]) =>
    Object.hasOwn(parameters.properties, key) && matches(parameters.properties[key], value));
}

const reads = new Set([
  "drive_search", "drive_recent_files", "drive_list_folder", "drive_read_file",
  "calendar_list_events", "gmail_search", "gmail_read", "gmail_list_drafts",
  "gmail_read_draft", "todo_list", "list_boss_rules",
]);

function readFailure(name: string, exchange: ChatMessage[]) {
  const input = exchange.findLast(message => message.role === "user")?.content;
  const chinese = /\p{Script=Han}/u.test(typeof input === "string" ? input : JSON.stringify(input));
  const [zh,en] = name.startsWith("drive_") ? ["Google 雲端硬碟","Google Drive"]
    : name.startsWith("calendar_") ? ["Google 日曆","Google Calendar"]
    : name.startsWith("gmail_") ? ["Gmail","Gmail"]
    : name === "todo_list" ? ["待辦事項","the to-do list"] : ["已儲存嘅規則","saved rules"];
  return chinese ? `未能讀取${zh}，所以未能確認資料。請稍後再查。`
    : `I couldn't read ${en}. Please try the lookup again later.`;
}

const receipts = new Map<string, RegExp>([
  ["todo_add", /^Added open to-do #\d+:/],
  ["todo_complete", /^Marked done: #\d+ /],
  ["save_meeting_notes", /^Google Doc created: /],
  ["calendar_create_event", /^Created: /],
  ["calendar_update_event", /^Updated: /],
  ["calendar_cancel_event", /^Cancelled: /],
  ["gmail_create_draft", /^Draft saved \(no recipient, not sent\)/],
  ["gmail_update_draft", /^Draft updated \(still not sent\)/],
  ["gmail_delete_draft", /^Draft \S+ deleted\.$/],
  ["save_boss_rule", /^\{"saved":"/],
  ["update_boss_rule", /^\{"updated":"/],
  ["forget_boss_rule", /^Rule removed\.$/],
]);

function summarize(name: string, content: string): string {
  if (name === "save_boss_rule" || name === "update_boss_rule") {
    const rule = JSON.parse(content);
    return name === "save_boss_rule" ? `Saved rule: ${rule.saved}` : `Updated rule: ${rule.updated}`;
  }
  if (name === "todo_add" || name === "todo_complete") return content;
  if (name === "save_meeting_notes") {
    return content.replace(/could not be saved: [^\n]*/, "could not be saved.");
  }
  return content.replace(/ id=[\w-]+(?=\.|\n|$)/g, "").replace(/ draft_id=[\w-]+ /, " ");
}

function stableKey(value: unknown): string {
  return JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

export function readOnlyTools(tools:Tools):Tools {
  return {
    definitions:tools.definitions.filter((def:Definition)=>reads.has(def.function?.name ?? "")),
    async run(name,args) {
      if (!reads.has(name)) throw new Error("This request is read-only");
      return tools.run(name,args);
    },
  };
}

export class ToolTurn {
  private readonly writes = new Map<string, string>();
  private readonly summaries: string[] = [];
  private readonly ids = new Set<string>();
  private readonly offered = new Map<string, Parameters>();
  private readonly tools: Tools;
  private readonly deadline: number;
  private count = 0;
  failure?: string;

  constructor(tools: Tools, deadline: number) {
    this.tools = tools;
    this.deadline = deadline;
    for (const def of tools.definitions as Definition[]) {
      const fn = def.function;
      if (fn?.parameters) this.offered.set(fn.name, fn.parameters);
    }
  }

  reply(text: string): string {
    return [text, ...this.summaries].filter(Boolean).join("\n");
  }

  finish(modelText: string): string {
    return this.writes.size ? this.reply("") : modelText;
  }

  async execute(calls: Call[], exchange: ChatMessage[]): Promise<string | undefined> {
    const blocked = "I couldn't authorize or validate this request. Please check the action and details.";
    if (this.count + calls.length > 12) return this.reply("I reached the limit for this request. Remaining steps were stopped.");
    const batch = [];
    for (const call of calls) {
      const name = call?.function?.name;
      const parameters = this.offered.get(name);
      if (!parameters || (!reads.has(name) && !receipts.has(name))
          || call.type !== "function" || !call.id || this.ids.has(call.id)) return this.reply(blocked);
      this.ids.add(call.id);
      try {
        const args = JSON.parse(call.function.arguments);
        if (!args || typeof args !== "object" || Array.isArray(args) || !valid(parameters, args)) return this.reply(blocked);
        const key = stableKey([name, args]);
        if (redactSensitive(key) !== key) return this.reply(blocked);
        batch.push({ name, args, key, id: call.id });
      } catch {
        return this.reply(blocked);
      }
    }
    for (const { name, args, key, id } of batch) {
      if (Date.now() >= this.deadline) return this.reply("Time limit reached. Remaining steps were stopped.");
      this.count++;
      const receipt = receipts.get(name);
      let content = this.writes.get(key);
      if (!content) {
        try {
          content = redactSensitive(await this.tools.run(name, args)).slice(0, 50_000);
        } catch {
          if (receipt) return this.reply("I couldn't verify the last action. Please check its status before retrying.");
          content = "";
        }
        if (receipt) {
          if (!receipt.test(content)) {
            const detail = name === "todo_complete" && /^(Several open|No open|Give the short)/.test(content)
              ? content : "I couldn't confirm that change. Please check the details before retrying.";
            return this.reply(detail);
          }
          this.summaries.push(summarize(name, content));
          this.writes.set(key, content);
        } else if (!content || /^Error:/.test(content)) {
          this.failure = "Tool read failed: " + name;
          return this.reply(readFailure(name, exchange));
        }
      }
      exchange.push({ role: "tool", tool_call_id: id, content });
    }
  }
}
