// One to-do list for the boss's Google account. No per-number split and no email addresses.
import { pool } from "./db.ts";
import { matchTodoPhrase, type TodoRow } from "./todo-match.ts";

const TEXT_LIMIT = 500;
const MATCH_LIMIT = 200;

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
}

export async function listOpenTodos(limit = MATCH_LIMIT, query = ""): Promise<{ items: TodoRow[]; total: number }> {
  const { rows } = await pool.query(
    `SELECT id::text AS id, text, (count(*) OVER ())::int AS total
     FROM todos WHERE status = 'open' AND ($2 = '' OR strpos(lower(text), lower($2)) > 0)
     ORDER BY created_at, id
     LIMIT $1`,
    [limit, query],
  );
  if (rows.length === 0) return { items: [], total: 0 };
  return {
    items: rows.map((row) => ({ id: String(row.id), text: String(row.text) })),
    total: Number(rows[0].total),
  };
}

function formatOpen(rows: TodoRow[]): string {
  if (rows.length === 0) return "No open to-dos.";
  return rows.map((row) => `#${row.id} ${row.text}`).join("\n");
}

export async function addTodo(text: string): Promise<string> {
  const clean = cleanText(text);
  if (!clean) return "Nothing to add.";
  const added = await addTodos([clean]);
  const row = added[0];
  return row ? `Added open to-do #${row.id}: ${row.text}` : "Nothing to add.";
}

/** Inserts each item as its own open to-do. Exact duplicates in this call are kept once. */
export async function addTodos(texts: string[]): Promise<TodoRow[]> {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const text of texts) {
    const item = cleanText(text);
    const key = item.toLowerCase();
    if (!item || seen.has(key)) continue;
    seen.add(key);
    clean.push(item);
    if (clean.length >= 30) break;
  }
  const added: TodoRow[] = [];
  for (const text of clean) {
    const { rows } = await pool.query(
      `INSERT INTO todos (text) VALUES ($1) RETURNING id::text AS id, text`,
      [text],
    );
    added.push({ id: String(rows[0].id), text: String(rows[0].text) });
  }
  return added;
}

export async function listOpenTodoText(query = ""): Promise<string> {
  const keyword = query.trim();
  const { items, total } = await listOpenTodos(50, keyword);
  if (items.length === 0) return keyword ? "No open to-dos contain that keyword." : "No open to-dos.";
  const more = total > items.length ? `\n…and ${total - items.length} more` : "";
  return `${formatOpen(items)}${more}`;
}

function idArg(value: unknown): string {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return value.trim();
  return "";
}

async function completeById(id: string): Promise<string> {
  const { rows } = await pool.query(
    `UPDATE todos SET status = 'done', completed_at = now()
     WHERE id = $1::bigint AND status = 'open'
     RETURNING id::text AS id, text`,
    [id],
  );
  if (!rows[0]) {
    const { items } = await listOpenTodos(50);
    return `No open to-do #${id}. Ask the boss which one.\n${formatOpen(items)}`;
  }
  return `Marked done: #${rows[0].id} ${rows[0].text}`;
}

/**
 * Marks one to-do done from a short phrase. An id is accepted only after the
 * boss has already picked from the candidates. Several matches are returned
 * unchanged so the model can ask.
 */
export async function completeTodo(args: Record<string, unknown>): Promise<string> {
  const id = idArg(args.id);
  if (id) return completeById(id);
  const phrase = typeof args.phrase === "string" ? args.phrase.trim() : "";
  if (!phrase) return "Give the short phrase the boss used. If several to-dos could match, ask which one and then pass its id.";
  const hashed = phrase.match(/^#(\d+)$/);
  if (hashed) return completeById(hashed[1]);
  const { items } = await listOpenTodos();
  const match = matchTodoPhrase(phrase, items);
  if (match.kind === "one") return completeById(match.todo.id);
  if (match.kind === "many") {
    return `Several open to-dos could match ${JSON.stringify(phrase)}. Ask the boss which one. Do not guess, and do not mark any done.\n${formatOpen(match.todos)}`;
  }
  return `No open to-do matches ${JSON.stringify(phrase)}. Ask the boss which one.\n${formatOpen(items)}`;
}
