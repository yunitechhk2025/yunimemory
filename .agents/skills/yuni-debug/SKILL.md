---
name: yuni-debug
description: Investigate wrong Yuni answers, missed follow-ups, transcript problems or a private reply marker.
---

# Yuni Debug

Confirm the serving worktree and commit. Follow agent.md and trace the relevant input through src/conversation/agent.ts or src/admin/agent-chat.ts, then src/intelligence/model.ts, evidence.ts, orchestrator.ts and src/conversation/delivery.ts. Compare the plan, evidence scope, selected language and delivery state. A private history marker alone cannot establish the recipient's answer. Use sanitized stage diagnostics. Reproduce with fictional inputs on both paths in scripts/orchestrator-check.ts. Show the regression failing before a fix when feasible and run npm run check after it.
