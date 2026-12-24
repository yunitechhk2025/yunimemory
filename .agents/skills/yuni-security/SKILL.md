---
name: yuni-security
description: Review Yuni permissions on customer evidence, tools, history, reports and private delivery.
---

# Yuni Security

Read src/customer/access.ts, src/intelligence/owner.ts, monitor.ts and src/conversation/delivery.ts for the affected flows. Compare authenticated read-only admin, current boss, revoked boss, unrelated sender and scheduled job scopes. Verify owner epoch, grant, sender, source, trigger and delivery window at use time. Exercise denial and revocation with fictional fixtures in scripts/orchestrator-check.ts and scripts/delivery-check.ts. Confirm diagnostics contain no customer data. Keep the customer archive read-only.
