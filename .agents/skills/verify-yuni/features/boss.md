# Ask by WhatsApp and inspect the agent reply

A boss asks for a saved-name count. The admin finds the question and Yuni’s single reply in WhatsApp chats.

## Sub-features

- `boss-inbound` rejects a bad signature and accepts a signed agent event.
- `boss-retry` handles duplicate delivery without a second answer.
- `boss-thread` checks the saved private reply in the protected viewer.

## How to get to it (user POV)

A boss texts Yuni on WhatsApp. An admin chooses AI Agent → WhatsApp chats, Settings → Open agent chats, or `/admin/?view=agent`, then selects Taylor Verify.

## Driving it with signed HTTP and Playwright

Preconditions:

- Taylor Verify has customer search access. Both the Graph receiver and model are local fixtures.
- **Ask.** Run `.agents/skills/verify-yuni/scripts/verify.mjs boss`. The helper posts the same VIP question as the preview to `/webhook/agent`. Expect 401 with no stored event, then two 200 acknowledgements for one signed message ID.
- **Read.** The helper opens Taylor Verify through each viewer entry. Compare `boss-*-inbox` and `-thread` with the authenticated message list. The thread shows the question and “1 contact.” Anonymous access must return 401.
- **Prove delivery.** Require one read, one reaction and one text to the boss at the mock boundary, two message rows, and one replied run with sent delivery.

## Gotchas

The customer archive phone cannot send replies. A placeholder, duplicate reply or missing delivery receipt fails this journey. Local acceptance does not prove handset delivery.
