# Yuni Memory LLM Wiki

A working reference for coding agents building and maintaining Yuni Memory. Read [AGENTS.md](AGENTS.md) for repository instructions and [agent.md](agent.md) for architecture, release procedures, and local work in progress. This page maps tasks to code, records the boundaries that changes must preserve, and identifies checks to run.

## Product definition

- **Number A · +852 6307 6218.** The read-only customer data source. Yuni Memory reads and archives eligible business conversations here for customer context.
- **Number B · +852 5361 5061.** The conversation channel for the Yuni agent. Users chat with it here. Authorized users can teach it standing rules and set up workflows and preferences.

See [Number A and Number B](agent.md#number-a-and-number-b) for the release behavior and recall limits. The [read-only change](https://github.com/yunitechhk2025/yunimemory/pull/3) removes dashboard sends through Number A and preserves archive reads and staff echoes.

## Start here

1. Run `git status --short --branch` and identify the branch and worktree before editing. Start releases from the verified base and keep unrelated drafts out of the diff.
2. For production questions, find the latest **successful Deploy** run on `main`. Compare its exact SHA with the revision you inspect. Use workflow logs to verify runtime settings relevant to the question.
3. Find the workflow in the code map below. Trace it from the entry point through authorization, data reads and writes, side effects, and tests. Coding-agent instructions live in `AGENTS.md`. Customer behavior starts in `prompts/agent-system.md`, with boss permissions implemented in the application.
4. For a bug fix, add a machine-enforced regression check using the existing toolchain. When feasible, show that it fails before the fix and passes after it. Use synthetic data and mocked providers.

## Verified production baseline before the session release

Verified December 20, 2026 against production commit `d8fb446`. The deployed refactor separates HTTP assembly from worker startup and groups the conversation, dashboard, case, and Google modules. The latest release adds reply preferences and role-specific feedback review. Its deployment verified public health, configuration for both WhatsApp Business channels, the retired linked archive endpoint returning 404 with admin authentication, and voice transcription configuration. These checks establish runtime configuration and health. Use separate evidence for live message delivery or model behavior. [Production deployment](https://github.com/yunitechhk2025/yunimemory/actions/runs/50628493931)

| Surface | Scope at `d8fb446` |
| --- | --- |
| WhatsApp Business agent, **+852 5361 5061** | Archives eligible business messages and sends agent replies, typing indicators, and reactions. Allowlisted bosses have additional tools and case commands. |
| WhatsApp Business human, **+852 6307 6218** | Archives eligible customer messages and staff echoes. Authenticated dashboard operators can send staff replies on this number. |
| Linked-phone archive | Old records and auth data are retained separately. Companion startup, pairing and sync routes, and boss-linked-chat tools are retired in production. Earlier business replies or summaries may still contain excerpts. |
| Video analysis | The session release includes opt-in Gemini Hydrogen analysis for inbound MP4 on the agent number. Activation requires the dedicated production secret. [Video PR](https://github.com/yunitechhk2025/yunimemory/pull/2) |
| Desktop workspace | At the time of writing, the original checkout is based on `da20ab7` and contains local drafts. Some paths and older linked-phone behavior differ from the deployed tree. The code links below are pinned to `d8fb446`. |

## How a turn moves through the system

1. Express verifies the webhook signature against the original body. It filters for the configured WhatsApp Business phone IDs and stores a sanitized inbox payload before acknowledgement. The URL chooses the verification credential. The phone ID determines which business channel owns each event.
2. The worker normalizes contacts, conversations, messages, media references, and receipts. A conversation belongs to a business phone ID and contact. A WhatsApp message ID deduplicates Cloud API deliveries. On a new agent inbound, acknowledgements happen after the transaction commits.
3. The worker prepares relevant attachments and configured voice transcription. The agent waits for pending media in its batch, claims the latest inbound message in `agent_runs`, and checks the 24-hour service window before model work and sending.
4. The agent assembles same-conversation history and bounded same-contact staff background. Conversation summaries are scoped by conversation and audience. Boss status comes from the sender allowlist. Eligible reply preferences, explicit boss rules, and admin-approved role defaults have separate storage and logic.
5. Model routes run in priority order. Customer turns use normal conversation context, and boss turns can use authorized tools. The agent sends one plain-text reply, archives the outgoing message, and records the run. Eligible feedback jobs classify a screened current message using the answering route and a fixed set of labels. The admin dashboard can review aggregate suggestions by role. [Webhook and ingest](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/app.ts) · [Conversation agent](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/conversation/agent.ts) · [Feedback jobs](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/learning.ts)

## Code map

Follow a path from left to right to find its entry point, authorization boundary, and implementation in this release. The dotted lines point to the checks that cover each path.

```mermaid
flowchart LR
    webhook["POST /webhook/:channel"] -->|"Signature and business phone ID"| inbox["app.ts and ingest.ts<br/>Sanitized inbox and business messages"]
    inbox -->|"Agent number and one claim per batch"| turn["conversation/agent.ts<br/>History, model routing, and reply"]
    turn -->|"Allowlisted boss"| boss["boss-tools.ts and boss-rules.ts<br/>Authorized tools and standing rules"]
    dashboard["/admin"] -->|"Basic auth and write guard"| staff["admin/conversations.ts<br/>Read-only customer archive"]
    dashboard -->|"Basic auth and write guard"| cases["cases/service.ts and store.ts<br/>Case data, revisions, and files"]
    turn -->|"Boss /demo command and case ownership"| cases
    turn -->|"Eligible reply and screened follow-up"| feedback["learning.ts and reply-preferences.ts<br/>Private preferences and role-level review"]
    inbox -.-> simulation["scripts/simulate.ts"]
    turn -.-> simulation
    boss -.-> simulation
    staff -.-> simulation
    cases -.-> caseSmoke["scripts/demo-cases-smoke.ts"]
    feedback -.-> feedbackChecks["scripts/learning-check.ts<br/>scripts/reply-preferences-check.ts"]
```

| Task | Start with | Then inspect | Verify |
| --- | --- | --- | --- |
| Startup, schema, HTTP wiring | [`src/server.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/server.ts), [`src/app.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/app.ts) | [`db/schema.sql`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/db/schema.sql), `src/db.ts`, `src/config.ts`, Dockerfile | `npm run check` |
| Webhooks, redelivery, receipts | [`src/ingest.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/ingest.ts) | `src/sensitive.ts`, `src/integrations/whatsapp.ts`, `webhook_events`, `messages`, `message_status_events` | Two-number simulation |
| Pictures, voice, PDFs | [`src/worker.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/worker.ts) | `src/local-media.ts`, `src/transcribe.ts`, `src/conversation/history.ts`, `media`, `transcripts` | Type check and two-number simulation |
| Reply behavior, summaries, routes | [`src/conversation/agent.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/conversation/agent.ts), [`prompts/agent-system.md`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/prompts/agent-system.md) | `src/conversation/history.ts`, `src/context-budget.ts`, `src/llm.ts`, `conversation_summaries`, `agent_runs` | Two-number simulation and a focused prompt or history fixture |
| Boss permissions, tools, briefs | [`src/boss-tools.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/boss-tools.ts), [`src/boss-rules.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/boss-rules.ts) | `src/google.ts`, `src/integrations/google/`, `src/todos.ts`, `src/briefs.ts`, `boss_numbers`, `boss_rules`, delivery claims | Boss authorization and standing-rule cases in the two-number simulation |
| Reply preferences and team review | [`src/reply-preferences.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/reply-preferences.ts), [`src/learning.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/learning.ts) | `src/feedback-styles.ts`, `feedback_jobs`, admin `/api/learning` | `scripts/reply-preferences-check.ts` and `scripts/learning-check.ts` through the integration runner |
| Staff dashboard and Number A archive | [`src/admin.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/admin.ts), [`src/admin.html`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/admin.html) | `src/admin/conversations.ts`, `src/admin/settings.ts`, `src/admin/request.ts` | HTTP unit test and two-number simulation |
| Demo Cases and case file ownership | [`src/cases/admin-routes.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/cases/admin-routes.ts), [`src/cases/whatsapp-command.ts`](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/cases/whatsapp-command.ts) | `src/cases/service.ts`, `store.ts`, `sources.ts`, `workflows.ts`, `src/admin/cases.js` | Case workflow and format tests, plus the Demo Cases smoke test |

## Access control and workflow parity

| Change area | Preserve and verify |
| --- | --- |
| Conversation reads and generated context | Verify the caller and the owning contact or conversation. Keep business phone ID, conversation, and audience in scope. Test intended reads and denial for a different contact or role. Test background work and stored summaries as well as the visible request. |
| Staff and boss access | Dashboard requests use Basic auth. Admin POST and DELETE routes require `X-Requested-With: yunimemory`. A WhatsApp boss is authorized via the current `boss_numbers` allowlist. Case access additionally checks ownership for bosses, including source and generated file reads. Admin case access is intentionally broader. |
| Chat and case actions | The dashboard can edit cases, upload and fetch files. Boss WhatsApp commands can create a case, link a quoted message from the authorized conversation, or show status. Keep validation in shared services where semantics overlap, including ownership, file type, and size. Test stale revisions for edits that require them. |
| Outbound text | Yuni Memory sends only on Number B, within its 24-hour service window and with a 4,096-character text cap. Staff reply directly in WhatsApp on Number A. Verify staff echoes are screened and archived, the old dashboard send path is unavailable, and Number B still replies. |
| Media | Both business numbers archive image and audio originals under the worker's 25 MiB download cap. The vision path accepts JPEG, PNG and WebP up to 5 MiB per image. Case sources have a separate 6 MiB limit. Local document screening has an 8 MiB cap. Compare the stage and action before treating a difference as drift. Check exact size limits and handling of unsupported formats. |
| Model, Google, and diagnostics | Boss Google and to-do tools use a configured shared workspace. Gmail tools produce recipient-free drafts. Treat raw inbox records, prompt diagnostics, case files, credentials, QR codes, and media as private. Text screening covers recognized values. Raw image or audio media can reach configured providers in their supported flows. |

Two boundaries merit attention when changing related code. Human-channel background is selected by the same contact and the `human` channel but the query does not explicitly require the current human phone ID. The boss tool list is gated by Google connection, while dispatch uses a shared runner. These are source-review findings, with no production record exposure established. Add focused authorization checks and regressions if either boundary changes. [Staff context](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/conversation/agent.ts) · [Tool registration and dispatch](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/src/boss-tools.ts)

## Verification and release

```sh
npm ci
npm run check
```

Use Node.js 22.18+ from the release checkout. The full check runs `npm run typecheck`, `npm run test:unit`, and `npm run test:integration`. The integration runner creates disposable PostgreSQL databases, runs learning and preference checks, the case smoke test, and the signed two-number simulation, then cleans up. It uses mock providers. With Docker unavailable, use the runner's `YUNI_TEST_DATABASE_URL` option with a disposable loopback PostgreSQL server. [Integration runner](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/scripts/test-integration.ts) · [Pull-request workflow](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/.github/workflows/check.yml)

Before releasing, confirm that the tested tree matches the merge candidate and check the exact deployed SHA in the Deploy log. Verify public health and relevant runtime configuration, including the two business-channel IDs and the retired archive route when changing intake or permissions. Document mocked checks and live checks separately. Merges to `main` can trigger production deployment. [Deploy workflow](https://github.com/yunitechhk2025/yunimemory/blob/d8fb446/.github/workflows/deploy.yml)

## Updating this wiki

Update the affected entry when a workflow moves, a permission or limit changes, or a release changes what is live. Pin production evidence to an exact SHA, include the verification date and link, and label drafts separately. Keep operating details in `agent.md`, enforcement in tests or CI, and examples synthetic.
