# Changelog

## 0.1.0 — 2026-07-11

Initial release.

- SessionStart hook injects `.github/copilot-instructions.md`, `AGENTS.md` and
  `.github/instructions/*.instructions.md` (inline when small, MUST-read pointers when large,
  `applyTo` globs surfaced) into the Claude Code session.
- `.github/agents/*.md` / `*.agent.md` → `.claude/agents/` with tool-name mapping
  (Copilot canonical names + aliases + VS Code vocabulary + MCP `server/tool`), model mapping
  and `skills` passthrough.
- `.github/prompts/*.prompt.md` → `.claude/commands/` with `${input:*}` → `$ARGUMENTS`/`$1..$N`
  translation, `name`/`argument-hint`/custom `agent` support.
- `.github/skills/` and `.agents/skills/` → `.claude/skills/` via junction (Windows) or symlink
  (POSIX), with copy fallback (`--no-links`).
- All output kept out of git via a managed `.git/info/exclude` block — `.gitignore` is never touched.
- Managed-marker system: unmanaged files are never modified; stale generated files are removed;
  sync is idempotent.
- `sync`, `check` (dry-run), `clean`, `context` commands; `--hook` mode for Claude Code;
  `/claupilot:sync` and `/claupilot:doctor` plugin commands.
- Cross-platform: Windows and Linux/macOS. Zero runtime dependencies. Node >= 18.
