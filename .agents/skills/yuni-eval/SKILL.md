---
name: yuni-eval
description: Measure real model handling of fictional Yuni questions and multi-turn customer evidence.
---

# Yuni Eval

Use npm run test:model:release on a disposable loopback PostgreSQL test server with YUNI_TEST_DATABASE_URL and the shared YUNI_GEMINI_KEY in the process environment. The harness creates its own database and sends fictional inputs to Gemini 3.5 Flash Lite using the shared service quota. Keep credentials out of output. Check the process exit status and data/qa/customer-qa.model.json. Distinguish planning, generation, verification, and the synthetic database conversations. Report provider outages as unverified. Preserve failing cases, without lowering assertions to fit a reply.
