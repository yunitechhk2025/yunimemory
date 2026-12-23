import { isNumberADisplay, numberADigits } from "./number-a.ts";

export const SENSITIVE_ATTACHMENT = "[Sensitive attachment blocked]";
export const UNSCREENED_ATTACHMENT = "[Attachment could not be safely processed]";

const hkId = /(?<![A-Z0-9])[A-Z]{1,2}[ \t.-]*\d(?:[ \t.-]*\d){5}[ \t]*\(?[0-9A]\)?(?![A-Z0-9])/giu;
const cardCandidate = /(?<!\d)\d(?:[\s.\-]{0,2}\d){12,18}(?!\d)/gu;
const groupedCard = /(?<!\d)\d{4}(?:[\s.-]+\d{4}){3}(?!\d)/gu;
const labelledId = /((?:\b(?:id|identification)\s*(?:number|no\.?|#)|(?:身份證|身分證|身份证)(?:號碼|号码|號|号)?)[\s:#：=]{0,8}(?:is\s+|[是為为]\s*)?)(?=[A-Z0-9() .-]*\d)[A-Z]{0,3}\d(?:[ .()-]?\d){5,17}[Xx]?\)?(?![A-Z0-9])/giu;
const labelledCard = /((?:card\s*(?:number|no\.?|#)|(?:信用卡|銀行卡|银行卡|信用咭)(?:號碼|号码|卡號|卡号|號|号)?|卡號|卡号)[\s:#：=]{0,8}(?:is\s+|[是為为]\s*)?)\d(?:[\s.\-]{0,2}\d){8,22}(?!\d)/giu;
const cardCode = /((?:\b(?:cvv2?|cvc2?|cid|security code|exp(?:iry|iration)?(?: date)?)\b|安全碼|安全码|有效期)[\s:#：=]{0,8}(?:is\s+|[是為为]\s*)?)\d{2,4}(?:[ \t]*[/.-][ \t]*\d{2,4})?(?!\d)/giu;
const passport = /((?:\bpassport(?:\s+(?:number|no\.?))?|護照號碼|护照号码|護照號|护照号)[\s:#：=]{0,8}(?:is\s+|[是為为]\s*)?)(?=[A-Z0-9]*\d)[A-Z0-9]{5,15}(?![A-Z0-9])/giu;

function luhn(value: string): boolean {
  const digits = value.replace(/\D/g, "");
  let sum = 0;
  for (let i = digits.length - 1; i >= 0; i--) {
    const digit = Number(digits[i]);
    const doubled = (digits.length - i) % 2 === 0 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

export function redactSensitive(input: string): string {
  const normalized = input.normalize("NFKC").replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, "");
  const redacted = normalized
    .replace(labelledCard, "$1[CARD REMOVED]")
    .replace(groupedCard, "[CARD REMOVED]")
    .replace(cardCode, "$1[CARD DETAIL REMOVED]")
    .replace(passport, "$1[ID REMOVED]")
    .replace(cardCandidate, (candidate) => luhn(candidate) ? "[CARD REMOVED]" : candidate)
    .replace(hkId, "[ID REMOVED]")
    .replace(labelledId, "$1[ID REMOVED]");
  return redacted === normalized ? input : redacted;
}

export function looksLikeSensitiveDocument(text: string): boolean {
  return redactSensitive(text) !== text ||
    /(?:\bpassport\b|identity card|travel document|credit card|debit card|\bcvv\b|\bcvc\b|身份證|身分證|身份证|護照|护照|信用卡|銀行卡|银行卡)/iu.test(text);
}

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}
function objects(value: unknown): RecordValue[] {
  return Array.isArray(value) ? value.map(object) : [];
}
function plain(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function clean(value: unknown): string | undefined {
  return typeof value === "string" ? redactSensitive(value) : undefined;
}

function sanitizeMessage(raw: RecordValue): RecordValue {
  const type = plain(raw.type) ?? "unknown";
  const msg: RecordValue = {
    id: plain(raw.id),
    from: plain(raw.from),
    to: plain(raw.to),
    timestamp: plain(raw.timestamp),
    type,
    context: { id: plain(object(raw.context).id),
      ...(object(raw.context).forwarded === true || object(raw.context).frequently_forwarded === true ? {forwarded:true} : {}) },
  };
  const part = object(raw[type]);
  if (type === "text") msg.text = { body: clean(part.body) };
  if (type === "button") msg.button = { text: clean(part.text) };
  if (type === "interactive") {
    msg.interactive = {
      button_reply: { title: clean(object(part.button_reply).title) },
      list_reply: { title: clean(object(part.list_reply).title) },
    };
  }
  if (["image", "audio", "video", "document", "sticker"].includes(type)) {
    msg[type] = { id: plain(part.id), mime_type: plain(part.mime_type), caption: clean(part.caption) };
  }
  return msg;
}

function historyMessages(history: unknown): RecordValue[] {
  const business = numberADigits;
  return objects(history).flatMap(chunk => objects(chunk.threads).flatMap(thread => {
    const customer = plain(thread.id);
    if (!customer || !/^[1-9][0-9]{5,19}$/.test(customer) || customer === business) return [];
    const messages = objects(thread.messages).flatMap(raw => {
      if (!plain(raw.id) || !/^[0-9]{9,10}$/.test(plain(raw.timestamp) ?? "")) return [];
      const inbound = raw.from === customer && (raw.to == null || raw.to === business);
      const outbound = raw.from === business && raw.to === customer;
      if (!inbound && !outbound) return [];
      return [sanitizeMessage(raw)];
    });
    return messages.length ? [{ id: customer, messages }] : [];
  }));
}

export function sanitizeWebhook(
  payload: unknown,
  acceptsPhone: (phoneNumberId: string | undefined) => boolean,
  humanPhone?: string,
): { entry: { changes: RecordValue[] }[] } {
  return {
    entry: objects(object(payload).entry).map((entry) => ({
      changes: objects(entry.changes).flatMap((change): RecordValue[] => {
        const value = object(change.value);
        const metadata = object(value.metadata);
        const phoneNumberId = plain(metadata.phone_number_id);
        if (!acceptsPhone(phoneNumberId)) return [];
        const isHuman = Boolean(humanPhone && phoneNumberId === humanPhone);
        const display = metadata.display_phone_number;
        if (isHuman && display != null && !isNumberADisplay(display)) return [];
        if (change.field === "history" || value.history !== undefined) {
          if (!isHuman || display == null || change.field !== "history") return [];
          const threads = historyMessages(value.history);
          if (!threads.length) return [];
          return [{ field: "history", value: {
            metadata: { phone_number_id: phoneNumberId, display_phone_number: plain(metadata.display_phone_number) },
            history: [{ threads }],
          } }];
        }
        return [{ value: {
          metadata: {
            phone_number_id: phoneNumberId,
            display_phone_number: plain(metadata.display_phone_number),
          },
          contacts: objects(value.contacts).map((contact) => ({
            wa_id: plain(contact.wa_id),
            profile: { name: clean(object(contact.profile).name) },
          })),
          messages: objects(value.messages).map(sanitizeMessage),
          message_echoes: objects(value.message_echoes).map(sanitizeMessage),
          statuses: objects(value.statuses).map((status) => ({
            id: plain(status.id),
            status: plain(status.status),
            timestamp: plain(status.timestamp),
            recipient_id: plain(status.recipient_id),
          })),
        } }];
      }),
    })).filter((entry) => entry.changes.length > 0),
  };
}
