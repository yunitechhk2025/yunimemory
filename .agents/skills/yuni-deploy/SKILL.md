---
name: yuni-deploy
description: Prepare a Yuni release or execute a deployment when explicitly authorized.
---

# Yuni Deploy

Identify the intended clean worktree, remote main and exact commit. Inspect AGENTS.md and .github/workflows/deploy.yml. Run npm run check and confirm the configured model gate passes before release. A push to main deploys. Require explicit deployment authorization before pushing or dispatching. Check the matching Actions run, deployed revision, health, read-only linked state, agent configuration and unauthenticated admin denial. Preserve unrelated edits. Report any gaps and never send a live WhatsApp test without authorization.
