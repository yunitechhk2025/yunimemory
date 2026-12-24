---
name: yuni-formal-verify
description: Check the finite permission and expiry model for Yuni follow-up state.
---

# Yuni Formal Verify

Run node --test scripts/focus-test.ts using the repository Node version. Review the generated cases against src/conversation/follow-up.ts. Report the explored state count, mismatched dimensions and counterexample on failure. This enumerates a bounded set of sender, conversation, grant, trigger, reply, quoted message and time states. It does not prove all delivery behavior. For SQL and concurrent delivery use scripts/delivery-check.ts through npm run check.
