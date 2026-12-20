import { redactSensitive } from "../sensitive.ts";

export class DemoError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DemoError("Expected an object.");
  return value as Record<string, unknown>;
}

export function list(value: unknown, name: string, maximum = 100): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) throw new DemoError(`${name} must be a list of up to ${maximum} entries.`);
  return value;
}

export function clean(value: unknown, name: string, maximum = 1000): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    throw new DemoError(`${name} must contain 1–${maximum} characters.`);
  }
  return redactSensitive(value.trim());
}

export function optional(value: unknown, name: string, maximum?: number): string {
  return value == null || value === "" ? "" : clean(value, name, maximum);
}

export function id(value: unknown, name = "ID"): string {
  if (typeof value !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)) throw new DemoError(`Invalid ${name}.`);
  return value.toLowerCase();
}

function key(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(value)) throw new DemoError(`Invalid ${name}.`);
  return value;
}

export function day(value: unknown, name: string): string {
  if (value == null || value === "") return "";
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new DemoError(`Invalid ${name}.`);
  const date = new Date(value + "T00:00:00.000Z");
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new DemoError(`Invalid ${name}.`);
  return value;
}

function unique(values: string[], label: string): void {
  if (values.length !== new Set(values).size) throw new DemoError(`Duplicate ${label}.`);
}

export type IntakeField = { key: string; value: string; sourceId: string; confirmed: boolean };
export function editIntake(previous: IntakeField[], input: unknown, sourceIds: Set<string>): IntakeField[] {
  const updates = list(input, "fields", 40).map((value) => {
    const field = record(value);
    const sourceId = id(field.sourceId, "source ID");
    if (!sourceIds.has(sourceId)) throw new DemoError("A field references a source outside this case.");
    return { key: key(field.key, "field name"), value: clean(field.value, "field value"), sourceId,
      confirmed: field.confirmed === true };
  });
  unique(updates.map(field => field.key), "field");
  const merged = new Map(previous.map(field => [field.key, field]));
  for (const update of updates) merged.set(update.key, update);
  if (merged.size > 80) throw new DemoError("A case supports up to 80 intake fields.");
  return [...merged.values()];
}

export function clarify(fields: IntakeField[], required: string[]): string[] {
  const confirmed = new Set(fields.filter(field => field.confirmed).map(field => field.key));
  return [...new Set(required)].filter(name => !confirmed.has(name)).map(name => `Please confirm ${name} for this case.`);
}

type Sheet = { name: string; cells: { ref: string; value: string; formula?: string; sharedFormulaRef?: string }[] };
export type PricingSource = { id: string; name: string; sha256: string; sheets?: Sheet[] };

function scaled(value: unknown, digits: number): bigint | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const raw = String(value).trim();
  if (!/^\d{1,9}(?:\.\d{1,6})?$/.test(raw)) return null;
  const [whole, fraction = ""] = raw.split(".");
  if (fraction.length > digits) return null;
  return BigInt(whole + fraction.padEnd(digits, "0"));
}

function moneyLabel(cents: bigint): string {
  const raw = cents.toString().padStart(3, "0");
  return raw.slice(0, -2) + "." + raw.slice(-2);
}

type QuoteLine = {
  item: string; label: string; group: string; optional: boolean; quantity: string;
  rate: string; amount: string; quantitySourceId: string;
  price: { sourceId: string; filename: string; sha256: string; sheet?: string; cell?: string; formula?: string; sharedFormulaRef?: string; note?: string };
};

export function calculateQuote(input: unknown, fields: IntakeField[], sources: PricingSource[]) {
  const payload = record(input);
  const rules = list(payload.rules, "rules", 80).map(value => {
    const rule = record(value);
    const when = rule.when == null ? null : record(rule.when);
    return {
      item: key(rule.item, "price item"), label: clean(rule.label, "price label"),
      group: key(rule.group ?? "base", "scenario"), quantityField: key(rule.quantityField, "quantity field"),
      sourceId: id(rule.sourceId, "price source ID"), sheet: optional(rule.sheet, "sheet name", 31) || null,
      cell: optional(rule.cell, "cell reference", 12) || null, note: optional(rule.note, "manual price confirmation"),
      rate: typeof rule.rate === "number" ? rule.rate : optional(rule.rate, "manual rate", 16),
      optional: rule.optional, confirmed: rule.confirmed === true, confirmCached: rule.confirmCached === true,
      when: when && { field: key(when.field, "condition field"), op: clean(when.op, "condition operator", 3),
        value: typeof when.value === "number" ? when.value : clean(when.value, "condition value", 16) },
    };
  });
  if (!rules.length) throw new DemoError("Add at least one pricing rule.");
  const lookup = new Map(fields.filter(field => field.confirmed).map(field => [field.key, field]));
  const available = new Map(sources.map(source => [source.id, source]));
  const required = list(payload.required ?? [], "required fields", 30).map(item => key(item, "required field"));
  const issues = new Set(clarify(fields, required));
  const lines: QuoteLine[] = [];
  const totals = new Map<string, bigint>();
  const matched = new Set<string>();
  const eligible = new Set<string>();
  for (const rule of rules) {
    const item = key(rule.item, "price item");
    const group = key(rule.group ?? "base", "scenario");
    const compound = group + "/" + item;
    eligible.add(compound);
    const label = clean(rule.label, "price label");
    if (rule.optional != null && typeof rule.optional !== "boolean") throw new DemoError("Optional must be true or false.");
    if (rule.when != null) {
      const condition = record(rule.when);
      const conditionKey = key(condition.field, "condition field");
      const value = scaled(lookup.get(conditionKey)?.value, 6);
      const limit = scaled(condition.value, 6);
      if (limit == null || !["gte", "lt", "eq"].includes(String(condition.op))) throw new DemoError("A rule condition needs gte, lt or eq and a non-negative number.");
      if (value == null) {
        issues.add(`Confirm the numeric field ${conditionKey} before applying ${label}.`);
        continue;
      }
      const matches = condition.op === "gte" ? value >= limit : condition.op === "lt" ? value < limit : value === limit;
      if (!matches) continue;
    }
    if (matched.has(compound)) {
      issues.add(`Conflicting rules for ${compound}. Choose one applicable rule.`);
      continue;
    }
    matched.add(compound);
    const quantityField = key(rule.quantityField, "quantity field");
    const quantityFact = lookup.get(quantityField);
    const quantity = scaled(quantityFact?.value, 6);
    if (quantity == null || !quantityFact) {
      issues.add(`Confirm the numeric field ${quantityField} for ${label}.`);
      continue;
    }
    const source = available.get(id(rule.sourceId, "price source ID"));
    if (!source) throw new DemoError("A pricing rule references a source outside this case.");
    const price: QuoteLine["price"] = { sourceId: source.id, filename: source.name, sha256: source.sha256 };
    let rate: bigint | null;
    if (rule.sheet != null || rule.cell != null) {
      const sheet = clean(rule.sheet, "sheet name", 31);
      const cell = clean(rule.cell, "cell reference", 12).toUpperCase();
      if (!/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(cell)) throw new DemoError("Invalid workbook cell reference.");
      const entry = source.sheets?.find(item => item.name === sheet)?.cells.find(item => item.ref === cell);
      price.sheet = sheet;
      price.cell = cell;
      if (entry?.formula) price.formula = entry.formula;
      if (entry?.sharedFormulaRef) price.sharedFormulaRef = entry.sharedFormulaRef;
      rate = scaled(entry?.value, 2);
      if ((entry?.formula || entry?.sharedFormulaRef) && rule.confirmCached !== true) {
        issues.add(`Verify the cached formula result at ${sheet}!${cell} before using it.`);
        continue;
      }
    } else {
      rate = scaled(rule.rate, 2);
      price.note = optional(rule.note, "manual price confirmation");
      if (rule.confirmed !== true || !price.note || source.sheets) {
        issues.add(`Confirm the manual rate and its source for ${label}. Workbook rates require a sheet and cell.`);
        continue;
      }
    }
    if (rate == null) {
      issues.add(`No usable rate for ${label} in this case's source.`);
      continue;
    }
    const amount = (quantity * rate + 500_000n) / 1_000_000n;
    if (!totals.has(group)) totals.set(group, 0n);
    if (rule.optional !== true) totals.set(group, totals.get(group)! + amount);
    lines.push({ item, label, group, optional: rule.optional === true, quantity: quantityFact.value,
      rate: moneyLabel(rate), amount: moneyLabel(amount), quantitySourceId: quantityFact.sourceId, price });
  }
  for (const compound of eligible) if (!matched.has(compound)) issues.add(`No applicable rule for ${compound}.`);
  const markupField = payload.markupField == null ? null : key(payload.markupField, "markup field");
  const markupFact = markupField ? lookup.get(markupField) : undefined;
  const markup = markupField ? scaled(markupFact?.value, 2) : 0n;
  if (markup == null) issues.add("Confirm the markup percentage for this case.");
  const scenarios = [...totals].map(([group, subtotal]) => ({
    group, subtotal: moneyLabel(subtotal),
    total: issues.size ? null : moneyLabel(subtotal + (subtotal * (markup ?? 0n) + 5000n) / 10_000n),
  }));
  return { currency: "HKD", status: issues.size ? "needs_review" : "draft", issues: [...issues], lines, scenarios,
    markup: { field: markupField, sourceId: markupFact?.sourceId ?? null, percentage: markup == null ? null : moneyLabel(markup) }, rules };
}

export function household(input: unknown) {
  const payload = record(input);
  const rules = list(payload.rules, "rules").map((value) => {
    const rule = record(value);
    if (typeof rule.private !== "boolean") throw new DemoError("Set private to true or false for each rule.");
    return { id: key(rule.id, "rule ID"), text: clean(rule.text, "rule", 2000), private: rule.private };
  });
  unique(rules.map(rule => rule.id), "rule ID");
  const staff = rules.filter(rule => !rule.private);
  const translations = list(payload.translations ?? [], "translations", 4).map((value) => {
    const translation = record(value);
    if (!["yue", "tl", "id", "bn"].includes(String(translation.language))) throw new DemoError("Language must be yue, tl, id or bn.");
    const entries = list(translation.rules, "translated rules").map(entry => {
      const item = record(entry);
      return { id: key(item.id, "rule ID"), text: clean(item.text, "translated rule", 2000) };
    });
    unique(entries.map(entry => entry.id), "translated rule ID");
    if (entries.length !== staff.length || entries.some(entry => !staff.some(rule => rule.id === entry.id))) {
      throw new DemoError("Each translation must contain exactly the staff rule IDs.");
    }
    return { language: String(translation.language), rules: staff.map(rule => entries.find(entry => entry.id === rule.id)!) };
  });
  unique(translations.map(t => t.language), "translation language");
  const menu = list(payload.menu ?? [], "menu", 30).map((value) => {
    const meal = record(value);
    return { date: day(meal.date, "meal date"), meal: clean(meal.meal, "meal name"), recipe: optional(meal.recipe, "recipe", 4000) };
  });
  let shoppingTotal = 0n;
  const shopping = list(payload.shopping ?? [], "shopping").map((value) => {
    const item = record(value);
    const cents = scaled(item.budget, 2);
    if (cents == null) throw new DemoError("Enter a non-negative shopping budget per item in HKD.");
    shoppingTotal += cents;
    return { name: clean(item.name, "item name"), location: optional(item.location, "shopping location"), budget: moneyLabel(cents) };
  });
  const menuTranslations = list(payload.menuTranslations ?? [], "menu translations", 4).map((value) => {
    const translation = record(value);
    if (!["yue", "tl", "id", "bn"].includes(String(translation.language))) throw new DemoError("Language must be yue, tl, id or bn.");
    const meals = list(translation.menu, "translated meals", 30).map(item => {
      const entry = record(item);
      return { id: key(entry.id, "meal ID"), meal: clean(entry.meal, "translated meal"), recipe: optional(entry.recipe, "translated recipe", 4000) };
    });
    const items = list(translation.shopping, "translated shopping items").map(item => {
      const entry = record(item);
      return { id: key(entry.id, "shopping item ID"), name: clean(entry.name, "translated shopping item"),
        location: optional(entry.location, "translated shopping location") };
    });
    const reorder = <T extends { id: string }>(entries: T[], size: number, prefix: string) => {
      const order = Array.from({ length: size }, (_, index) => `${prefix}${index + 1}`);
      unique(entries.map(entry => entry.id), "translated meal or shopping ID");
      if (entries.length !== size || entries.some(entry => !order.includes(entry.id))) {
        throw new DemoError("Menu translations must contain exactly the saved meal and shopping IDs.");
      }
      return order.map(item => entries.find(entry => entry.id === item)!);
    };
    return { language: String(translation.language), menu: reorder(meals, menu.length, "M"), shopping: reorder(items, shopping.length, "S") };
  });
  unique(menuTranslations.map(item => item.language), "menu translation language");
  return { rules, translations, menu, menuTranslations, shopping, budgetHKD: moneyLabel(shoppingTotal) };
}

export function meeting(input: unknown) {
  const payload = record(input);
  const actions = list(payload.actions ?? [], "actions").map((value) => {
    const item = record(value);
    const status = item.status ?? "open";
    if (!["open", "in_progress", "closed"].includes(String(status))) throw new DemoError("Invalid follow-up status.");
    return { id: key(item.id, "action ID"), action: clean(item.action, "action"), owner: optional(item.owner, "owner"),
      due: day(item.due, "due date"), status: String(status) };
  });
  unique(actions.map(item => item.id), "action ID");
  return { date: day(payload.date, "meeting date"), notes: clean(payload.notes, "minutes", 20_000), actions,
    decisions: list(payload.decisions ?? [], "decisions").map(value => clean(value, "decision")),
    questions: list(payload.questions ?? [], "open questions").map(value => clean(value, "question")) };
}
