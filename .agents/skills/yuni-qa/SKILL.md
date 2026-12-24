---
name: yuni-qa
description: Refresh the offline Yuni customer QA dataset and check the admin and boss handlers with fictional fixtures.
---

# Yuni Qa

Read AGENTS.md. Run npm run check with Node 22.18+ and the isolated test harness in scripts/test-integration.ts. Never reuse an application database. Extend scripts/orchestrator-check.ts or the relevant generator with independent expected facts. Include same-name ambiguity, time changes, one-time preview focus, permission revocation and owner changes as applicable. Inspect data/qa/customer-qa.html and related JSON files. Distinguish simulated plans and replies from actual provider results. Keep private records out of exports.
