# Working in Yuni Memory

Yuni Memory records WhatsApp conversations and runs Yuni's customer and boss assistant on the agent number. Start with the [task-to-code map](agent.md#find-the-code-for-a-task) in [agent.md](agent.md).

## Start here

- After every revision, refresh the local Yuni Memory app before reporting completion. Identify the checkout serving the app, reload or restart it as needed using its existing local configuration, and verify that the updated page or endpoint works. Preserve local data and linked sessions. Report any refresh or verification failure.
- See the [LLM Wiki](llm-wiki.md) for the task-to-code graph, channel definitions, and verification map.

- Run from the repository root. Use Node.js 22.18+ and npm. Node runs the TypeScript entry point directly, so keep ESM `.ts` imports and erasable TypeScript syntax. Use `npm run check` to type-check and run the standalone and isolated integration tests.
- Use `npm ci` to install dependencies and `docker compose up -d db` for the local PostgreSQL instance. Set `DATABASE_URL` using [.env.example](.env.example), then run `npm run dev`. For webhook testing, use an isolated database and the local mock endpoints in [scripts/simulate.ts](scripts/simulate.ts).
- Put schema changes in [db/schema.sql](db/schema.sql). Startup applies this file to both fresh and existing databases. Keep schema statements repeatable and preserve older rows, including the linked-phone `legacy` session.
- Keep secret values out of source control, logs, and admin responses. Use key hints in the UI. Treat raw payloads, message history, model inputs, QR codes, and linked auth files as private data.

## Invariants

- Design both wikis for Yuni’s agent first. Give the agent compact, question-relevant evidence with source, speaker, time and uncertainty. Keep the human viewer useful for verification. Preserve sender, conversation and boss-grant boundaries.
- WaChi is a separate vendor app. Link the existing Number A WhatsApp Business phone in the Yuni Memory admin console. Only Number B uses Yuni Memory’s Meta app in production. Keep WaChi out of Yuni Memory setup and deployment.
- Number A (**+852 6611 6071**, linked in Admin → Customers) is a read-only customer data source. Staff send messages directly in WhatsApp, and Yuni Memory archives their replies. Number B (**+852 5361 5061**, `WA_AGENT_PHONE_NUMBER_ID`) is the agent conversation and the only number Yuni Memory uses for outbound messages, reactions, and typing. Authorized users set rules and workflows through their agent conversation.
- Maintain a source-linked sales wiki for Number A. Yuni can use text, pictures, voice and video within the existing sender and boss permissions. Keep linked visual processing opt-in, exclude video originals from storage, and keep private lookup replies out of model history and diagnostics.
- Keep webhook acknowledgement fast. Verify the signature on the original bytes, then persist only sanitized changes for the two configured business phone IDs before returning HTTP 200. Apply the same phone ID check when processing older events. Apply this on both Cloud API numbers. After normalization commits, fire read-with-typing and one 👌 concurrently for each new agent inbound. Keep these Graph calls outside the transaction. Meta redelivery should reuse the stored message by WhatsApp message ID.
- Claim an agent batch with `agent_runs.trigger_message_id` before model calls or sends. Wait for pending local attachment screening before claiming the batch. Send one plain-text WhatsApp reply, including for multi-tool boss turns. Agent replies and scheduled briefs use the agent-number 24-hour service window.
- Yuni Memory is Yuni’s internal agent. Every boss can read and search the Number A customer archive from Number B by default, independently of Google. Keep the per-boss Number A search switch in Settings → Staff & permissions. Respect an explicit Off choice on label edits, restarts and deployments. Number A remains read-only. Other users cannot search across customers.
- For boss questions about customers, use Number A WhatsApp chats by default. Resolve the right customer, check dates and corrections, separate customer requests from staff commitments and ask when identity or evidence is unclear. Use Google only when explicitly requested for that lookup.
- Enable boss tools only for senders listed in `boss_numbers`. Google and to-do tools are offered when the shared Google account is connected. Clarify ambiguous targets before changing them.
- Gmail tools create recipient-free drafts. Keep Gmail send outside the tool set.
- Only the verified Number A companion can save direct customer conversations. Keep historical linked phones, generic pairing and generic linked-chat tools disabled. Preserve existing archive records and linked auth until a separate retention decision.
- Preserve Basic auth and the `X-Requested-With: yunimemory` guard on admin POST/DELETE routes. Keep the single HTML dashboard and its API routes in sync.
- Compact older turns as factual background without deleting original messages or summarizing pending media. Save standing boss preferences only from authorized current boss messages. Keep rules per boss and outside the history summary. Screen PDF text in memory. Cloud images and voice notes use the media archive. Agent picture requests and configured voice transcription can include original media. Screen captions and transcripts as text, and keep image bytes out of run diagnostics. Drive PDF reading has a separate implementation. When enabled, the agent number analyzes inbound MP4 clips with the dedicated Gemini video route after claiming the turn. Keep video bytes in memory and out of the media archive, diagnostics, and ordinary chat routes.
