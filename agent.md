# Yuni Memory architecture

[AGENTS.md](AGENTS.md) contains the short working instructions for coding agents. This guide maps the current implementation from entry points to stored data and external services.

The **Demo cases** workspace provides case-owned sources, drafts, quotes and follow-ups. See [Demo implementation and verification](YUNI_AI_DEMO_IMPLEMENTATION.md).

## How the pieces fit together

```mermaid
flowchart LR
    Meta["Meta Cloud API webhooks"] --> Server["Express webhook routes"]
    Server --> Filter["Local text screening"]
    Filter --> Events[("Sanitized webhook_events")]
    Events --> Worker["Ingest and worker loop"]
    Worker --> Cloud[("Cloud contacts, conversations, messages and receipts")]
    Worker --> Media["Local attachment screening"]
    Cloud --> View["ai_messages SQL view"]
    Media --> View
    View --> Agent["Agent batch and prompt"]
    Agent --> LLM["Chat routes and tool loop"]
    LLM --> Agent
    Agent --> Graph["WhatsApp Cloud API sends"]
    Agent --> Runs[("agent_runs")]
    Worker --> Graph
    Worker --> Briefs["Hong Kong boss briefs"]
    Briefs --> Graph
    Briefs --> Google["Google Calendar, Gmail and Drive"]
    Briefs --> Todos[("todos and brief delivery state")]
    LLM -->|"Boss turns"| Tools["Boss tools"]
    Tools --> Google
    Tools --> Todos
    Phones["Linked WhatsApp phones"] --> Baileys["Read-only Baileys sessions"]
    Baileys --> Linked[("Linked sessions, chats, aliases and messages")]
    Baileys --> Media
    Baileys -->|"Fixed-recipient logout alert"| Google
    Tools -->|"Stored chat reads"| Linked
    Admin["Admin dashboard and API"] --> Cloud
    Admin --> Events
    Admin --> Linked
    Admin --> Graph
    Admin --> Settings[("Model, boss, OAuth and brief settings")]
    Settings --> LLM
    Settings --> Tools
    Settings --> Briefs
    LLM --> Usage[("llm_usage")]
    Worker --> Usage
    Baileys --> Usage
    Admin --> Usage
```

The deployment runs Express, the webhook worker, and the Baileys sessions in one Node.js process. [db.ts](src/db.ts) owns the shared PostgreSQL pool and startup schema application. PostgreSQL stores Cloud API and linked-phone records in separate tables. Baileys credentials and Cloud voice and picture files sit on disk. PDF text is screened in memory. PostgreSQL queries and the `ai_messages` view supply the model's conversation context.

## Cloud API lifecycle

1. [server.ts](src/server.ts) applies [schema.sql](db/schema.sql), starts Express, then starts the linked-phone manager and worker. `GET /health` runs `SELECT 1`. `GET /webhook/:channel` handles Meta verification. The POST verifies the HMAC against the raw bytes, parses JSON, screens and allowlists fields, inserts the sanitized payload with its URL channel, returns HTTP 200, and wakes the worker.
2. [ingest.ts](src/ingest.ts) processes up to 100 queued events per pass, in ID order. Each event is normalized in a transaction. The business phone number ID takes priority over the webhook URL for routing. The URL can serve as a fallback when its channel has no configured phone ID. Inbound customer messages, staff echoes, and delivery receipts have distinct processing paths. Failed transactions leave the event available for operator retry after its error is cleared.
3. Once the transaction commits, [agent.ts](src/agent.ts) uses [whatsapp.ts](src/whatsapp.ts) to send the combined read-and-typing request and a separate 👌 reaction in parallel. Only newly inserted inbound messages on the configured agent number qualify. An in-memory per-recipient timer refreshes typing roughly every 20 seconds.
4. [worker.ts](src/worker.ts) refreshes typing, downloads Cloud voice notes and images for both numbers, screens PDF text locally, answers agent batches, then checks due briefs. The loop wakes on demand or polls after five seconds. Graph download retries use a growing delay and stop at five attempts.
5. The agent groups inbound messages after the latest claimed trigger for each qualifying conversation. It waits for pending attachment screening in that batch, then claims the latest inbound row via the unique `agent_runs.trigger_message_id`. Every claimed run advances the conversation watermark, including skipped and failed runs. A run outside the 24-hour window records a skip.
6. The model receives a token-budgeted conversation prompt through the trigger row and a bounded excerpt of the same contact's human-number conversation. [plain-whatsapp.ts](src/plain-whatsapp.ts) cleans up the reply, which is capped at 4,096 characters. A model failure uses the configured fallback text. Successful Graph sends are recorded as outbound messages, with run status and diagnostics in `agent_runs`. See [Conversation context and compaction](#conversation-context-and-compaction).

### Conversation context and compaction

The agent budgets WhatsApp prompts against `AGENT_CONTEXT_WINDOW_TOKENS`, which defaults to 32,768. Set it to the smallest context window among the enabled chat routes. The estimate includes role overhead, text, picture allowances and available tool definitions. Above 60%, Yuni summarizes older text and aims to keep the newest messages within 42% of the window, with room reserved for the summary. The former `AGENT_HISTORY_LIMIT` row cap is retired. `AGENT_HUMAN_HISTORY_LIMIT` still sets the staff background row limit (default 30, 0 disables), and staff background has its own token allowance.

Summaries in `conversation_summaries` cover one conversation and audience through a saved message ID. Compaction uses configured chat routes with a 12-second shared deadline and up to two chunks per reply. It receives screened same-conversation text with speaker and date labels. The newest messages retain their original text where they fit, and the WhatsApp vision path still offers recently attached pictures. If compaction fails or an archive takes several turns to process, the agent keeps answering with the recent history and any saved summary. Original conversation rows remain available in the archive. Runs in the dashboard show estimated initial context, summary status and provider-reported tokens when available.

Verified locally on 15 December 2026 with disposable PostgreSQL and mock providers. The checks covered 65 verbatim messages below budget, the exact 60% boundary, partial compaction and resume, pending PDFs, history isolation, WhatsApp redelivery, dashboard diagnostics and large tool results. The two-number media simulation also passed.

Both Cloud API numbers and linked phones apply local text redaction. The human number archives screened content for staff. The agent number supplies screened text to the model. A staff reply typed in the dashboard is rejected if it contains detected card or ID details. Staff replies sent independently from WhatsApp are screened when their echoes reach Yuni Memory.

Cloud voice notes and images are archived for both numbers. Configured transcription sends audio to Gemini or a Whisper-compatible API. The agent can send up to three recent JPEG, PNG, or WebP pictures up to 5 MiB each to a vision-capable chat route. The code screens captions and returned transcripts as text. Linked-phone voice transcription also uses the configured route. [local-media.ts](src/local-media.ts) continues to screen PDF text through Poppler, up to 20 pages. PDFs with no readable text, unsupported files, failed scans, and files above 8 MiB get a placeholder.

## What the system stores and what the model sees

```mermaid
flowchart LR
    Raw[("webhook_events")] -->|"Normalized by the worker"| Msg[("messages")]
    Contact[("contacts")] --> Conv[("conversations")]
    Conv --> Msg
    Msg --> CloudMedia[("media")]
    CloudMedia --> CloudText[("transcripts")]
    Msg --> Run[("agent_runs")]
    Msg --> View["ai_messages"]
    CloudText --> View
    View -->|"Recent agent history and same-contact human history"| Prompt["Customer or boss prompt"]
    Session[("linked_sessions")] --> Chat[("linked_chats")]
    Chat --> LinkedMsg[("linked_messages")]
    Alias[("linked_jid_aliases")] --> Chat
    LinkedMsg -->|"Explicit boss tool read"| Prompt
    Boss[("boss_numbers")] -->|"Sender authorization"| Prompt
    Boss --> Rules[("boss_rules")]
    Rules -->|"Standing preferences for this boss"| Prompt
```

| Data | Identity and use |
| --- | --- |
| `webhook_events` | Sanitized JSONB inbox, URL channel, processing time and error. Retrying clears the error. Message and receipt uniqueness constrain duplicate effects. |
| `contacts`, `conversations`, `messages` | Contact is unique by WhatsApp ID. A conversation is unique by business phone number ID and contact. Cloud messages dedupe globally by WhatsApp message ID. Messages retain direction, sender type, source, quote reference, and sanitized JSON. |
| `message_status_events` | Delivery history dedupes by WhatsApp message ID, status, and occurrence time. Receipts may arrive independently of the stored message. |
| `media`, `transcripts`, `ai_messages` | One Cloud media row per message and one transcript per media/model. The view selects the latest transcript and falls back to body, caption, or button text. Screened PDFs add text or a placeholder to the message body. Cloud voice and picture originals are retained in the media archive. |
| `agent_runs` | One run per batch trigger with prompt, reply, status, error, latency, usage, and optional reply-message link. |
| `linked_sessions`, `linked_chats`, `linked_messages`, `linked_jid_aliases` | Chats are keyed by session and JID. Linked messages dedupe by session and WhatsApp message ID. The numeric chat ID is used by admin and boss tools. JID aliases are session-scoped. Screened attachment text lives on linked message rows. |
| `linked_logout_alerts` | Durable pending/sent tracking, with one pending alert per linked session. The sending path reconciles pending rows with saved registration state at startup. |
| `boss_numbers`, `boss_rules`, `google_account`, `todos` | Allowlisted senders, per-boss standing rules, a shared Google OAuth account, and a shared to-do list. |
| `brief_settings`, `brief_deliveries` | Schedule toggles and one delivery record per brief kind, boss WhatsApp ID, and Hong Kong date. |
| `llm_routes`, `app_settings`, `transcribe_config`, `llm_usage` | Model routing, environment-route priority, legacy transcription configuration, and provider usage observations. |

The sanitized webhook inbox supports re-normalizing inbound and echo data. Outbound sends, filesystem media, linked-phone records, OAuth settings, and model run data have their own persistence paths.

## Models, boss tools, and briefs

- [llm.ts](src/llm.ts) tries enabled routes by ascending priority. The `LLM_*` environment route joins the order when a URL and key are configured. Its default priority is `1000`, adjustable in the dashboard. Both provider types use OpenAI-compatible chat completions. A tool-enabled turn can run up to six tool rounds, then request final text. A valid `ask_clarifying_question` call ends the turn with the question. The next inbound uses normal conversation history to continue.
- [sensitive.ts](src/sensitive.ts) screens card number patterns, labelled security codes and expiry dates, HKID formats, and labelled passport numbers. The chat client screens text again before provider requests. Detection can miss atypical or incomplete values. Use a separate channel for legitimate payment or ID collection.
- [boss-tools.ts](src/boss-tools.ts) controls tool descriptions and dispatch. Allowlisted senders get linked chat reads. When Google is connected, the offered tools include Calendar, Gmail drafts, Drive, to-dos, and meeting notes. Ordinary customer turns use the customer system prompt with conversation context. Boss instructions add Hong Kong date context and ambiguity handling to the prompt.
- [google.ts](src/google.ts) owns OAuth and provider calls. Calendar creates events without inviting guests. Updating or cancelling an event with attendees can notify them. Gmail supports reads and recipient-free drafts, including threaded replies. Drive lists and reads files and converts supported PDFs and Office files through temporary Google-native copies. Meeting notes create one Google Doc and add action items through [todos.ts](src/todos.ts). [todo-match.ts](src/todo-match.ts) resolves completion phrases and lets the tool ask when several items fit.
- [briefs.ts](src/briefs.ts) runs inside the worker. The daily 08:30 Hong Kong brief defaults on and includes the day's calendar, recent unread mail, and open to-dos. The optional Friday 18:00 wrap defaults off and covers Monday's calendar and open to-dos. [hk-time.ts](src/hk-time.ts) supplies Hong Kong date logic. [brief-text.ts](src/brief-text.ts) builds structured facts, including overlapping appointments and possible travel time between different locations. A model can rephrase the facts into Cantonese. If phrasing fails validation, the worker uses the original facts. An expired or missing agent-number service window records a skip for the day.
- [usage.ts](src/usage.ts) collects tokens and audio duration where providers report them. The admin totals combine per-call rows with older run and transcript rows only when those rows lack captured usage. It shows Hong Kong month and lifetime totals with model list-price estimates where known.

### Standing boss rules

[boss-rules.ts](src/boss-rules.ts) recognizes English and Chinese memory signals such as “remember,” “going forward,” “記住,” and “以後” on the agent number. Clear standalone rules can be saved without asking the model. An ambiguous “remember the rules” can refer to one recent directive or prompt a short clarification. The model has tools to save, list, update, and forget a rule. Mutations require a matching current boss message, and rule text must come from the boss's original words. Linked chats, staff history, and model tool output may inform an answer but cannot authorize a write.

Rules are persisted in PostgreSQL per boss WhatsApp number, loaded for subsequent boss turns, and available independently of Google. Each boss can save up to 20 rules of up to 400 characters. Recurring preferences remain subject to the app's system instructions and permissions. Recognized sensitive values and temporary instructions are excluded. Ordinary customer prompts never receive the rules or memory tools.

## Linked phones

[linked-device.ts](src/linked-device.ts) manages up to five Baileys companions. The original phone uses the root of `LINKED_AUTH_DIR` under session ID `legacy`. Added phones persist independently under `phones/<id>/`. The app exposes pairing, session status, history sync and disconnect from the Linked device tab.

- A session wires connection, credential, chat, contact, and message events. Live messages and backlog use separate queues. Supported media is read into bounded memory and the screened result is written back to the linked record. The socket wrapper blocks chat sends, read receipts, presence, and other listed mutations.
- WhatsApp private LIDs and phone-number JIDs can represent the same chat. The alias and folding code merges stored data within a session, and rescanning an already known phone can absorb its old session. Contact sync records saved names and WhatsApp profile names. Stored chat search matches name tokens and phone-number suffixes. Multiple matches prompt the boss for a choice.
- The admin's history sync asks an open phone for contact names and recent history using already stored messages as anchors. The boss's linked tools query the stored archive. The boss chat read caps output at 40 messages and about 12,000 characters.
- Logout or disconnect can create a persistent alert and send a Gmail message to the fixed address in `sendLinkedPhoneLogoutMail`, with a replacement QR if available. This path is independent of the assistant's draft tools.

## Administration and deployment

| Entry point | Purpose |
| --- | --- |
| [admin.ts](src/admin.ts) and [admin.html](src/admin.html) | Basic-auth router and the plain HTML dashboard. Tabs cover chats, webhook errors and replay, agent runs, usage, models, linked devices, and Boss & Google. Mutations use the dashboard request header. Cloud media downloads also require admin auth. |
| `/admin/google/connect` and `/admin/google/callback` | OAuth flow with a 10-minute, in-memory, one-use state. The exact registered callback must match the host, using HTTP on localhost and HTTPS otherwise. A Node restart clears outstanding state. |
| [config.ts](src/config.ts) and [.env.example](.env.example) | Environment config. `DATABASE_URL` is mandatory. A channel needs both verify token and app secret to accept webhooks. Phone IDs and access tokens control routing and outbound work. Empty `ADMIN_PASSWORD` disables the admin router. |
| [Dockerfile](Dockerfile), [docker-compose.yml](docker-compose.yml), and [production Compose](deploy/docker-compose.prod.yml) | Node 22 runtime with `ffmpeg` in the app image. Local Compose starts PostgreSQL 17. Production persists `pgdata`, `media`, and `linked_auth`; its app port binds to loopback, default 3920. |
| [deploy.sh](deploy/deploy.sh), [host Nginx templates](deploy/nginx/host/), and [Deploy workflow](.github/workflows/deploy.yml) | GitHub Actions can deploy on pushes to `main` or on manual dispatch over SSH. Host Nginx terminates TLS and proxies to the app, with Certbot webroot provisioning as needed. The deployment checks local and origin HTTPS health, then the workflow checks public health. The active host-Nginx script requires `MTLS=off`. |
| [Diagnose Nginx](.github/workflows/diagnose-nginx.yml) and [Report deploy host](.github/workflows/report-deploy-host.yml) | Manual operations workflows for inspecting the host and app routing. |

## Local verification

From the repository root, create a local environment based on [.env.example](.env.example) with the local database URL. With Node.js 22.18+ and Docker available, run the following.

```sh
npm ci
npm run typecheck
docker compose up -d db
npm run dev
```

For the mock flow, use disposable data, dummy credentials for both channels, and a fresh PostgreSQL database. Set `GRAPH_BASE_URL` and `LLM_BASE_URL` to `http://localhost:4010`, clear `GRAPH_API_VERSION`, and use an empty `LINKED_AUTH_DIR`. Run `npm run simulate` after starting the app. The simulator checks both channels, attachment screening, redelivery, and the text sent to a fake model. With a local admin password and dummy transcription settings, it also verifies that a staff reply containing a card number is rejected.

Before rolling this out to existing data, review historical webhooks, media, transcripts, logs, and backups under the applicable retention policy. This change leaves those records in place. WhatsApp and linked phones can retain the original messages in their own systems.

## Current gaps and failure boundaries

- The company facts section in [agent-system.md](prompts/agent-system.md) is a placeholder.
- Text PDFs contribute screened text. The human number archives pictures, and the agent number can read them through a vision model. Video understanding is outside the current scope. Drive PDF text uses the Google tool path.
- Batch claims prevent automatic re-sends for an already claimed trigger. A process exit after a run claim can leave it in `running`. Briefs also claim before Graph sends and remove the claim on a caught send error. A process exit between claim and send can leave a brief recorded as sent. These are separate database and provider operations.
- The boss tool registry selects the definitions offered to the model. The dispatcher uses a shared runner. Once a tool has been invoked, the route runner stops on failure to avoid repeating writes.
