# Working in Yuni Memory

Yuni Memory records WhatsApp conversations and runs Yuni's customer and boss assistant on the agent number. Read [agent.md](agent.md) for the architecture and knowledge diagrams, data model, operations, and implementation gaps.

## Start here

- Run from the repository root. Use Node.js 22.18+ and npm. Node runs the TypeScript entry point directly, so keep ESM `.ts` imports and erasable TypeScript syntax. Use `npm run typecheck` after code changes.
- Use `npm ci` to install dependencies and `docker compose up -d db` for the local PostgreSQL instance. Set `DATABASE_URL` using [.env.example](.env.example), then run `npm run dev`. For webhook testing, use an isolated database, empty linked-auth directory, and the local mock endpoints in [scripts/simulate.ts](scripts/simulate.ts).
- Put schema changes in [db/schema.sql](db/schema.sql). Startup applies this file to both fresh and existing databases. Keep schema statements repeatable and preserve older rows, including the linked-phone `legacy` session.
- Keep secret values out of source control, logs, and admin responses. Use key hints in the UI. Treat raw payloads, message history, model inputs, QR codes, and linked auth files as private data.

## Invariants

- The Cloud API agent number is **+852 5361 5061**. Keep its `WA_AGENT_PHONE_NUMBER_ID` assignment. The human number is **+852 6307 6218**. It records customer and staff messages and supports staff-initiated replies in `/admin`. Automatic replies, reactions, and typing belong to the agent number.
- Keep webhook acknowledgement fast. Verify the signature on the original bytes, then persist only the sanitized, allowlisted payload before returning HTTP 200. Apply this on both Cloud API numbers. After normalization commits, fire read-with-typing and one 👌 concurrently for each new agent inbound. Keep these Graph calls outside the transaction. Meta redelivery should reuse the stored message by WhatsApp message ID.
- Claim an agent batch with `agent_runs.trigger_message_id` before model calls or sends. Wait for pending local attachment screening before claiming the batch. Send one plain-text WhatsApp reply, including for multi-tool boss turns. Agent replies and scheduled briefs use the agent-number 24-hour service window.
- Enable boss tools only for senders listed in `boss_numbers`. Linked chat reads are available to bosses independently of Google. Google and to-do tools are offered when the shared Google account is connected. Clarify ambiguous targets before changing them.
- Gmail tools create recipient-free drafts. Keep Gmail send outside the tool set. The linked-phone logout notification is the sole automated email path and uses the fixed recipient in `sendLinkedPhoneLogoutMail`.
- Keep Baileys companions read-only at the chat level. Preserve their separation from Cloud API conversations, per-session deduplication, and existing auth layouts.
- Preserve Basic auth and the `X-Requested-With: yunimemory` guard on admin POST/DELETE routes. Keep the single HTML dashboard and its API routes in sync.
- Compact older turns as factual background without deleting original messages or summarizing pending media. Save standing boss preferences only from authorized current boss messages. Keep rules per boss and outside the history summary. Screen PDF text in memory. Cloud images and voice notes use the media archive. Agent picture requests and configured voice transcription can include original media. Screen captions and transcripts as text, and keep image bytes out of run diagnostics. Drive PDF reading has a separate implementation. Video understanding is outside the current scope.
