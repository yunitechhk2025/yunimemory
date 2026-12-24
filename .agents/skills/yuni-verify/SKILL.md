---
name: yuni-verify
description: Check the running Yuni app after changes and compare admin preview with the WhatsApp simulation.
---

# Yuni Verify

Compare the directory of the process listening on the local app port with git worktree list and git rev-parse HEAD. Preserve local data, auth and linked sessions. Follow AGENTS.md for refresh and run npm run check in the implementation checkout. Verify /health, the authenticated admin page, unauthorized /admin/api/agent-runs, and the mocked WhatsApp path. Report the exact SHA and separate local, simulated and live evidence. Do not send live messages as part of this check.
