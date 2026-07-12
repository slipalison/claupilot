---
description: Re-sync the repository's GitHub Copilot customization (.github/) into local Claude Code assets
allowed-tools: Bash(node:*)
---

Claupilot sync was just executed. Output:

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/claupilot.mjs" sync --verbose`

Summarize the result for the user in one short paragraph: what was created, updated, removed or skipped.
If skills were linked for the first time, mention they become available at the next session start.
If the output above is empty or shows an error, diagnose it: `node` (>= 18) must be on PATH, and the
project must contain GitHub Copilot customization (`.github/copilot-instructions.md`,
`.github/instructions/`, `.github/prompts/`, `.github/agents/`, `.github/skills/` or `AGENTS.md`).
