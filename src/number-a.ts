export const numberADisplay = "+852 6611 6071";
export const numberADigits = numberADisplay.replace(/\D/g, "");

export function isNumberADisplay(value: unknown): boolean {
  return typeof value === "string" && value.replace(/\D/g, "") === numberADigits;
}

const local = numberADigits.slice(3);
const alias = new RegExp(String.raw`(?<!\d)(?:\+?852[\s-]*)?${local.slice(0, 4)}[\s-]*${local.slice(4)}(?!\d)`, "u");

export function normalizeNumberAAlias(text: string): string {
  return text.replace(alias, "Number A");
}

export const numberASession = "number-a-" + numberADigits;

export function isNumberADevice(jid?: string | null): boolean {
  return new RegExp("^" + numberADigits + "(:[0-9]+)?@s[.]whatsapp[.]net$").test(jid ?? "");
}
