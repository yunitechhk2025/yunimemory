---
name: verify-yuni
description: Verify Yuni Memory locally through the real admin console, customer archive, chat preview, benchmark download and signed WhatsApp agent webhook. Use for reproducible browser and delivery evidence after changes or when investigating a user journey.
---

# Verify Yuni Memory

Read the target checkout's AGENTS.md and [feature map](features/README.md). Pick every affected entry point. For a broad check use `all`. This is offline application proof. Record provider accuracy, production health and physical WhatsApp delivery separately.

## Launch

Run as a non-root user at the project root. The implementation has `scripts/start-test-server.ts` and `src/admin/agent-chat.ts`. Check `git worktree list` and `git status --short`. If the requested target lacks these files, report that gap. Never silently switch revisions. The older desktop checkout can explicitly drive its sibling implementation as below.

Use Node 22.18+ with the checkout's npm dependencies (`npm ci` in a fresh checkout), PostgreSQL 17 server tools and Playwright with installed Chromium or Google Chrome. On this Mac, Codex provides Node and Playwright. When Node is missing from PATH, run:

```sh
export PATH="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin:$PATH"
```

The helper finds Playwright in the project, Codex runtime or user cache, and initdb and pg_ctl in the cache or PATH. For an Apple Silicon Mac missing the tools, install them outside the project with npm:

```sh
npm install --prefix "$HOME/.cache/yuni-verify" @embedded-postgres/darwin-arm64@17.12.0-beta.19 playwright@1.62.1
"$HOME/.cache/yuni-verify/node_modules/.bin/playwright" install chromium
```

Each invocation creates an empty password-protected cluster, checks its data directory, and launches the real `src/server.ts` via the project's `startTestServer` on an ephemeral loopback port. Startup applies `db/schema.sql`. The helper seeds two fictional direct chats, a group exclusion and a boss, plus separate empty media and linked-phone locations. It passes fixture credentials and loopback Graph and model endpoints to the child without loading .env. Never use the shared dev server, a linked phone or real credentials for these journeys. Independent runs use different ports, profiles, databases and evidence directories.

```sh
V=.agents/skills/verify-yuni/scripts/verify.mjs
"$V" all
```

From the older `yunimemory` folder when testing the current sibling implementation, use `"$V" all ../yunimemory-nicknames`. Append the checkout argument in the same way for every command below. Confirm the root and SHA in the report. The helper exits after teardown. Readiness is the line `Ready · authenticated directory` with Alex VIP and Mina Lake. A listening line alone is insufficient.

## Doctor

Run `"$V" doctor` for a fresh launch and read-only probes after seeding. Every journey calls those same probes on its own instance before driving it. Check the child-reported loopback origin, unchanged Git revision, health JSON, unauthenticated 401 responses, authenticated Yuni page and the two expected contacts without the group. Never redirect the doctor at an arbitrary URL.

## Drive

- `"$V" customers` searches an empty result and a matching message, then opens the transcript.
- `"$V" preview` submits the VIP count by Send and Enter, checks the UI and API, and clears the preview.
- `"$V" boss` sends an invalid signature and two copies of one valid signed event to the local agent webhook. It verifies the worker, mock delivery, database receipt, protected API and rendered conversation.
- `"$V" benchmark` searches Y001 and compares the downloaded JSON with the authenticated API.

Use [the feature recipes](features/README.md) for selectors and side effects. The app's ordinary dev command is `npm run dev` on port 3000 by default. It can restore linked sessions, so the helper uses the isolated production entry point instead. Keep the existing `npm run check` and separate configured-model evaluations for changes that require them.

## Evidence

Use the absolute directory printed after `Evidence`, under the invoking folder's `data/qa/verify-yuni/run-*`. Require zero exit, `PASS`, `proof.json` with the intended checkout, revision, changes, actions, responses, mock activity and teardown, and the feature's PNG and accessibility snapshots. Check both the input action and the resulting state. Inspect the downloaded files for benchmark runs. Retain failed evidence and identify the failed entry point. The machine checks stop at the first failure. Later journeys remain unverified.

The model fixture selects a saved-name search and formats the actual count. The local Graph receiver records synthetic requests. No customer sessions or live integrations are needed. Verify zero Graph events and zero Cloud message rows for read-only journeys, then exactly one text delivery for the duplicated webhook. The browser blocks external requests. These checks cover the configured paths and do not constitute a general network audit.

## Cleanup

The helper closes its own browser, app child, mock and database connection, stops its private PostgreSQL cluster by data directory and removes scratch files in a finally block. Confirm the cleanup entries in `proof.json` and the surviving evidence directory. If interrupted, wait for cleanup. If shutdown fails, inspect the reported scratch directory and its postmaster.pid before using pg_ctl on that exact owned cluster. Never kill by process name or delete the proof directory.
