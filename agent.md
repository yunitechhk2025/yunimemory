# Yuni Memory architecture

[AGENTS.md](AGENTS.md) contains the short working instructions for coding agents. This guide maps the current implementation from entry points to stored data and external services.

The business-only archive was verified locally on 18 December 2026 with disposable PostgreSQL and mock providers. The two-number simulation checked signed batches, unconfigured phone IDs, replay, both business number receipts, and blocked linked-history access for bosses and admins. The deployment workflow verifies both runtime channel configurations and checks the retired archive route when admin is enabled.

The **Demo cases** workspace provides case-owned sources, drafts, quotes and follow-ups. See [Demo implementation and verification](YUNI_AI_DEMO_IMPLEMENTATION.md).

## Current agent structure

**27 December 2026 · Customer topic search**

The previous activity count could not represent a search term. It returned nine contacts for a fictional topic present in two conversations after passing all 500 earlier handler cases. The shared planner now distinguishes terms in synced direct messages, messages from the customer, messages from the team and synced saved names. Membership and WhatsApp groups have no verified source in this lookup. A name containing a term does not establish membership.

The evidence query groups by eligible phone after checking the archive grant. It tests the full stored message text, including available transcripts, with a case-insensitive literal substring search in the requested Hong Kong date range. It excludes AI visual descriptions. Admin directory search intentionally covers more fields, including names and media descriptions. A negative result means no matching stored text, including when a chat lacks readable text. The subject retains the selection for follow-ups and pagination. The verifier must agree with the requested selection before releasing a count or list. A rejected answer may still leave a turn unanswered.

Run `npm run check` to rebuild `data/qa/customer-qa.topics.json` on fictional inputs. The cases exercise both read-only preview and simulated boss turns, a disabled reader, opposite speakers, repeated and late mentions, date changes, no matches and a negative list across pages. The release model suite adds seven end-to-end checks using fictional records.

**27 December 2026 · Synced WhatsApp names**

Authorized customer lists show the synced contact label first, then distinct profile and verified business names in parentheses, followed by the last four phone digits. If a label is missing, the list uses the available names. List labels are shortened. Ask “What name is Alex saved under and what is their WhatsApp profile name?” for a field-by-field lookup. The separate profile and saved name columns remain available to the admin customer directory.

The shared planner uses the `names` topic. The server reads current fields from an eligible direct chat after checking archive access, including on follow-ups. A profile name alone cannot select a customer. Use a unique saved name, a unique first word of at least two letters, a full international number with + or an authorized previous subject. The writer and verifier receive references for the name fields. The server substitutes screened labels after verification and another authorization check. Sent answers remain subject to the existing admin reply history policy.

The linked account supplies these labels. They cannot establish who saved a name, a legal identity, or what a separate personal phone contains. The sync may omit a field or supply a display name in the contact field. Separate WhatsApp Business notes and phone address book notes are outside this lookup.

On 27 December the original implementation returned only a verified business name for a three-name fixture. The revised admin and simulated WhatsApp cases in `data/qa/customer-qa.contact-names.json` cover distinct names, rename during a follow-up, missing fields, redaction, ambiguous and profile-only matches and group exclusion. The handler test also checks a disabled boss. The Gemini conversation suite checks English and Cantonese using fictional records.

**27 December 2026 · Contact list completeness, local work based on `e9735ac`**

The deployed planner treated every request for all names as 30. The query imposed the same ceiling, and the verifier only compared the response with that page. The previous 40-name test expected 30 even when 32 were available. The old decoder also rejected an explicit all value.

The revised planner distinguishes `listSize: "all"`, an exact quantity, and an unspecified size (eight by default). A date range is independent. Customer access must be enabled. A configured history limit below the standard 30 still caps a page. At the standard setting or above, authorized name lists use the single-message budget. Raw history, wiki retrieval and report analysis retain their own limits. No new delivery channel is used.

For admin preview and boss replies the server uses the same ordered contacts and screened labels. One verified placeholder expands after authorization, one label per line. The model receives aggregate facts and the display scope. The server reserves space for introductory text within 4,096 UTF-16 units. When needed it drops optional aliases before paging. Explicit requests for both names retain aliases. Individual labels can still be shortened. If paging is necessary the writer gets the reason, page size, total and remaining count. Continue advances by the actual rows shown. Newly inserted messages with larger IDs cannot reorder a continuing list. Existing-row edits, deletions or name changes may still affect results.

Admin focus is single use and WhatsApp focus is tied to sender, grant, conversation and delivery. Both expire after 15 minutes or a restart. Run `npm run check` to rebuild `data/qa/customer-qa.list-sizes.json` and `data/qa/customer-qa.complete-lists.json` on fictional contacts. The configured Gemini checks in `npm run test:model:release` include a count followed by a request for all 120 contacts, a numeric request above 30 and continuation in Chinese.

**25 December 2026 · Hybrid execution by default**

A single planner handles intent. Direct answers, customer queries, office tools, personal rules and read-only previews keep their native paths. The [LangGraph workflows](src/intelligence/workflow.ts) handle report proposals, confirmations, cancellations and claimed report execution. Each invocation has isolated control state. Business records, generated messages, owner identifiers and grant values stay outside graph state. No second provider or model router is required.

PostgreSQL stores the durable checkpoints. A trusted boss instruction produces a minimal proposal in `agent_runs.rule_pending`. The worker reads a confirmation only from the preceding delivered exchange and checks that same proposal again during the write, with a 15-minute expiry and current owner, conversation and archive grant. The original proposal supplies the parameters. A cancellation needs a complete job identifier. Existing pending proposals remain usable within their original lifetime.

A scheduled run claims a unique report and slot in `yuni_report_runs`. It checks scope, gathers evidence, verifies the draft and checks access and the service window again immediately before sending. An uncertain send stays unknown for that slot. There is no automatic native retry after a graph error. The authenticated benchmark displays the active execution mode. The deployment check requires hybrid and an anonymous denial. To temporarily restore native execution, set `YUNI_EXECUTION_MODE=native` in the app environment and restart it. Remove the override before the next hybrid release.

**25 December 2026 · Intelligence benchmark and evidence selection, local work based on `13b1ffa`**

The authenticated admin view **AI Agent → Benchmark** shows the last saved fictional evaluation. The read-only JSON endpoint is `/admin/api/benchmark`. The benchmark script and report share the admin authentication and no-store policy. The console cannot start evaluations, call a provider or write a job from this view.

The [500 questions and expected plans](scripts/intelligence/cases.ts) cover nine categories. Some questions repeat with different prior context, contact names or time periods. A passing model case means that the plan met the listed field checks. The questions use a common set of templates. These measurements do not establish an overall business answer accuracy, hallucination rate, or delivery latency.

- `npm run check` exercises admin preview and simulated boss voice turns with injected decisions, real database queries and independent expected records. It also tests 50 archive-disabled turns. The [handler checks](scripts/intelligence/handlers.ts) verify speakers, dates, identity, absence of evidence, restricted sources, disconnected tools and pending schedules. The comparison against `b126d9e` used the same harness. The old version passed 480 of 500. Twelve cases omitted a visible tied leader and eight reused an unresolved lookup's topic on the next named status request. Both handlers now require all visible leaders for a volume tie. An explicit topic takes priority during clarification. The writer and verifier use the same distinction between activity in either direction and two-way exchanges.
- The planner requests a topic and metric on the first turn. Incomplete named Gemini plans are retried. An explicit schedule plan marked as a write with a missing instruction or time gets one structured review. Consent, current owner, archive grant, a pending proposal and separate confirmation remain necessary for persistence. The simulated release checks reproduced the missing topic and incomplete schedule before the fixes.
- [Workflow controls](scripts/intelligence/workflow.ts) compare direct execution, LangGraph and a hybrid policy on the 50 tool case IDs using simulated receipts. The graph persists opaque task IDs and approval state to a disposable PostgreSQL database. It recreates the graph before resume, verifies the caller scope and uses a unique receipt. The scheduled subset uses graph checkpoints in hybrid mode. Timings include local database work. These controls test interruption and isolation independently of the wording of a tool request. The experimental PostgreSQL checkpointer is a development dependency. The live workflow uses the application’s existing PostgreSQL tables.
- The separate billable `npm run benchmark:model` uses the official Gemini evaluation environment and a disposable PostgreSQL server as described under Verification. `-- --sample` selects 50 deterministic cases. `-- --resume` continues an interrupted run on the same evaluation version, retains previous transport failures and does not retry scored mismatches. A mismatch produces a nonzero exit. Inspect `data/qa/intelligence-model.json` even on failure. The version identifies the main decision, evidence and dataset files. It is separate from the Git commit.
- After reviewing a complete run, `npm run benchmark:snapshot` saves the report in `src/admin/intelligence.json`. The offline build regenerates `data/qa/customer-qa.intelligence.{html,json,csv}` and reuses dated provider measurements only for a matching evaluation version. The admin API serves the saved snapshot only. No credentials, real customer chats, model prompts, raw replies or application database are required by the viewer.

On 25 December 2026, evaluation `866f425dde` passed 500 of 500 offline cases, including all 50 archive-disabled checks. Gemini 4 Hydrogen matched 491 of 500 plans on first evaluation. Nine timeouts were recorded and all nine matched on resumption. The paired 50-case sample rose from 30 matches on `b126d9e` to 50. Median final planning time was 2.41 seconds. Each workflow mode passed 50 isolated controls. The separate Gemini release suite passed 26 checks. Eight additional synthetic conversations matched the expected facts, including the two-day offset and the two leaders with two messages each. That tie took 25.46 seconds end to end in the local harness. No live WhatsApp message was sent.

**25 December 2026 · First-turn date selection, based on `b126d9e`**

Deployment 96 stopped before switching revisions when a synthetic question about yesterday's most active customer used 30 days. Both official Gemini transports now require an explicit period on the first plan and on scope review. A missing or null period fails validation before retrieval and can be retried within the existing budget. The model uses `unspecified` for undated first turns. The server retains its report defaults, including the 30-day ranking and all-time customer list. Follow-ups use `unchanged` when appropriate. The new offline checks caught the old optional schema. Six local Gemini probes across admin preview and authorized boss contexts selected yesterday in Hong Kong for Mandarin, Cantonese and English. The release suite also checks the dates on three existing planner cases.

**25 December 2026 · Google GenAI SDK, local revision based on `fc4c401`**

The shared chat and speech clients select [the native adapter](src/gemini-native.ts) for permitted `gemini-*` routes on the exact official compatibility base URL. Existing saved routes, keys and priorities stay in place. Settings → AI models shows the effective connection on each model row. Select OpenAI-compatible and save to switch without restarting. Setting `GEMINI_TRANSPORT=compat` on the server locks compatibility mode until the override is removed and the process restarts. Custom endpoints keep the compatible request format. The independent video integration is unchanged. The native client pins the Google origin and method, blocks redirects and disables automatic tool execution and continuation. There is no race or automatic dual submission between transports.

The planner, writer, verifier, sales analysis, preference and consent decisions use JSON schemas with existing server-side validation. Follow-up plans select a date range explicitly or indicate that it stays unchanged. When the model marks a change as date-only, the server retains the prior report, direction, cohort and subject. It rejects conflicting actions or new targets. Hong Kong civil dates are computed locally. On Hydrogen the first planner, writer and brief-language attempts plus speech use low thinking. Retries, access decisions, tool execution and verification retain normal reasoning. The server validates and runs tools. Each workspace round checks the current owner before and after model work and checks access when collecting results. Function signatures stay in memory for the exchange. Partial or blocked candidates cannot trigger a tool or supply a transcript.

Voice notes tagged OGG or Opus up to 15,000,000 bytes are submitted inline. A format rejection (400 or 415) permits one conversion to WAV within the same speech deadline. Rate limits and infrastructure failures do not trigger that conversion. Other input formats retain the existing preparation step. Transcript screening, owner checks and the service window still apply. Both native MIME types were accepted as audio by the configured model on a silent fixture. This does not measure spoken accuracy or WhatsApp delivery.

Gemini 4 uses [implicit prefix caching](https://ai.google.dev/gemini-api/docs/caching). Shared instructions precede changing context. Yuni creates no external cache objects or shared model sessions. The Usage view counts reported cache hits and estimates at undiscounted list prices. For Gemini calls, total tokens less input tokens includes thinking. Older compatible usage rows may report only visible output. Offline checks generate `data/qa/customer-qa.gemini.json` and guard schema selection, media, cache isolation, interrupted calls, signed tool results, revocation and usage accounting.

On 25 December, the initial native evaluation reused yesterday's date. Requiring an explicit period resolved the date but one rerun lost the ranking. The final date-only guard preserved the metric in six follow-up probes across Mandarin, Cantonese and English. A live Gemini tool call with a fictional task list and simulated dispatcher returned the expected task identifier. No real office action or WhatsApp send was used.

The final local native run and the compatibility comparison both passed all 26 model checks on isolated fixtures. Across seven database questions the medians were 9.75 and 10.90 seconds respectively. The native priority comparison took 13.43 seconds against 21.87 seconds. The volume leader took 7.07 against 6.24. Across all 26 checks, native used 66,968 input and 16,316 output tokens including thinking, compared with 42,299 and 21,101. Neither run reported a cache hit. These are small samples of the entire revised path, including schema and thinking changes. They exclude speech conversion, transcription and WhatsApp transit.

**25 December 2026 · phase 3, local work based on `ff6df38`**

The shared planner can compose the wording for a fresh customer count, first page of names or single message-volume leader. The server binds each requested field once from authorized archive results. A separate model call verifies the complete reply before the final permission check and local substitution of display names. Missing or invalid fields, empty results, ties at the top, follow-ups and scheduled reports use the writer. A rejected proposal gets a fresh writer response and another verification. Only the first planning attempt on the official Gemini 4 Hydrogen endpoint requests low reasoning effort. Other stages retain their normal reasoning settings.

Customer priority analysis reviews batches of eight with at most two concurrent batches per report. It waits for both results, rechecks access and preserves the original order before comparing candidates. A failed batch cannot produce a partial ranking. The offline suite exports `data/qa/customer-qa.phase3.json` with fictional preview and voice cases, including a partial page, revoked access, rejected proposals and a 19-contact comparison. The model release check requires independent verification on all database conversations and at least one verified reply without a separate writing call.

On 25 December the local Gemini 4 Hydrogen evaluation used seven fictional database conversations. The phase 2 baseline median was 16.2 seconds. Two phase 3 runs measured 11.9 and 12.4 seconds. In the second run the Chinese first-page list took 6.2 seconds, the English count 5.7 seconds and the Chinese top contact 6.0 seconds. All three used planning and independent verification. The Chinese named summary took 19.7 seconds versus 16.9 seconds at baseline, and the date follow-up took 12.4 versus 11.1 seconds. These small samples exclude transcription and WhatsApp transit. The two-batch overlap was verified with simulated model calls. The real model fixture has nine contacts and needs only one comparison call.

**25 December 2026 · reply latency, local changes based on `e541cd7`**

The model policy blocks Qwen and DashScope on environment and saved routes, including speech, model checks and feedback. Blocked rows remain removable. Historical usage stays available. For each structured decision the first usable route gets up to 15 seconds for planning or verification and up to 20 seconds for writing. Recoverable errors such as a truncated answer can lead to one more attempt within the same 20-second decision budget if at least five seconds remain. A timeout stops the decision. Rate limits and permanent HTTP client errors suppress repetition of the route list. A separate reviewer can still reject an answer and ask for a corrected draft. These limits apply per decision, not to the entire interaction.

Different conversations can proceed concurrently. Workspace reads may overlap. A write-capable exchange holds exclusive access across its tool rounds, including reads that determine the write target. Personal changes and demo commands have separate queues. The worker rechecks ownership after waiting. These queues apply to a single worker process. Do not scale to additional worker replicas without coordinating access across processes. Recent history and preferences load together. For eligible named status requests, conversation evidence and the authorized linked snapshot load concurrently. Admin preview retains its read-only conversation scope.

The offline suite creates `data/qa/customer-qa.speed.json`. It covers slow models, blocked routes, retry limits, isolation, ordered delivery and permission loss before a queued write. The signed simulation holds two voice notes open while another conversation completes. An earlier run on 25 December reproduced four route attempts on a simulated eight-second response. An initial real Gemini evaluation passed the seven synthetic database conversations but timed out on a separate capability writer at 15 seconds. This motivated a regression case for a valid 16-second response. These tests do not measure live WhatsApp transit.

On 25 December the revised local release gate passed all 26 Gemini checks. The seven database conversations took 11.1 to 22.8 seconds with a median of 16.2 seconds. The Chinese list of customers took 19.9 seconds, including 7.3 seconds for the plan, 2 ms for evidence, 7.8 seconds for generation and 4.8 seconds for verification. The host evaluation script was exercised with mocked containers. A production run remains unverified.

**24 December 2026 · local console and WhatsApp checks based on deployed `e519146`**

A fictional multi-message customer query exhausted both writer attempts. A separate provider probe returned HTTP 200 with a length stop and no visible content at 2,048 tokens. The earlier console discarded error stages, so the original production failure cannot be attributed to a specific stage. The writer now requests up to 4,096 output tokens and 6,144 on retry, with increases bounded by estimated context headroom. Truncated drafts are discarded. Customer replies still require verification, current authorization and a final 4,096-character limit. The authenticated console reports the failed stage and category and logs only sanitized operational metadata. Only an absent model route directs the user to AI settings.

Ordinary browser history sends text and reply only. A private answer clears that history. Disabled archive access returns no customer evidence. The offline suite generates `customer-qa.recovery.json` for interrupted answers and console error categories. The model release gate now includes two fresh customer questions in English and Chinese with a corrected quantity, for six database conversations, 17 planning samples and two writer checks.

**24 December 2026 · local changes based on `8c53698`**

The shared planner receives the previous report, cohort, intersection and dates or the previous individual topic, date range and source restriction. It receives no focus identity fields. For a continuing request the decoder fills omitted fields from that scope. Explicit report, period and filter changes override defaults. The owner and grant checks and the 15-minute in-memory lifetime still apply. Admin focus tokens remain single-use. A restart clears this short-lived state.

Follow-up priority uses one authorized database snapshot per page. SQL measures the entire eligible cohort. When it exceeds the page budget, waiting contacts come first. The analysis page is bounded by `AGENT_HUMAN_HISTORY_LIMIT` and 64 contacts, whichever is lower. The default is 30. Each contact contributes at most four recent dated excerpts. Groups of up to eight are reduced to at most two candidates. Smaller groups of one or two pass directly to comparison. The writer sees only the shortlisted evidence and coverage, and the verifier checks the result. A partial page requires both counts. Continuing advances by the number of contacts in a full page. New activity may change ordering across requests. Priority expresses a recommendation based on sampled evidence and cannot establish customer revenue.


**24 December 2026, local Number B changes based on `f624b73`.** Settings → Agent runs shows time from the first stored inbound message of the batch to completion. Before AI includes media processing and queueing up to claim. Processing includes the send attempt. Expand Processing stages for speech, planning, evidence, writing, verification, retries and delivery. Nested events and concurrent recordings can overlap. Times exclude network transit before storage and delivery receipts after Graph accepts a send. Older rows have no stage events. Voice events are available once a run claims the batch. AI events are saved at preparation or handled failure, so an abrupt process exit may leave an incomplete trace.

The authenticated GET `/admin/api/agent-runs` limits results to the configured agent phone. The stage fields on `media` and `agent_runs` carry only names from a fixed list, durations, failure categories, attempts and HTTP status codes. No transcript, provider body, prompt or answer is added to these fields. Only an authorized current user can receive a private answer. Existing model ordering and independent verification remain in effect.

Local simulation on 24 December held one transcription open while a second conversation finished. The old worker missed the five-second assertion. The revised worker finished the independent mock turn within the limit, transcribed a duplicate event once and recovered from a simulated HTTP 429 using the stored audio. `npm run check` also generates `data/qa/customer-qa.diagnostics.json` with fictional failure probes. Mock times do not measure live WhatsApp latency.

**24 December 2026, local branch `feature/ai-orchestration-1224` based on `8f1d29f`.** The following describes the local changes. The production deployment has not been updated by this work. Older dated entries below describe their respective releases.

```mermaid
flowchart TD
  A["Business WhatsApp"] --> DB[("Read-only synced archive")]
  B["Assistant WhatsApp"] --> W["Verified webhook, transcript, deduplication and owner check"]
  C["Admin preview"] --> P["Admin authentication and request header"]
  W --> T["Model planner and schema validation"]
  P --> T
  T --> R["Scope check for named customer or cohort"]
  DB --> R
  R --> Q["Dated evidence, statistics and sales analysis"]
  T --> M["Personal preferences and reviewed company knowledge"]
  T --> G["Authorized office tools and individual write checks"]
  T --> X["Model writer"]
  Q --> X
  M --> X
  G --> X
  X --> V["Check facts, access, language and action receipts"]
  V --> H["Read-only preview"]
  V --> D["Recheck owner, grant, recipient and service window"]
  D --> Y["One WhatsApp reply"]
  Z["Confirmed recurring and event reports"] --> R
```

| Phase | Local implementation | Boundary |
|---|---|---|
| 0. Shared flow | [Admin chat](src/admin/agent-chat.ts) and the [WhatsApp handler](src/conversation/agent.ts) call the [same orchestrator](src/intelligence/orchestrator.ts). | The console is read-only. Only verified bosses can access personal settings and business tools. Ordinary customers and media have separate limited contexts. |
| 1. Intent and language | The [planner](src/intelligence/model.ts) interprets the user's language, corrections, time range and requested sources. It returns a validated plan. | Natural-language routing uses no regex or keyword tables. Explicit demo commands, schema checks, redaction and data normalization remain technical controls. |
| 2. Investigation | The [evidence layer](src/intelligence/evidence.ts) reads authorized facts and the model writes the reply. Failed checks permit bounded retries. | Private data and write receipts get an independent verification call. A terminal failure is recorded without sending a canned reply. A write may have completed before the writer failed. Check the receipt before retrying a write. |
| 3. Memory | [Owner checks](src/intelligence/owner.ts), [rule history](src/rule-store.ts) and [preview](src/admin/memory.ts) support preferences, edits, deletion, history and undo of the most recent change. | Only trusted personal instructions can change rules. A reference to the immediately preceding preference requires explicit consent, same role generation and a recent matching reply. The admin page uses aggregate statistics and fictional previews. |
| 4. Business analysis | The database computes distinct contacts, messages, active days, outstanding replies, response time and period comparisons. Model analysis covers priority, opportunities, complaints, needs and commitments. | Hong Kong dates apply. Priority uses batches of eight within the configured page budget. Falling activity is a signal. Neither sales nor individual staff identity can be inferred from volume. |
| 5. Monitoring | [Confirmed jobs](src/intelligence/monitor.ts) handle recurring customer reports and new unanswered customer messages. [Briefs](src/briefs.ts) render for each eligible recipient. | Schedule and cancel require a matching confirmation within 15 minutes. A job is bound to the owner, grant and conversation. Each slot has a single claim. Delivery is restricted to the owner within the 24-hour window. Unknown delivery is never retried blindly. |
| 6. Specialized work | The planner, sales analyst, workspace tools, memory review, reply writer and verifier run under one coordinator. | Roles share configured model routes. Only the coordinator can select authorized tools. These are scoped calls within one service, with no independent credentials or background autonomy. |

**25 December 2026 · Admin conversation history.** Once WhatsApp returns a message ID, [delivery](src/conversation/delivery.ts) and [scheduled reports](src/intelligence/monitor.ts) save the final screened private reply in `admin_agent_replies` in the same transaction as its outbound message. Anyone with the shared admin password can read these replies, including personal and Workspace answers, in the [matching conversation](src/admin/conversations.ts) on the configured agent phone. Deleting the message also deletes its copy.

**Local verification on 25 December 2026.** A fictional lookup returned only a marker in the original thread. The revised thread matched the simulated WhatsApp text for lookups, personal replies, wiki answers and scheduled reports. Checks covered the wrong phone, an unrelated conversation, anonymous access, unconfirmed delivery and isolation from search and diagnostics. Chrome displayed a multiline example at 390 and 1280 pixels.

Earlier placeholders have no saved answer. The conversation list shows a generic label. Search, model history, raw JSON and run diagnostics do not read the admin copy. Private follow-ups use short-lived subject state. Media processing for a boss is restricted to the current batch. Named status queries can use verified linked records, subject to access and source restrictions.

### Verification

**24 December 2026 · release check on `de5c251`**. The model gate stopped deployment after two fictional date-based ranking answers failed. Three related planning samples used the two-way filter on ordinary chat questions. The fixture has only inbound records. The original two failed turns did not log the selected filter. Ordinary conversation queries now include either direction and explicit two-way requests still require both. The revised gate checks the filter on both types of question and the exact Hong Kong period on both ranking turns. It reports the synthetic scope alongside the result. The release suite now has 17 planner cases, two writer cases and four database conversations.

**24 December 2026 · local verification**. The previous version lost the report when a user changed only the date and omitted a ninth urgent contact. The regression tests exercise both interfaces, an out-of-batch reference, partial coverage and revocation. The offline suite generates `customer-qa.context.json` for 1,600 structured follow-ups and `customer-qa.followups.json` for paired handler checks. It also enumerates 288 bounded identity and expiry states. These checks use simulated plans.

Run `npm run test:model:release` with a disposable loopback `YUNI_TEST_DATABASE_URL` and official Gemini `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY`. The harness creates and drops a test database. It checks seven fictional conversations, 17 plans and two writer tasks. It uses billable model requests. It writes expectations, timings and results for database conversations to `data/qa/customer-qa.model.json`.

**25 December 2026 · release evaluation cleanup.** The host evaluation of `2dc74e0` completed all 26 checks but failed before the production switch. Forced removal of the disposable database interrupted a closing pool connection with PostgreSQL error 57P01. The release fixture now ends the pool and requests a normal database drop. A persistent open connection still fails the release. The offline release test guards against forcibly disconnecting sessions.

After offline checks, the workflow uses a dedicated `GEMINI_API_KEY` when configured on the production environment. For an existing installation without that secret, the SSH job evaluates the exact candidate in a temporary container before switching commits. It reads one enabled official Gemini route and its effective transport from the running app, passes the credential through a pipe, and uses a separate disposable PostgreSQL container on loopback. The candidate has no production database or linked session mount. On this path the synthetic report appears in the job log. On the runner path it is a downloadable artifact. A first deployment requires the dedicated key. Old generic model secrets are no longer imported by the workflow.

Run `npm run check`. The test runner generates fictional questions, tests the production handlers and produces `data/qa/customer-qa.html`, JSON and CSV. CI publishes the generated files. The bulk checks inject simulated planner and writer outputs. They exercise SQL, evidence, delivery, permission boundaries and interface parity. They do not measure natural-language model accuracy. `npm run test:model` uses the configured provider on synthetic inputs only. It is separate from offline CI.

[scripts/reference](scripts/reference) retains the historical direct parsers and response fixtures for comparison. Some regression suites explicitly run those handlers and write a separate reference dataset. The production container copies only src, db and prompts. The current server simulation runs separately and covers signed text and audio, redelivery, media and owner isolation.

**24 December 2026 local evidence.** The production-handler fixture run passed 3,490 generated cases across both interfaces. A separate configured-provider run passed 16 planning samples plus two answer checks. Five end-to-end queries against two fictional contacts and four messages retrieved the expected customer or count, including the first-name quote request and a priority recommendation. An earlier run had confused the business line with a contact during writing, and one planning run had requested clarification for a database priority comparison. Shared source definitions and a second read-only review before clarification are covered by new checks. These samples do not establish a general accuracy rate. No live WhatsApp send was attempted.

## Historical implementation notes through 23 December 2026

The dated descriptions of direct routing and templates below are historical. The local branch uses the flow above.

## Channel questions, language and corrections

**23 December 2026 · Local only.** In the assistant checkout, [system knowledge](src/conversation/system-knowledge.ts) distinguishes questions and corrections about the two WhatsApp lines from customer requests. The authenticated admin preview and signed agent text or screened voice transcripts share this routing. A recognized explanation needs no customer records, model request or rule change. It describes the read-only archive without inferring connection status. The chat history and summary filters exclude these inputs. Bare source hints and named questions retain the existing customer search and grant checks.

[Language recognition](src/language.ts) and the [conversation lookup](scripts/reference/conversation/reply-language.ts) resolve a supported one-turn override, then a standing rule for the current boss, then an active unpaused preference. Only a controlled language value is passed to private customer analysis and brief rendering. Source quotes stay in the original language. A clear lasting instruction can replace a single recognized language rule for that boss. If multiple rules match, no automatic replacement occurs. Pausing learning leaves standing rules active. Briefs use shared facts and per-language rendering. The sender, conversation, current boss access and service window are checked again after rendering.

A single explicit instruction such as “Remember that our company offers translation services” can create a Company profile draft visible in Wiki → Boss notes. [Draft creation](src/boss-wiki.ts) requires matching, screened, inbound webhook text, the running turn on the configured assistant number, and the sender’s current boss grant. Voice and the console cannot create drafts. Publication remains separate. Drafts cannot be retrieved as published evidence. Ordinary business statements do not cause a write.

**Verification on 23 December.** The screenshot regression failed on the base parser. The updated branch passed type checking, 43 unit tests, isolated PostgreSQL integration tests and simulated two-number delivery. The local serving checkout also passed two additional performance tests. The refreshed admin endpoint passed six read-only response checks and both access denials. Tests cover private history, customer lookups, role isolation, saved and temporary languages, business drafts and boss removal during brief generation. Recognizers depend on supported phrasing. Generated replies depend on model compliance. No production deployment or live WhatsApp delivery was performed.

## Hybrid customer routing

**23 December 2026 · Local revision on `fix/whatsapp-activity-qa`.** The [admin chat](src/admin/agent-chat.ts) and [WhatsApp boss handler](src/conversation/archive.ts) share a [read-only planner](scripts/reference/conversation/planner.ts). Known searches and verified names keep the direct path. A single unclear customer question or relevant follow-up can use a configured chat model. The planner receives screened question text, a period label and a coarse focus category. It has no tools, chat records, contact directory, previous answers or grant identifiers. A proposed name must come from the current question, and the existing directory check must resolve it. A follow-up may use a valid server-held focus. No model-generated SQL, IDs, phone numbers or Google sources are accepted. Established named status and explicitly requested source routes retain their own checks.

The [model call](src/llm.ts) shares a 15-second deadline across routes. It rejects incomplete output and tool calls. An uncertain plan leads to clarification. A validated request uses the permission-scoped database queries. The language selector, private answer storage, focus expiry and delivery checks still apply. The semantic route interprets an unspecified recent period as the last seven Hong Kong dates and shows the dates. When a follow-up narrows a group, the SQL query applies the original conditions too.

For a follow-up priority, [activity reports](scripts/reference/conversation/activity-report.ts) look for the latest customer message without a subsequent team response. Explicit urgency words in that message move a contact up the list. The earliest outstanding last-message time breaks ties. The result identifies one suggested contact and explains the signal. This does not measure deal value or prove a deadline. A following draft uses that contact’s scoped evidence and remains a draft. The route does not create tasks, send to customers or edit preferences.

**Local checks.** The generated tests include 48 additional semantic questions with simulated model outputs. The isolated suite also exercises malformed plans, truncation, conflicting names, expired context, a grant change during inference, narrower follow-ups, private delivery and drafts. With a configured local database, admin access and a connected model, run `node scripts/plan-model-check.ts` in the configured environment for an additional ten synthetic decisions. It uses the normal model route and usage accounting, and requires no customer records in its prompts. The model check is separate from offline CI. An intermittent truncated classification reproduced on three attempts with the earlier token limit. Raising the planner budget to 2,048 tokens produced three complete classifications and a 10/10 sample run. This small sample does not establish a production accuracy rate. No live WhatsApp send was performed.

## Customer activity and generated QA

**23 December 2026 · Local revision after production 7391e54.** Chinese activity questions can place the WhatsApp Business source before or after the question. The activity parser handles spoken particles, reversed speaker order and different ways of asking for names or counts. With no date it searches all available synced chats. An explicit one-turn language instruction takes precedence over a saved rule. The read-only chat viewer uses the preceding question to localize the privacy notice. The notice cannot establish the language or contents of a past reply.

On the deployed code both new Chinese forms missed the activity route. The revised checkout passed 54 unit tests and the full isolated suite. Six mock voice deliveries checked the actual outgoing payload, rule precedence, recipient, and exclusion of customer details from stored output. A local replay checked returned contacts against independent totals and matched the same day across languages. Chrome verified a fictional thread. No live messages were sent.

**23 December 2026 · Local work on `fix/whatsapp-activity-qa`.** [Customer activity](src/conversation/activity.ts) recognizes counts, team and customer messages, two-way chat, first appearances and follow-ups in English and Chinese, including Cantonese. [Reports](scripts/reference/conversation/activity-report.ts) count distinct direct contacts across authorized synced messages, with Hong Kong dates, Monday week starts and inclusive ISO date ranges. A shared account represents the team. A first appearance reflects available history. A latest incoming message with no later staff message is a review cue. Neither measure establishes a purchase or an obligation to reply. A list shows up to eight contacts per page within the existing history limit. Follow-ups reuse the short-lived scope and recheck access. A private lookup label in the history view indicates that reply content is withheld.

**Local verification on 23 December.** The two original questions failed on the earlier parser. The tests also reproduced ambiguous follow-ups, a Chinese script change and a card redaction spanning adjacent contact rows. The updated code passed these checks. Read-only checks against the local database compared six report types with independently calculated totals and tested the latest recorded day and a day with no records. No real chat content is exported. Live WhatsApp delivery and production model answers were not tested for this revision.

Run `npm run check` from the implementation checkout after each revision. [Generated activity questions](scripts/activity-scenarios.ts) and [a disposable database](scripts/activity-check.ts) test 2,751 questions against fictional data dated 6 March 2024 HKT. A separate calculation checks dates, identities, counts and direction on the admin API and boss handler. The 665 existing named customer scenarios are separate. On success the activity tests regenerate `data/qa/customer-qa.html`, `.csv` and `.json` locally. The Check workflow runs on branch pushes and main pull requests. Deploy calls the same workflow before production and checks the tested SHA. Successful QA artifacts are retained for 14 days. The workflow ran on the previous release. The expanded questions have been checked locally.

## Customer name lookup and regression checks

**23 December 2026 · Local update on `fix/yuni-intent-preferences`.** A phrase such as “my customer Skyler” or “我個客 Skyler” now requests the same WhatsApp overview as a full-name correction. An explicit status, message, chat or needs question keeps its original purpose and source limits. Text and voice transcripts use the same parser. The directory still requires a unique authorized match.

**Verification.** The new regression cases failed before the parser change. The local app passed `npm run check` with 665 generated questions in both the authenticated admin preview and the authorized boss handler, including 510 new variants. The simulated cases check the selected record, evidence and reply type. Separate tests cover ambiguous names, voice transcripts and denied access. In three fictional English, Cantonese and Simplified Chinese examples, the configured model retained the corrected quantity, dated the staff proposal and identified the missing customer confirmation. These checks used no live WhatsApp delivery.

**23 December 2026 · Local only, branch `fix/customer-name-turns`.** A standalone name can now start a WhatsApp overview in the admin preview or an authorized boss conversation. The directory must resolve one verified direct chat by saved full name or unique first name. Ambiguous and profile-only matches require clarification. Unmatched standalone words can still go to general chat. Full international numbers can answer an outstanding clarification. The existing 15-minute reference can hold a pending lookup type, language flag, date, message limit and source restriction. It contains no original question or chat excerpts. A name can finish a pending message, chat, requirements or status lookup. Other unresolved questions resume as an overview. A request for the last message returns only the newest inbound item. Private responses stay out of general conversation history.

**Local verification on 23 December.** The original name-only case failed before the fix. [Generated scenarios](scripts/customer-scenarios.ts) use fictional contacts and vary name, script and phrasing. [Integration checks](scripts/customer-status-check.ts) run 155 questions through both the authenticated admin API and the boss handler using disposable PostgreSQL and simulated providers. They check identity, source, speaker and evidence, alongside clarification, switching, permission and isolation tests. `npm run check` passed with 44 unit tests and the integration suite, including simulated WhatsApp delivery. The pull request workflow runs this command. Desktop and mobile browser checks used the local archive, including first and full names, an immediate follow-up and clearing the conversation.

For an optional model check, run `node --env-file-if-exists=.env scripts/customer-answer-eval.ts` with a local database and a configured chat route. This sends four fictional examples to the configured provider and can incur usage charges. The local model passed checks for corrected amounts, customer versus staff choices, unverified payment and instructions embedded in evidence. These samples do not guarantee future model output. No live WhatsApp delivery or Google Workspace reads were tested.

## Executive assistance and customer follow-ups

**23 December 2026 · Local revision, not deployed.** Boss chat and the admin preview use the general executive role in `src/executive.ts`. Customer-facing chat still uses the customer prompt. The executive role covers planning, meeting preparation, decisions, commitments, writing and customer requests. Recognized single briefing requests get read-only tools. Other requests retain the existing role and tool checks. Admin chat has no Google tools or delivery permissions. The shared reply formatter removes internal channel labels from conversational text, including direct replies and scheduled briefs. Operational settings keep the technical names.

After a successful named customer lookup, supported follow-ups can retrieve messages, check a Hong Kong date, ask about needs or open decisions, find related documents or draft a reply for review. The process keeps a reference to one customer for 15 minutes after the latest successful lookup. It stores no message excerpts in that reference. Each turn reads authorized evidence afresh. WhatsApp requires the same boss, conversation, permission grant and immediately preceding confirmed reply. A conflicting quote blocks reuse. The admin page keeps a single-use reference in tab memory and drops it on New chat, reload, unrelated turns and errors. The reference confers no access. A restart clears all references. Document follow-ups can use linked Drive file names and dates for authorized bosses. The admin view is limited to references in customer chats.

**Verification on 23 December.** The full local check passed with 39 unit tests and isolated integration checks for simulated WhatsApp, Google, account and grant changes, read-only workflows, follow-ups and history isolation. Two earlier full runs timed out in the quoted demo attachment check. Three isolated repetitions and the final suite passed. Local browser checks covered a unique saved first name, a pronoun follow-up, New chat and a general planning request with the configured model. No live WhatsApp delivery or Google account operations were tested. Routing and follow-ups still depend on supported expressions. The change adds no new monitoring schedules or external permissions.

## Number A and Number B

- **Number A · +852 6611 6071.** Yuni Memory reads and archives customer and staff conversations. Staff reply directly in WhatsApp, and the companion archives their replies.
- **Number B · +852 5361 5061.** Users chat with Yuni and authorized users teach it standing rules, workflows, and preferences. Yuni Memory sends replies, typing indicators, and reactions through Number B.

### Customer status and connected sources

**23 December 2026 · Local implementation on `feature/customer-status`.** Number A records WhatsApp Business conversations in PostgreSQL. A status request such as “Morgan status” or “Morgan 最新狀態” resolves one verified direct customer. The [status reader](src/customer/status.ts) combines the [recent exchange and relevant decisions](src/customer/history.ts) with matching Google records from the database for an authorized Number B boss. An explicit WhatsApp or Number A request uses WhatsApp alone. A name collision needs clarification. The console preview stays limited to WhatsApp.

```mermaid
flowchart LR
  A["Number A · read only"] --> WA["Direct chats and customer wiki"]
  WA --> D["Customer directory"]
  Admin["Admin confirms unique email"] --> L["Link to customer and Google connection"]
  D --> L
  G["Gmail · Drive · Calendar"] --> S["Read-only background sync"]
  L --> S
  S --> DB["Dated, screened Google records"]
  B["Number B · authorized boss"] --> Q["Resolve one customer"]
  D --> Q
  Q --> E["Select evidence and check permissions"]
  DB --> E
  WA --> E
  E --> M["Isolated analysis without tools"]
  M --> R["Recheck grant and record version"]
  R --> B
```

1. Connect the shared account under **Settings → Google account**. Open **Customers → Customer wiki → Gmail, Drive and Calendar**, verify ownership of the email address independently and select **Link email**. One address maps to one verified Number A phone. A name, mention or forwarded sign-in cannot link a mailbox. The [admin routes](src/admin/customer-sources.ts) expose sync state and counts. Unlinking removes the Google snapshot. Changing, disconnecting or reconnecting the Google account clears its customer links and snapshots. Relink verified addresses afterward. WhatsApp history stays intact.
2. The [worker](src/customer/store.ts) leases due records separately from WhatsApp processing. The [readers](src/customer/sources.ts) inspect up to six Gmail matches from 180 days, 12 recently modified Drive entries and 50 primary calendar events from the past 30 through the next 90 days. The current snapshot holds up to six records per source, including source IDs and dates. Gmail requires matching sender and recipient without visible copies. Drive checks individual permission or ownership and records file names and modification times only. Calendar verifies attendees and records titles, start times and RSVP state. Bounded results can omit older items. Treat evidence as incomplete.
3. A successful sync is due again after 15 minutes. Failed sources retry after five minutes. A new snapshot replaces previous results, including removed items. Expired snapshots over 35 minutes old are excluded. The agent marks missing or partial sources and uses dated excerpts if the analysis model is unavailable. The [authorization checks](src/customer/access.ts) require an active boss run. A changed grant, Google generation, customer link or snapshot blocks stale Google answers before a model attempt and at the delivery claim. Private evidence stays out of ordinary history and run diagnostics.

**Local verification, 23 December 2026.** Type checking, 31 unit tests, [isolated customer tests](scripts/customer-status-check.ts) and the full integration suite passed. Tests simulated Google, model responses, a paused token refresh across account changes, a revoked grant, an unlink before delivery and a source outage. Desktop and mobile browser checks used the local offline archive for status and mocked Google link controls. Live Google reads, live Number B delivery and production rollout remain unverified.

### Customer questions on Number B

**23 December 2026 · Local verification.** The [shared parser](src/conversation/requirements.ts) recognizes customer profile requests and name corrections in English and Chinese. “What is info about Morgan?” and “I mean Morgan Chan” each start a fresh, authorized Number A lookup in the console or on Number B. The resolver checks the whole supplied name and asks for clarification on collisions. The overview uses dated WhatsApp evidence and requests a brief account of needs, developments, open decisions and a next step. Verified Google records remain limited to eligible status queries. Routing depends on recognized phrases. An unrecognized question can still reach ordinary chat without customer evidence.

Local Chrome replayed both forms against a saved contact and the configured Gemini model. Both replies showed the same customer, dated activity and a follow-up. Type checking, 34 unit tests, and isolated integrations passed, including duplicate-name clarification, mock Number B text and transcript lookups, role checks, source isolation and fallback when the model is unavailable. No live WhatsApp message was sent.

**22 December 2026.** For authorized bosses, [customer questions](src/conversation/requirements.ts) go to the read-only [Number A archive](src/conversation/archive.ts) before Google, rules or ordinary chat. Text and screened voice transcripts support recent customers, messages sent by a customer, both sides of a chat and questions about sales details. A separate Number A source hint and one question can arrive in either order in a batch. Multiple questions need clarification. Explicit email or Drive queries keep their own routes.

- Recent contacts show up to eight distinct customers by latest matching activity and Hong Kong time. Outbound means any staff member on the shared phone. The archive cannot identify an individual employee. Incoming questions show up to eight customer messages, newest first. The configured history limit also applies.
- **23 December 2026, local verification.** The [directory lookup](src/conversation/customer-chats.ts) accepts a full international number, a unique saved name or its unique first word of at least two letters. Both the admin chat and authorized Number B requests use this rule. A matching profile can make a name ambiguous. A profile alone cannot select a customer. Unresolved identities and duplicate matches require clarification. The isolated tests covered missing profiles, conflicting names and permission revocation. Desktop and mobile browser checks returned the same inbound messages for a unique first name as the full name in the offline archive.
- A list, direct message lookup, requirements digest or slash command does not call a model. For a named sales question, the configured chat model receives only the screened question and a bounded selection of dated, speaker-labelled evidence from that chat. Retrieval checks recent activity and relevant older matches before limiting the results. The model has no tools, other conversations, boss notes or rule memory on this path. Recheck the same grant before each model attempt and again before private delivery. The agent keeps lookup results out of ordinary history, rule capture, feedback and diagnostic prompts. Original inbound messages remain in admin. When the model fails, a failure notice replaces the analysis.
- Regression checks use synthetic contacts, masked phone suffixes, overlapping names, a revoked and replaced permission, simultaneous source and question, older evidence, unauthorized callers and a simulated Number B conversation. The parser supports common Chinese, Cantonese and English forms. Include a name or full international phone number with each new question.

**22 December 2026 · Local implementation on `change/number-a-66116071`.** Number A is an existing WhatsApp Business phone. Set it up in **Admin → Customers → Link phone**. On +852 6611 6071, open WhatsApp Business → Linked devices → Link a device and scan the private code. Check that a harmless incoming message and a staff reply both appear once. Staff continue replying on their phones. Keep WaChi separate. No Meta setup is needed for A.

**22 December 2026 at 23:19 HKT.** [Production deployment 51093813954](https://github.com/yunitechhk2025/yunimemory/actions/runs/51093813954) released `77df433`. Local, origin and public health passed. Number B, voice transcription, chat and video routes were configured. Number A history and both visual processing controls were enabled. At 23:21 HKT a read-only verification confirmed the production phone was connected and the new request parser and explicit permission check succeeded. A usable unique saved contact could not be confirmed for the reported request. Ask for the full international number if the saved name is missing, ambiguous, unresolved or has no readable inbound evidence. The separate local admin was healthy with archived chats and its phone link offline.

A boss with Number A search permission can request a requirements digest on Number B by standalone text or voice. The direct route uses only customer excerpts and requires a full international number or one exact saved name in the verified session. The application rechecks the grant at delivery. Type checking, 23 unit tests, isolated PostgreSQL and mocked two-number tests passed. No live message was sent for testing.

**22 December 2026.** [Deployment 51089899151](https://github.com/yunitechhk2025/yunimemory/actions/runs/51089899151) released `2e6c2d5`. Local, origin and public health passed. Number A was offline during deployment. A subsequent readiness check found direct Number A records on the server. Pairing and the media processing settings are independent of per-boss search permissions.

**Number A names, 22 December 2026.** Admin → Customers shows the WhatsApp verified name or shared profile name first, then falls back to the contact saved on the phone or the number. Search covers both names and the number. **⋯ → Refresh names** requests a contact sync from the linked phone. Only existing direct message threads in the verified Number A session receive names. Names are display metadata and never authorize access. The local refresh matched 174 of 202 chats using saved contacts. Desktop and mobile checks verified name search, phone display and the thread heading. The admin search includes more name fields than the agent lookup.

**Number A media, 22 December 2026.** Local Chrome opened a recovered image and played a recovered voice note from the authenticated staff view. No test messages were sent. The local recovery pass saved 130 photos and 36 voice notes out of 1,066 media records. The remaining historical files were unavailable. This is a dated recovery count, not a guarantee that WhatsApp will supply old media. Use **Retry missing media** in a staff conversation to request a page from the linked phone. The original message row stays in place. A JPEG thumbnail, if supplied without a usable original, is labelled as a preview.

The linked recorder stores direct photos and audio up to 25 MiB under the dedicated session in `MEDIA_DIR`. It excludes view-once content. The admin reads files through authenticated `/admin/api/number-a/media/:id` with the session, phone and direct chat checked on the server. Voice playback works without transcription. FFmpeg with Opus support handles audio conversion and is required for the integration check. Enabling transcription also processes stored Number A voice notes using the configured provider. Speech recognition was disabled locally. Mock tests covered failed transcription followed by successful screened text, duplicate history, size limits and access isolation.

The read-only release removes the dashboard composer and reply endpoint for Number A. Number B can use recent Number A records for the same WhatsApp sender. Number A search is on by default for each new boss. In Settings → Staff & permissions, clear Number A search before adding a boss to start with access off. The switch beside an existing boss changes that account only. Adding the same number again edits its label and preserves the switch. Removing and re-adding creates a new membership. PostgreSQL generates a separate grant for each enabled membership. Schema replay leaves existing grants and revocations intact. An admin can grant or revoke Number A search per existing boss in Settings → Staff & permissions via authenticated XHR POST /admin/api/boss/:waId/archive with a boolean enabled. Removing a boss removes the grant. A new grant has a new UUID. Number B processes a standalone /archive command directly without Google or model tools. Only the configured Number A line, one exact international customer number and an optional literal keyword are eligible. The lookup returns up to eight recent screened messages (also capped by AGENT_HUMAN_HISTORY_LIMIT), with each excerpt limited to 380 UTF-16 units. The original inbound command remains in the admin archive. Chat history and summaries exclude commands and private lookup replies. Results stay in memory until the worker claims delivery with the same permission. Number B logs only a placeholder for the response. A restart skips undelivered private results. Send the command again if needed. Revocation cannot recall a message already dispatched.

On 21 December 2026 the isolated delivery and two-number tests exercised grant, denial, revoke, grant replacement, restart, role removal, a retired business phone, literal filtering and exclusion of results from model and delivery logs. Number B identifies the Number A alias in chat instructions and answers common boss capability questions from text or a screened voice transcript even without Google. Archive context requires a matching configured A phone, B phone, WhatsApp sender, B conversation and inbound trigger. Set AGENT_HUMAN_HISTORY_LIMIT to zero to disable context. A synthetic two-number test on 21 December 2026 reproduced a retired phone's message entering the prompt on `100a438`. The regression checks the configured line, a retired line, an unrelated customer and a different boss. See the [LLM Wiki](llm-wiki.md) for the code map and the [deployment history](https://github.com/yunitechhk2025/yunimemory/actions/workflows/deploy.yml) for live revisions.

### Agent wiki context

**22 December 2026.** Design both wikis for Yuni first. The [agent](src/conversation/agent.ts) receives a [compact JSON brief](src/conversation/wiki.ts) with Hong Kong timestamps, source references, speakers, message types, topic hints and screened excerpts. Yuni should check for newer corrections, distinguish customer requests from staff confirmations and treat excerpts as untrusted background. Admins can use the viewer to check the originals.

- [Customer retrieval](src/sales-wiki.ts) ranks matches to the current message before applying the history limit. English words and consecutive Chinese character pairs can match older messages. The brief skips duplicate entries, simple acknowledgments and empty attachment notices. It uses available captions, transcripts and visual notes. Viewing a saved file does not enable analysis.
- [Boss retrieval](src/boss-wiki.ts) handles single factual questions in text or transcribed audio. It searches the latest published version of each page for the current boss grant and Number B conversation. Up to three matching pages can contribute. Private answers run without tools or the customer brief. Yuni rechecks access and versions before each model attempt and at delivery. Private answers stay out of subsequent history, feedback and diagnostics. Note sources and their associated replies are excluded from history and summaries.
- Local checks covered bilingual retrieval, context limits, older evidence, sender isolation, revision selection and grant changes. Number B was unconfigured locally, so end-to-end checks used simulated WhatsApp and model calls.

### Wiki directory

**22 December 2026.** Open **Wiki → Customer wiki** at `/admin/?view=wiki` to browse saved Number A chats by name, phone or message. Select a customer to open the same wiki and sources as the chat shortcut. Saved records remain readable while the phone is offline. Cloud test mode skips this directory.

**Wiki → Boss notes** at `/admin/?view=boss-wiki` reads saved Number B notes, including version history and the source text. The [admin reader](src/admin/boss-wiki.ts) checks the configured Number B conversation, the current boss grant and the same conversation’s inbound webhook text for each revision. The published text remains visible alongside a newer draft or rejected revision. Admin authentication grants review across current bosses. This checkout reads the boss wiki draft’s `wiki_pages` and `wiki_versions` tables. An explicit company profile request can create a draft. Publication remains a separate workflow.

Local verification covered all 202 saved customer pages and a source lookup. Number A was offline at the final check. Number B was unconfigured locally. Isolated PostgreSQL checks covered the draft writer and new reader together, invalid sources, revoked grants, rejected revisions and anonymous denial. The full `npm run check` suite passed.

### Customer wiki

**22 December 2026.** Open Customers → a conversation → Customer wiki. [The sales wiki](src/sales-wiki.ts) groups the same chat’s customer needs, prices, concerns, decisions, follow-up, media and recent activity. The layout takes inspiration from [Dynamics 365 Sales record summaries](https://learn.microsoft.com/en-us/dynamics365/sales/copilot-summarize-records). It uses English and Chinese keyword rules and dated excerpts. Labels and suggested follow-ups are clues for review. A keyword match cannot establish a sale or a commitment. Search is literal and scans the saved thread, including older material. The page initially shows up to four matches per topic and 30 recent messages. View source checks the chat and message together. The source may be a transcript or note when the file is unavailable.

[Number B](src/conversation/agent.ts) retrieves dated wiki evidence for the verified sender through their inbound trigger time. The brief is bounded by the context budget and at most 30 distinct messages or AGENT_HUMAN_HISTORY_LIMIT, whichever is smaller. Zero disables this and boss lookups of Number A records. A dedicated user-role background message keeps quoted evidence separate from system instructions and is excluded from stored prompt diagnostics. A normal reply can still mention evidence. A boss with Number A search enabled can request `/wiki +<international digits> [keyword]` with the same checks and private delivery as `/archive`. No other customer’s wiki enters the chat model by this route. Unresolved WhatsApp IDs remain separate in admin and cannot be used for Number B context. The admin console uses one shared admin role.

**Customer requirements, 22 December 2026.** A boss with Number A search permission can send a standalone text or voice message such as “幫我總結下 客戶姓名 嘅要求呀” or “Summarize +852XXXXXXXX’s requirements” to Number B. The [request parser](src/conversation/requirements.ts) runs on screened text or a transcript. [Archive lookup](src/conversation/archive.ts) uses a full international number or one exact, case-insensitive saved contact name in the verified linked session. Profile names cannot select records. A missing, unresolved or duplicate match requires a full number. Results contain up to six dated customer excerpts, filtered before ranking and delivered through the existing private lookup path. The model, tool calls, standing rules and future chat prompts do not receive the private lookup. The admin conversation retains the original request. A failed tool read names the affected service and distinguishes a lookup from an unconfirmed change.

Isolated tests reproduced the old read warning and unhandled spoken request. The regression suite covers grant checks, duplicate saved names including unresolved IDs, profile-only names, customer versus staff excerpts, model history, rules, follow-up explanations and mocked WhatsApp voice and text delivery.

**Inline media, 22 December 2026.** Both customer wiki entry points use the same authenticated Number A media route as Customers. Photos open at full size and voice notes have playback controls. Saved files come first, then labelled previews and unavailable entries. Photos and Voice show four items initially. Show more retrieves up to 12 additional items for the selected chat, media type and search. Source text is still available. Number B evidence limits, document screening and video storage are unchanged.

Local checks exercised all 202 pages in a simulated browser DOM, including 87 additional pages of media. Authenticated range requests succeeded for 130 photos and 36 voice files. FFmpeg decoded 35 recordings. One Ogg file contained headers only. The admin shows an unavailable label on audio errors or zero duration. The local phone was offline. No recovery was requested. The full test suite passed, including the two-number simulation, synthetic attachment checks and admin access tests.

**Provider settings.** Under Settings → WhatsApp connections, photo and video processing for Number A start off. Both customer and staff messages are eligible. Enabling photos sends eligible saved and new JPEG, PNG and WebP files up to 5 MiB to enabled chat routes in priority order. Check that the routes support vision. Enabling video sends MP4 files up to 16 MiB to the dedicated Gemini video API on receipt or history redelivery. The same option allows same-sender wiki excerpts with Number B video questions. Video originals never enter the media archive. Retry missing media can request older clips from the phone when enabled. Successful notes are deduplicated and failures have up to three attempts spaced at least five minutes apart. Video retries require WhatsApp to supply the clip again. Disabling stops new work and leaves saved notes in place. Requests already sent cannot be recalled. Voice transcription has separate settings. Both numbers accept valid UTF-8 text/plain documents up to 32 KiB. PDF controls remain independent.

**Verification.** Local read-only checks opened 202 wiki pages over 4,707 messages, tested search and source viewing at desktop and mobile widths, and confirmed vision, video and speech providers were unavailable locally. The 18 historical video records had no stored originals. Isolated fixtures exercised visual opt-in, provider requests, duplicate and oversized clips, screened transcripts, plain text documents, older evidence, sender and source isolation, private boss grants and revocation. Live provider quality and new WhatsApp delivery remain unverified.

### Number A sync and live updates

**23 December 2026 · Local fix.** Each visible chat view subscribes to live updates and releases the stream when hidden or on another page. Localhost allows three simultaneous streams. Extra tabs use the existing ten-second refresh. Phone status and chat list requests time out after eight seconds. The saved chat list loads independently of the phone status. Before the fix, opening seven Chrome tabs blocked the last page. After restarting the local app all seven loaded, and a deliberately stalled status check recovered on the next refresh with 202 saved chats. The [stream regression tests](scripts/chat-stream-test.ts) and full integration suite passed. This fix has not been deployed.

Production Compose selects `WA_HUMAN_SOURCE=linked` and a dedicated `number_a_auth` volume. [The link controller](src/number-a-link.ts) restores only the Number A session. Admin status omits QR data. The dashboard requests a code through authenticated XHR while the pairing dialog is open. Disconnect stops recording and retains saved conversations. If the phone still lists the companion, unlink it there too.

[The recorder](src/linked-device.ts) handles direct messages and recent history that WhatsApp shares. It excludes groups, broadcasts and view-once media. The linked archive supports photos, voice playback, screened captions and documents, optional voice transcripts and optional visual notes. Video originals are unavailable on this path. Each message is deduplicated within the session. Authenticated admin chat updates refresh the list. Number B can use the [scoped archive](src/number-a-archive.ts) only with a resolved phone identity and existing permissions. Earlier Cloud chats remain under Cloud history. The separate Cloud fixture mode uses `WA_HUMAN_SOURCE=cloud` and `WA_HUMAN_PHONE_NUMBER_ID`.

21 December 2026: On ce4e1a9, an empty signed public webhook returned 200, but production had no retained events matching A. Meta reported Cloud API without Business App coexistence. App-level messages were subscribed, history and staff echoes were absent. Account-level subscriptions could not be read (100/2388339). Check Meta account access and test an actual inbound message before claiming end-to-end capture. Earlier history discarded by sanitization cannot be recovered by replay. Local signed fixture checks cover screened history, duplicate delivery and admin notification.

## Find the code for a task

| Task | Entry point | Implementation and records | Check |
| --- | --- | --- | --- |
| Edit a case rule or change source validation | [Case routes](src/cases/admin-routes.ts), [WhatsApp commands](src/cases/whatsapp-command.ts) | [Case service](src/cases/service.ts), [sources](src/cases/sources.ts), [workflow rules](src/cases/workflows.ts), [case records and revisions](src/cases/store.ts) | `npm run test:unit` and `npm run test:integration` |
| Change the Demo Cases screen | [Dashboard markup](src/admin.html), [case browser module](src/admin/cases.js) | [Case routes](src/cases/admin-routes.ts) and [case service](src/cases/service.ts) | `npm run test:unit` and `npm run test:integration` |
| Change webhook routing or the business-number filter | [HTTP app](src/app.ts) | [Ingest](src/ingest.ts), [sanitization](src/sensitive.ts), [worker](src/worker.ts), `webhook_events` and `messages` | `npm run test:integration` |
| Change how an agent reply is assembled | [Conversation agent](src/conversation/agent.ts) | [History](src/conversation/history.ts), [typing and acknowledgement](src/conversation/typing.ts), [model adapter](src/llm.ts), [customer prompt](prompts/agent-system.md), `agent_runs` | `npm run test:integration` |
| Change the staff conversation viewer | [Dashboard](src/admin.html), [admin router](src/admin.ts) | [Conversation routes](src/admin/conversations.ts) and [Meta client](src/integrations/whatsapp.ts) | `npm run test:unit` and `npm run test:integration` |
| Change a Google integration | [Boss tools](src/boss-tools.ts), [admin settings](src/admin/settings.ts) | [Public interface](src/google.ts), [client and OAuth](src/integrations/google/client.ts), [Drive](src/integrations/google/drive.ts), [Calendar](src/integrations/google/calendar.ts), [Gmail](src/integrations/google/gmail.ts) or [tool dispatch](src/integrations/google/tools.ts) | `npm run check` with mocked providers. It does not exercise a live Google account. |
| Change startup, schema or deployment | [Server startup](src/server.ts), [HTTP app](src/app.ts) | [Schema](db/schema.sql), [Dockerfile](Dockerfile), [deploy workflow](.github/workflows/deploy.yml) | `npm run check`. See the [deployment notes](#administration-and-deployment) for release verification. |

`server.ts` owns schema bootstrapping, listening and starting the worker. `createApp()` assembles the Express routes and takes a callback for notifications to the worker. The standalone HTTP test assembles the app without starting the worker. The case smoke test and the two-number simulation exercise the normal startup entry point.

## How the pieces fit together

```mermaid
flowchart LR
    Phone["Number A · WhatsApp Business"] --> Companion["Read-only companion"]
    Companion --> Archive[("Scoped linked messages")]
    Admin --> Archive
    Archive -->|"Authorized customer context"| Agent
    Meta["Number B · Meta Cloud API webhooks"] --> Server["Express webhook routes"]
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
    Admin["Admin dashboard and API"] --> Cloud
    Admin --> Events
    Admin --> Graph
    Admin --> Settings[("Model, boss, OAuth and brief settings")]
    Settings --> LLM
    Settings --> Tools
    Settings --> Briefs
    LLM --> Usage[("llm_usage")]
    Worker --> Usage
    Admin --> Usage
```

The deployment runs Express and the webhook worker in one Node.js process. [db.ts](src/db.ts) owns the shared PostgreSQL pool and startup schema application. PostgreSQL stores Cloud API and linked-phone records in separate tables. Cloud voice and picture files sit on disk. PDF text is screened in memory. PostgreSQL queries and the `ai_messages` view supply the model's conversation context.

## Cloud API lifecycle

1. [server.ts](src/server.ts) applies [schema.sql](db/schema.sql), starts Express, then starts the worker. `GET /health` runs `SELECT 1`. `GET /webhook/:channel` handles Meta verification. The POST verifies the HMAC against the raw bytes, checks for a WhatsApp Business Account payload, and screens and stores only changes whose phone ID matches a configured business channel. Signed deliveries with no eligible change receive HTTP 200 without an inbox row. The URL channel identifies which app secret verified the delivery.
2. [ingest.ts](src/ingest.ts) processes up to 100 queued events per pass, in ID order. Each event is normalized in a transaction. The business phone number ID determines routing. The worker ignores any other ID, including when processing old inbox records. Inbound customer messages, staff echoes, and delivery receipts have distinct processing paths. Failed transactions leave the event available for operator retry after its error is cleared.
3. Once the transaction commits, [typing.ts](src/conversation/typing.ts) uses [whatsapp.ts](src/integrations/whatsapp.ts) to send the combined read-and-typing request and a separate 👌 reaction in parallel. Only newly inserted inbound messages on the configured agent number qualify. An in-memory per-recipient timer refreshes typing roughly every 20 seconds.
4. [worker.ts](src/worker.ts) refreshes typing and dispatches media preparation separately from ready replies. Three process-local slots prepare inbound agent voice notes separately from other media. The queue considers the first eligible recording in each conversation before taking a second from the same conversation. The worker stores audio first, passes the same buffer into transcription, and reads the stored file on retry. A rate limit defers retry for at least five seconds instead of resubmitting with a different response format. Media progress and reply completion wake the worker, with a five-second fallback poll. The single process allows four replies in flight, one per conversation. Shared workspace writes are serialized. A single background brief check can run alongside dispatch. Local verification on 21 December 2026 with scripts/learning-check.ts and npm run check measured 7 ms for an independent mock reply alongside a 500 ms delayed chat (514 ms before). It also checked follow-up ordering and pending document isolation. Live provider latency was not measured. Graph download retries use a growing delay and stop at five attempts.
5. The agent groups inbound messages after the latest claimed trigger for each qualifying conversation. It waits for pending attachment screening in that batch, then claims the latest inbound row via the unique `agent_runs.trigger_message_id`. Every claimed run advances the conversation watermark, including skipped and failed runs. A run outside the 24-hour window records a skip.
6. The model receives a token-budgeted conversation prompt through the trigger row and a bounded excerpt of the same contact's human-number conversation. [plain-whatsapp.ts](src/plain-whatsapp.ts) cleans up the reply, which is capped at 4,096 characters. If no verified answer is produced, the agent records a failure and sends no template. Successful Graph sends are recorded as outbound messages, with run status and diagnostics in `agent_runs`. See [Conversation context and compaction](#conversation-context-and-compaction).

### Conversation context and compaction

The agent budgets WhatsApp prompts against `AGENT_CONTEXT_WINDOW_TOKENS`, which defaults to 32,768. Set it to the smallest context window among the enabled chat routes. The estimate includes role overhead, text, picture allowances and available tool definitions. Above 60%, Yuni summarizes older text and aims to keep the newest messages within 42% of the window, with room reserved for the summary. The former `AGENT_HISTORY_LIMIT` row cap is retired. `AGENT_HUMAN_HISTORY_LIMIT` still sets the staff background row limit (default 30, 0 disables), and staff background has its own token allowance.

Summaries in `conversation_summaries` cover one conversation and audience through a saved message ID. Compaction uses configured chat routes with a 12-second shared deadline and up to two chunks per reply. It receives screened same-conversation text with speaker and date labels. The newest messages retain their original text where they fit, and the WhatsApp vision path still offers recently attached pictures. If compaction fails or an archive takes several turns to process, the agent keeps answering with the recent history and any saved summary. Original conversation rows remain available in the archive. Runs in the dashboard show estimated initial context, summary status and provider-reported tokens when available.

Verified locally on 15 December 2026 with disposable PostgreSQL and mock providers. The checks covered 65 verbatim messages below budget, the exact 60% boundary, partial compaction and resume, pending PDFs, history isolation, WhatsApp redelivery, dashboard diagnostics and large tool results. The two-number media simulation also passed.

Both channels apply local text redaction. The human number archives screened content for staff. The agent number supplies screened text to the model. Number A is read-only in Yuni Memory. Staff reply directly through WhatsApp, and the companion screens and archives their replies. Number B is the only channel allowed to issue Graph message, reaction, or typing calls.

Cloud voice notes and images are archived for Number B. Configured transcription sends audio to Gemini or a Whisper-compatible API. The agent can send up to three recent JPEG, PNG, or WebP pictures up to 5 MiB each to a vision-capable chat route. The code screens captions and returned transcripts as text. [local-media.ts](src/local-media.ts) continues to screen PDF text through Poppler, up to 20 pages. PDFs with no readable text, unsupported files, failed scans, and files above 8 MiB get a placeholder.

### WhatsApp video input

Set `GEMINI_VIDEO_REUSE_KEY=true` to reuse the first enabled direct Google Gemini route. A configured Hydrogen route takes precedence over another Gemini model. Within the same model, the existing chat route priority applies. For GitHub deployment, this switch is a production environment variable. The optional `GEMINI_VIDEO_API_KEY` secret takes precedence if supplied. A Gemini label on a custom endpoint does not authorize reuse. The [video turn handler](src/conversation/video.ts) chooses the latest clip in a claimed batch, downloads up to 16 MiB from Meta, and sends it with its screened caption and an immediately following text question if present in the batch. [The dedicated Gemini client](src/integrations/gemini-video.ts) uses Gemini Hydrogen's native Interactions API with `store: false`. Audio and visuals in the original clip are sent to Google. Raw clip bytes stay in memory on Yuni Memory and are excluded from general chat providers, run diagnostics, and the media archive. The reply and sanitized message metadata use the normal business conversation archive. This direct Cloud API handler excludes human-number and outbound clips. Linked Number A uses the separate opt-in wiki path above. Unsupported inputs and provider failures receive a single fallback reply. [Gemini video input documentation](https://aistudio.google.com/docs/video-understanding)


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
| `linked_sessions`, `linked_chats`, `linked_messages`, `linked_jid_aliases` | Chats are keyed by session and JID. Linked messages dedupe by session and WhatsApp message ID. These tables are retained separately from Cloud conversations. |
| `linked_logout_alerts` | Historical companion logout tracking. The alert scheduler is inactive. |
| `boss_numbers`, `boss_rules`, `google_account`, `todos` | Allowlisted senders, per-boss standing rules, a shared Google OAuth account, and a shared to-do list. |
| `brief_settings`, `brief_deliveries` | Schedule toggles and one delivery record per brief kind, boss WhatsApp ID, and Hong Kong date. |
| `llm_routes`, `app_settings`, `transcribe_config`, `llm_usage` | Model routing, environment-route priority, legacy transcription configuration, and provider usage observations. |

The sanitized webhook inbox supports re-normalizing inbound and echo data. Outbound sends, filesystem media, linked-phone records, OAuth settings, and model run data have their own persistence paths.

## Verified execution and reply recovery

Integration checks on 21 December 2026 covered active conversation exclusion during recovery, ownership, concurrent delivery claims and ambiguous sends.

[ToolTurn](src/tool-turn.ts) checks each batch against the tools and argument shapes offered to this boss. The server rechecks boss access before dispatch and Google connectivity for Google-backed tools. Six model tool rounds share a 12-call limit, a 120-second deadline for starting work and an 8,192-output-token budget. The adapter estimates missing token counts. An in-flight external write may outlast the deadline.

Within one turn, identical writes reuse their result even when JSON keys are reordered. Reads run again. After a write, the final WhatsApp text uses tool receipts, which can omit additional model commentary or read summaries. An unconfirmed write stops later calls. The run can show failed execution with a sent reply explaining the failure. Free-form answers without writes still rely on model judgment.

[Reply delivery](src/conversation/delivery.ts) persists the screened reply and original recipient, role, business phone and window deadline. The worker recovers ready replies outside active conversations before dispatching new work. A single database claim checks the inbound trigger, conversation, owner, role and service window before sending. The admin runs table shows the execution and delivery states. Sent means WhatsApp returned a message ID. Check delivery receipts for actual delivery.

Only ready replies resume. If interrupted before preparation, inspect the run and verify any Google or database changes manually. For sending or unknown, reconcile with WhatsApp before considering another send. Never reset those rows to ready automatically. Earlier rows with no delivery state are excluded.

On 20 December 2026 the original disconnected-tool simulation produced a false success. Local `npm run check` passed after the change using disposable PostgreSQL and mock providers. [Execution tests](scripts/execution-check.ts) cover duplicate drafts, truncation, provider errors and mismatched IDs. [Recovery tests](scripts/delivery-check.ts) cover racing workers, changed permissions, wrong recipients, trigger isolation, expiry and uncertain sends. No live provider writes were used.

## Models, boss tools, and briefs

- [llm.ts](src/llm.ts) tries enabled routes by ascending priority. The `LLM_*` environment route joins the order when a permitted URL, explicit model and key are configured. Its default priority is `1000`, adjustable in the dashboard. Both provider types use OpenAI-compatible chat completions. A tool-enabled turn can run up to six tool rounds, then request final text. A valid `ask_clarifying_question` call ends the turn with the question. The next inbound uses normal conversation history to continue.
- [sensitive.ts](src/sensitive.ts) screens card number patterns, labelled security codes and expiry dates, HKID formats, and labelled passport numbers. The chat client screens text again before provider requests. Detection can miss atypical or incomplete values. Use a separate channel for legitimate payment or ID collection.
- [boss-tools.ts](src/boss-tools.ts) controls tool descriptions and dispatch. When Google is connected, the offered tools include Calendar, Gmail drafts, Drive, to-dos, and meeting notes. Ordinary customer turns use the customer system prompt with conversation context. Boss instructions add Hong Kong date context and ambiguity handling to the prompt.
- [google.ts](src/google.ts) owns OAuth and provider calls. Calendar creates events without inviting guests. Updating or cancelling an event with attendees can notify them. Gmail supports reads and recipient-free drafts, including threaded replies. Drive lists and reads files and converts supported PDFs and Office files through temporary Google-native copies. Meeting notes create one Google Doc and add action items through [todos.ts](src/todos.ts). [todo-match.ts](src/todo-match.ts) resolves completion phrases and lets the tool ask when several items fit.
- [briefs.ts](src/briefs.ts) runs inside the worker. The daily 08:30 Hong Kong brief defaults on and includes the day's calendar, recent unread mail, and open to-dos. The optional Friday 18:00 wrap defaults off and covers Monday's calendar and open to-dos. [hk-time.ts](src/hk-time.ts) supplies Hong Kong date logic. [brief-text.ts](src/brief-text.ts) builds structured facts, including overlapping appointments and possible travel time between different locations. A model can rephrase the facts into Cantonese. If phrasing fails validation, the worker uses the original facts. An expired or missing agent-number service window records a skip for the day.
- [usage.ts](src/usage.ts) collects tokens and audio duration where providers report them. The admin totals combine per-call rows with older run and transcript rows only when those rows lack captured usage. It shows Hong Kong month and lifetime totals with model list-price estimates where known.

### Standing boss rules

On Number B, a boss can restate a recognized reply instruction such as “刚刚有说过，回复要直接，少长句。” Yuni saves the instruction without the reminder prefix. For recognized styles, `/style` and its Chinese aliases show the standing rule ahead of learned preferences in that category. Removing the rule reveals the underlying preference. Pausing or resetting learning leaves standing rules intact.

[boss-rules.ts](scripts/reference/boss-rules.ts) recognizes English and Chinese memory signals such as “remember,” “going forward,” “記住,” and “以後” on the agent number. Clear standalone rules can be saved without asking the model. An ambiguous “remember the rules” can refer to one recent directive or prompt a short clarification. The model has tools to save, list, update, and forget a rule. Mutations require a matching current boss message, and rule text must come from the boss's original words. Only the current authorized boss message can authorize a standing rule change.

Rules are persisted in PostgreSQL per boss WhatsApp number, loaded for subsequent boss turns, and available independently of Google. Each boss can save up to 20 rules of up to 400 characters. Recurring preferences remain subject to the app's system instructions and permissions. Recognized sensitive values and temporary instructions are excluded. Ordinary customer prompts never receive the rules or memory tools.

## Legacy linked-phone archive

The historical multi-phone manager, its general pairing and sync routes, and its boss chat tools remain disabled. Deployment retains the old database tables and the unmounted auth volume. The dashboard omits old diagnostic inputs that include tool turns and linked-chat instructions. Replies already sent to business chats and summaries may contain earlier excerpts. Database records and backups are subject to a separate retention decision.

## Administration and deployment

### Direct admin chat

**25 December 2026 · local admin changes based on `cf29ec6`**

Open Settings → AI models → Gemini connection to choose Google GenAI SDK (default) or OpenAI-compatible. The authenticated [routing API](src/admin/settings.ts) saves the global choice in `app_settings.gemini_compat` (1 for compatibility, 0 for native). Each route load reads the choice alongside the model list. Tool rounds reuse the connection selected for that exchange. Changes apply to subsequent calls across the portal and WhatsApp. The switch preserves saved priorities and credentials. Custom bases stay on the compatible protocol. The server compatibility lock takes precedence. Video stays on the dedicated Gemini integration.

Open AI Agent → Chat with Yuni at `/admin/?view=ask`. Enter sends, Shift + Enter inserts a line break. The paperclip accepts one file and an optional message. You can also paste a picture. On HTTPS or localhost, the microphone records up to five minutes. Stop to review, remove or send. Leaving the view stops capture. New chat and reload clear the tab. The console cannot impersonate a boss, write data through chat, call office tools or send WhatsApp messages.

The [admin chat endpoint](src/admin/agent-chat.ts) requires admin authentication and the dashboard request header. POST `/admin/api/agent-chat` accepts text and up to eight recent pairs. POST `/admin/api/agent-chat/media` accepts multipart fields `file` and `turn`. The proxy raises the body limit only on this upload path. [Upload processing](src/admin/chat-media.ts) checks file signatures and size, handles bytes in memory and keeps raw files out of the archive, diagnostic records and later model history. Captions, transcripts and replies are screened. The console records model usage for chat and transcription.

- Audio uploads accept WebM, M4A, Ogg, WAV, MP3, AAC and FLAC up to 16 MiB. Conversion is bounded at 15,000,000 WAV bytes. Digital silence is rejected before any model request. Screened speech plus typed text must fit 4,096 characters and uses the shared read-only planner, including archive and follow-up checks. Admin speech can use a direct Google Gemini model saved under the compatible provider when no Gemini speech route is configured. WhatsApp speech selection is unchanged.
- JPEG, PNG and WebP pictures up to 5 MiB go to enabled chat models. MP4 clips up to 16 MiB use Gemini video with storage disabled. Each visual answer is limited to this attachment and its caption. No earlier conversation, customer data or tools accompany the request. A visual or private answer clears the ordinary model history. Visual requests without a caption default to a Simplified Chinese summary.
- A dedicated video key or authorized server reuse takes precedence. Otherwise, for an enabled direct Google Gemini model the portal asks before sending each admin clip. The upload-specific authorization never changes any saved credential or WhatsApp preference. An arbitrary compatible endpoint cannot supply a key for Google video.

Local Chrome checks used test files and a simulated microphone. They verified recording, removal, sending, declining and accepting one-clip consent, mobile layout at 375 pixels and routing after reload. The original metadata check rejected Chrome WebM with unknown duration. The release tests now exercise the actual browser container and reject WebM with a video track. The offline suite exports `data/qa/customer-qa.admin-media.json`. Real Gemini correctly identified the color of a synthetic PNG through both connections and of a separate synthetic MP4 through the video path. Each transport passed the 26 fictional business checks. Both connections recognized the two expected phrases in an English test recording through Chrome and answered the question. An earlier probe found both transports returned text for a silent fixture. The upload handler now rejects that fixture with HTTP 422. The three desk-tap fixtures are nonmusical Sound effects used with a mock transcriber. Local Nginx checks covered both a fresh site and a patched site. A 16 MiB upload reached the application, a one-byte excess failed, and the webhook limit stayed unchanged. No live WhatsApp message or production upload was sent.

**Local console, 22 December 2026.** Customers → ⋯ and Settings → WhatsApp connections → Manage phone open the same read-only Number A status and management dialog. Link phone is available when disconnected. The chat lists load the next 200 conversations near the end of the list. Both list APIs accept a zero-based offset after filtering and retain the 1,000-row response cap. This pagination applies to the conversation list. Each thread still opens the latest 500 messages. Agent runs link to Number B conversations. The authenticated Demo cases and Cloud history views remain at `/admin/?view=demo` and `/admin/?view=history` outside the main navigation. The local desktop and mobile checks loaded 202 chats. Simulated checks covered 1,202 chats and overlapping A and B chat IDs.

| Entry point | Purpose |
| --- | --- |
| [admin.ts](src/admin.ts) and [admin.html](src/admin.html) | Basic-auth router and the plain HTML dashboard. Customers opens Number A. AI Agent groups direct console chat, Number B chats, learning, usage and scheduled briefs. Settings groups connections, staff permissions, models, transcription, Google and advanced diagnostics. Mutations use the dashboard request header. The chat viewer is read-only. Cloud media downloads also require admin auth. |
| `/admin/google/connect` and `/admin/google/callback` | OAuth flow with a 10-minute, in-memory, one-use state. The exact registered callback must match the host, using HTTP on localhost and HTTPS otherwise. A Node restart clears outstanding state. |
| [config.ts](src/config.ts) and [.env.example](.env.example) | Environment config. `DATABASE_URL` is mandatory. A business channel needs its phone ID, webhook verify token, and app secret to archive messages. Phone IDs and access tokens control routing and outbound work. Empty `ADMIN_PASSWORD` disables the admin router. |
| [Dockerfile](Dockerfile), [docker-compose.yml](docker-compose.yml), and [production Compose](deploy/docker-compose.prod.yml) | Node 22 runtime with `ffmpeg` in the app image. Local Compose starts PostgreSQL 17. Production mounts database, media and dedicated Number A auth volumes. Its app port binds to loopback, default 3920. |
| [deploy.sh](deploy/deploy.sh), [host Nginx templates](deploy/nginx/host/), and [Deploy workflow](.github/workflows/deploy.yml) | GitHub Actions can deploy on pushes to `main` or on manual dispatch over SSH. Host Nginx terminates TLS and proxies to the app, with Certbot webroot provisioning as needed. The deployment checks local and origin HTTPS health, then the workflow checks public health. The active host-Nginx script requires `MTLS=off`. |
| [Diagnose Nginx](.github/workflows/diagnose-nginx.yml) and [Report deploy host](.github/workflows/report-deploy-host.yml) | Manual operations workflows for inspecting the host and app routing. |

## Local verification

With Node.js 22.18+ and Docker available, run the complete check from the repository root.

```sh
npm ci
npm run check
```

The command runs type checking, the standalone tests, the Demo Cases integration test, and the two-number WhatsApp simulation. Integration tests start a temporary PostgreSQL container with randomly assigned loopback ports, use mocked providers, and remove their databases, temporary media and container when finished. The command does not load the workspace `.env`.

If Docker is unavailable, set `YUNI_TEST_DATABASE_URL` to a dedicated local PostgreSQL server with database creation permission, using a `postgresql://` URL at `127.0.0.1`. The harness creates and drops its own uniquely named databases. For quick checks, run `npm run test:unit` or `npm run typecheck`. To run only the integration checks, use `npm run test:integration`.

For manual app development, use [.env.example](.env.example) to configure a local `.env`, then run `docker compose up -d db` and `npm run dev`. The manual `npm run simulate` command requires `WA_HUMAN_SOURCE=cloud`, targets the configured app and expects the Graph, model and speech routes to point to its mock at `http://localhost:4010`. Use a disposable database and dummy credentials with that command.

## Current gaps and failure boundaries

- The company facts section in [agent-system.md](prompts/agent-system.md) is a placeholder.
- Text PDFs contribute screened text. The linked phone stores photos and screened captions, and the agent number can read them through a vision model. Drive PDF text uses the Google tool path.
- Batch claims prevent automatic re-sends for an already claimed trigger. A process exit after a run claim can leave it in `running`. Briefs also claim before Graph sends and remove the claim on a caught send error. A process exit between claim and send can leave a brief recorded as sent. These are separate database and provider operations.
- The boss tool registry selects the definitions offered to the model. The dispatcher uses a shared runner. Once a tool has been invoked, the route runner stops on failure to avoid repeating writes.

### Feedback analysis and team review (local development, 20 December 2026)

The worker drains feedback_jobs after reply dispatch, ten at a time. Only successful model turns are eligible. Single screened agent messages (text or available audio transcript, up to 2,000 UTF-16 units) can incur an additional chat call pinned to the answering route via classifyOnRoute, with no tools and a 12-second deadline per attempt. Failures retry up to three attempts. No backfill. The model receives only the current message and classification instructions. Only fixed feedback-styles.ts values can enter preferences. The latest eligible turn may update pending evidence, with two matching signals in 30 days normally activating the preference. Local adaptive confirmation (20 December 2026) compares a proposed switch against the previous style using the next independent same-dimension signal within that window. A third unrelated style is unscored. When reversals outnumber confirmations by at least two across the last six scored switches within 30 days, require three matching signals to switch. Recompute after each trial. This measures style stability, not answer quality. Evidence lives in the existing per-conversation and role JSON, expires logically on access and is pruned on subsequent preference writes. Explicit selections and resets clear the corresponding evidence. scripts/adaptive-test.ts and scripts/reply-preferences-check.ts cover reversion, expiry and both roles. Reset deletes scoped jobs, pause cancels outstanding results. Recheck conversation, identity, role, pause and lease after inference. The hourly cleanup removes pending work older than one day and feedback jobs older than 30 days. Original history, run diagnostics and boss rules have separate lifecycles.

Learning in /admin uses authenticated GET and XHR-guarded POST /admin/api/learning. Attribution requires the preceding model reply in the same conversation and role and excludes mismatched quotes. The comparison tracks defaults included in prompts, not whether the model followed them. Aggregate only by configured agent number and role. Three distinct contacts reporting the same issue in 30 days unlock a fixed suggestion. Only an admin can enable or withdraw it. Enabled defaults persist until withdrawn. No automatic prompt editing or model training.

Local checks on 20 December 2026 passed npm run typecheck, scripts/reply-preferences-check.ts and scripts/learning-check.ts against isolated PostgreSQL. The latter supplies synthetic classifier outputs and intercepts model and WhatsApp calls, checks the agent prompt and one send, reset during inference, revoked boss access, threshold, role boundaries and admin authorization. Live model accuracy, production routes and WhatsApp delivery remain unverified.
