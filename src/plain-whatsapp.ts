// Agent-number WhatsApp text, cleaned just before send.
// Asterisks and heading hashes look like raw markdown in the chat, so they go.
// A hash inside an http(s) URL is kept, so a Google Doc link still opens.

const URL_RE = /https?:\/\/\S+/gi;

function count(value: string, char: string): number {
  return value.split(char).length - 1;
}

// Sentence punctuation and markdown closers stuck to the end of a link.
// A ")" stays when it closes a "(" that is part of the URL itself.
function peelTrail(raw: string): { url: string; suffix: string } {
  let url = raw;
  while (url.length > "https://".length && trailingCloser(url)) url = url.slice(0, -1);
  return { url, suffix: raw.slice(url.length) };
}

function trailingCloser(url: string): boolean {
  const last = url.at(-1) ?? "";
  if (!/[)\].,;:!?。，、；：！？】」』>"'*）]/.test(last)) return false;
  if (last === ")" && count(url, "(") >= count(url, ")")) return false;
  if (last === "）" && count(url, "（") >= count(url, "）")) return false;
  return true;
}

// A heading mark is the hashes plus the spaces beside them.
// Glued hashes drop out and do not leave a new space behind.
function stripHeadingHashes(line: string): string {
  return line.replace(/[ \t]*#+[ \t]*/g, (mark) => (/\s/.test(mark) ? " " : "")).trim();
}

function publicNames(text: string,simplified:boolean) {
  const chinese = /\p{Script=Han}/u.test(text);
  return text.replace(/(?<![a-z0-9])(?:number[\s_-]*([ab])|(?:號碼|号码)\s*([ab])|([ab])\s*(?:號碼|号码))(?![a-z0-9])/giu,
    (_, en, suffix, prefix) => (en ?? suffix ?? prefix).toUpperCase() === "A"
      ? simplified ? "客户对话" : chinese ? "客戶對話" : "customer chats"
      : simplified ? "与 Yuni 的对话" : chinese ? "與 Yuni 的對話" : "your chat with Yuni");
}

export function plainWhatsApp(text: string,simplified=false): string {
  const urls: string[] = [];
  const masked = text.replace(/\r\n?/g, "\n").replace(URL_RE, (raw) => {
    const { url, suffix } = peelTrail(raw);
    const token = `\u0000${urls.length}\u0000`;
    urls.push(url);
    return token + suffix;
  });
  const stripped = masked
    .replace(/\*/g, "")
    .split("\n")
    .map(stripHeadingHashes)
    .join("\n");
  const restored = publicNames(stripped,simplified).replace(/\u0000(\d+)\u0000/g, (_match, index: string) => urls[Number(index)] ?? "");
  return restored.replace(/\n{3,}/g, "\n\n").trim();
}
