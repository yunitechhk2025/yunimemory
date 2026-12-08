// Picks an open to-do from a short phrase. Several matches means ask; never a guess.
export interface TodoRow {
  id: string;
  text: string;
}

export type TodoMatch =
  | { kind: "none" }
  | { kind: "one"; todo: TodoRow }
  | { kind: "many"; todos: TodoRow[] };

function norm(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function matchTodoPhrase(phrase: string, open: TodoRow[]): TodoMatch {
  const needle = norm(phrase);
  if (!needle) return { kind: "none" };
  const matches = open.filter((todo) => {
    const hay = norm(todo.text);
    if (!hay) return false;
    // A one-character phrase only hits an exact to-do, not every text that contains it.
    if (needle.length < 2) return hay === needle;
    if (hay.includes(needle)) return true;
    // The boss said the whole to-do inside a longer sentence.
    return hay.length >= 2 && needle.includes(hay);
  });
  if (matches.length === 1) return { kind: "one", todo: matches[0] };
  if (matches.length > 1) return { kind: "many", todos: matches };
  return { kind: "none" };
}
