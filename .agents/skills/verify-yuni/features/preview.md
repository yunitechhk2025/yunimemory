# Ask Yuni in the console

An admin can preview a customer lookup and clear the conversation without sending a WhatsApp message.

## Sub-features

- `preview-count` distinguishes saved names from profile names and groups.
- `preview-reset` removes the displayed turns.
- `preview-guards` checks the 4,096-character UI limit and API rejection above the limit.

## How to get to it (user POV)

Choose AI Agent in the header, choose Chat with Yuni from another AI Agent tab, or open `/admin/?view=ask`. Use Send or press Enter.

## Driving it with Playwright

Preconditions:

- The seeded directory contains exactly one direct chat with VIP in the saved name.
- **Ask.** Run `.agents/skills/verify-yuni/scripts/verify.mjs preview`. Locate Message Yuni and ask “How many contacts have VIP in their saved WhatsApp name?” The helper uses `#askSend` and Enter on separate visits.
- **Verify.** Require HTTP 200 from `/admin/api/agent-chat` and “1 contact.” in Yuni’s visible response. Compare `preview-*-question` and `-reply`. New chat must empty the log.
- **Check boundaries.** The same command verifies 403 without the requested-with header, 400 for 4,097 characters, and no Graph requests or Cloud messages.

## Gotchas

The planner and writer are simulated. A 503, stale bubble or missing model call is a failure. A successful preview cannot establish live Gemini accuracy or authorize a write.
