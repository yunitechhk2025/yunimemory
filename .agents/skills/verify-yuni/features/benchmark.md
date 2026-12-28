# Inspect and export the benchmark

An admin can inspect a saved fictional evaluation and download it without starting another model run.

## Sub-features

- `benchmark-case` finds a specific question and opens its expected plan.
- `benchmark-download` exports the complete report from a filtered view.

## How to get to it (user POV)

Choose AI Agent → Benchmark or open `/admin/?view=benchmark`.

## Driving it with Playwright

Preconditions:

- The saved report contains 500 cases including Y001. The authenticated benchmark API is available.
- **Find.** Run `.agents/skills/verify-yuni/scripts/verify.mjs benchmark`. Use Find a case to enter Y001. Open its summary and check Expected plan.
- **Export.** The helper clicks Download JSON and compares all 500 rows to `/admin/api/benchmark` for each entry.
- **Proof.** Inspect `benchmark-*-search`, `-download` and both saved JSON downloads. Expect no model or Graph calls. Anonymous access must return 401.

## Gotchas

Playwright locators reach the open shadow root. One visible search result still exports the full report. A missing snapshot or changed case set requires investigation before changing these expectations.
