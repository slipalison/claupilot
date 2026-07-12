---
description: Diagnose the claupilot bridge (dry-run — shows what sync would change, without writing)
allowed-tools: Bash(node:*), Bash(git:*)
---

Claupilot check (dry-run) was just executed. Output:

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/claupilot.mjs" check --verbose`

Current git exclude status for `.claude/`:

!`git -C . check-ignore -v .claude/ 2>&1 || echo "(.claude/ is NOT excluded — run /claupilot:sync, or this is not a git repository)"`

Explain to the user:
1. Which Copilot assets were discovered and what would change on the next sync.
2. Whether `.claude/` is properly hidden from git (`.git/info/exclude` — it must never appear in `git status`).
3. Any warnings, and how to fix them. Remind them that `.github/` files are the source of truth and
   generated files under `.claude/` must not be edited by hand.
