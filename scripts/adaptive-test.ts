import assert from "node:assert/strict";
import test from "node:test";
import { inferredPreference, type Preferences } from "./reference/feedback-styles.ts";

test("later signals select and retire a stricter confirmation policy", () => {
  const prefs: Preferences = {length:{active:"detailed"}};
  const step = (short:boolean) => inferredPreference(prefs,short ? "short" : "detailed").length?.active;
  step(true);
  assert.equal(step(true),"short");
  step(false);
  assert.equal(step(false),"detailed");
  step(true);
  assert.equal(step(true),"detailed");
  assert.equal(step(true),"short");
  step(false);
  assert.equal(step(false),"detailed");
});

test("expired scores cannot delay a later switch", () => {
  const prefs: Preferences = { length: { active: "detailed" } };
  for (const style of ["short", "short", "detailed", "detailed", "short"] as const) {
    inferredPreference(prefs, style, 1);
  }
  const later = 1 + 30 * 86400000;
  inferredPreference(prefs, "short", later);
  assert.equal(prefs.length?.active, "detailed");
  inferredPreference(prefs, "short", later);
  assert.equal(prefs.length?.active, "short");
});
