# Find a customer conversation

An admin can locate a customer by a message and read the corrected order in context.

## Sub-features

- `customers-empty` distinguishes an empty result from a failed request.
- `customers-search` finds a word from a saved message.
- `customers-thread` shows three messages in order.

## How to get to it (user POV)

Open the default admin page, choose Customers from another page, choose Settings → Open customers, or visit `/admin/?view=customers`.

## Driving it with Playwright

Preconditions:

- The doctor sees Alex VIP and Mina Lake. Alex has three messages.
- **Search.** Run `.agents/skills/verify-yuni/scripts/verify.mjs customers`. Each entry uses Search conversations. Entering `missing-zebra` displays No matching chats. Entering `notebooks` leaves only Alex VIP.
- **Read.** The helper opens the Alex VIP button. Check the three bubbles in `#messages` for 20 notebooks, the colour question and the correction to 30 green notebooks.
- **Proof.** Compare each `customers-*-empty`, `-search` and `-thread` pair. Anonymous thread access must return 401. No message is sent.

## Gotchas

Customer messages are read-only. A missing correction or visible group invalidates the run. The application refreshes the directory periodically, so wait for the specific result.
