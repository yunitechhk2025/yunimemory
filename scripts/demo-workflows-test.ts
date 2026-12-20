import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateQuote, clarify, editIntake, household, meeting } from "../src/cases/workflows.ts";
import { exportDocx, exportXlsx, inspectOffice } from "../src/cases/formats.ts";

const source = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const fields = [{ sourceId: source, key: "area", value: "100", confirmed: true },
  { sourceId: source, key: "count", value: "3.5", confirmed: true }];
const prices = [{
  id: source, name: "rates.xlsx", sha256: "demo",
  sheets: [{ name: "Rates", cells: [{ ref: "B2", value: "2.25" }, { ref: "B3", value: "12", formula: "A3*2" }] }],
}];
const base = { item: "visit", label: "Site visit", quantityField: "count", sourceId: source, sheet: "Rates", cell: "B2" };

test("each case confirms its own fields and retains the selected source", () => {
  assert.throws(() => editIntake([], fields, new Set([other])), /outside this case/);
  const updated = editIntake(fields, [{ key: "count", value: "2", sourceId: other, confirmed: false }], new Set([source, other]));
  assert.equal(updated.length, 2);
  assert.equal(updated.find(field => field.key === "count")?.sourceId, other);
  assert.deepEqual(clarify(updated, ["count", "area"]), ["Please confirm count for this case."]);
});

test("quote traces rates, respects strict thresholds, and rounds to cents", () => {
  const quote = calculateQuote({ rules: [
    { ...base, when: { field: "area", op: "gte", value: "100" } },
    { ...base, cell: "B3", when: { field: "area", op: "lt", value: "100" } },
    { ...base, item: "travel", group: "separate", optional: true },
  ] }, fields, prices);
  assert.equal(quote.status, "draft");
  assert.equal(quote.lines[0].amount, "7.88");
  assert.equal(quote.lines[0].price.cell, "B2");
  assert.equal(quote.lines[0].quantitySourceId, source);
  assert.deepEqual(quote.scenarios.map(item => item.total), ["7.88", "0.00"]);
});

test("conflicts, absent facts and unreviewed caches withhold the total", () => {
  const conflict = calculateQuote({ rules: [base, base] }, fields, prices);
  assert.equal(conflict.scenarios[0].total, null);
  assert.match(conflict.issues.join(), /Conflicting/);
  const formula = calculateQuote({ rules: [{ ...base, cell: "B3" }] }, fields, prices);
  assert.equal(formula.status, "needs_review");
  assert.match(formula.issues.join(), /cached formula/);
  const noPrice = calculateQuote({ rules: [{ ...base, cell: "B9" }] }, fields, prices);
  assert.equal(noPrice.status, "needs_review");
  assert.throws(() => calculateQuote({ rules: [{ ...base, sourceId: other }] }, fields, prices), /outside this case/);
  const missing = calculateQuote({ rules: [base], markupField: "markup" }, fields, prices);
  assert.equal(missing.scenarios[0].total, null);
});

test("household translations keep staff rule IDs and budgets use decimal arithmetic", () => {
  const rules = [{ id: "R1", text: "Staff rule", private: false }, { id: "P1", text: "Private preference", private: true }];
  const data = household({ rules, translations: [{ language: "bn", rules: [{ id: "R1", text: "নিয়ম" }] }],
    shopping: [{ name: "Eggs", budget: 0.1 }, { name: "Bread", budget: 0.2 }] });
  assert.deepEqual(data.translations[0].rules.map(r => r.id), ["R1"]);
  assert.equal(data.budgetHKD, "0.30");
  assert.throws(() => household({ rules, translations: [{ language: "bn", rules: [{ id: "P1", text: "Private" }] }] }), /staff rule IDs/);
  const localized = household({ rules, menu: [{ meal: "Rice", date: "2026-12-16" }], shopping: [{ name: "Rice", budget: 10 }],
    menuTranslations: [{ language: "tl", menu: [{ id: "M1", meal: "Kanin" }], shopping: [{ id: "S1", name: "Bigas" }] }] });
  assert.equal(localized.menuTranslations[0].menu[0].meal, "Kanin");
  assert.equal(localized.shopping[0].budget, "10.00");
});

test("meeting leaves unknown owners and dates empty and validates dates", () => {
  const minutes = meeting({ notes: "Tender discussion", actions: [{ id: "F1", action: "Check scope" }] });
  assert.deepEqual(minutes.actions[0], { id: "F1", action: "Check scope", owner: "", due: "", status: "open" });
  assert.throws(() => meeting({ notes: "Test", actions: [{ id: "F1", action: "Test", due: "2026-02-29" }] }), /Invalid due date/);
});

test("generated documents round-trip in their actual Office formats", () => {
  const rows = inspectOffice("xlsx", exportXlsx([{ name: "Prices", rows: [["=untrusted()", 0.3]] }]));
  assert.deepEqual(rows.sheets?.[0].cells.map(cell => [cell.value, cell.formula]), [["=untrusted()", undefined], ["0.3", undefined]]);
  const doc = inspectOffice("docx", exportDocx("Meeting", "廣東話 বাংলা"));
  assert.match(doc.text, /廣東話 বাংলা/);
});
