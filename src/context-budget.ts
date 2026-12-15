import type { ChatMessage } from "./llm.ts";

export const ESTIMATED_IMAGE_TOKENS = 2048;

function tokenUnits(character: string): number {
  const codePoint = character.codePointAt(0)!;
  if (codePoint < 128) return 1;
  if (codePoint < 2048) return 4;
  if (codePoint < 65536) return 6;
  return 8;
}

// Conservative, provider-independent estimates. One unit is a third of a token.
export function estimateTextTokens(text: string): number {
  let units = 0;
  for (const character of text) units += tokenUnits(character);
  return Math.ceil(units / 3);
}

export function fitTextTokens(text: string, budget: number): string {
  if (budget < 1) return "";
  const marker = "\n[Text shortened]";
  const markerUnits = estimateTextTokens(marker) * 3;
  const maxUnits = budget * 3;
  let at = 0;
  let safeEnd = 0;
  let units = 0;
  for (const character of text) {
    units += tokenUnits(character);
    if (units > maxUnits) return safeEnd ? text.slice(0, safeEnd) + marker : text.slice(0, at);
    at += character.length;
    if (units + markerUnits <= maxUnits) safeEnd = at;
  }
  return text;
}

export function estimateMessageTokens(message: ChatMessage): number {
  const content = Array.isArray(message.content)
    ? message.content.reduce((sum, part) =>
      sum + (part.type === "text" ? estimateTextTokens(part.text) : ESTIMATED_IMAGE_TOKENS), 0)
    : estimateTextTokens(message.content ?? "");
  return 8 + content
    + (message.tool_calls ? estimateTextTokens(JSON.stringify(message.tool_calls)) : 0)
    + (message.tool_call_id ? estimateTextTokens(message.tool_call_id) : 0);
}

export function estimatePromptTokens(messages: ChatMessage[], tools?: object[]): number {
  return 16 + messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
    + (tools?.length ? 128 + estimateTextTokens(JSON.stringify(tools)) : 0);
}
