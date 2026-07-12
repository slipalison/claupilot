# Changelog

## 0.2.0 — 2026-07-12

- `.github/instructions/*.instructions.md` now materialize as **native Claude Code rules** under
  `.claude/rules/` — `applyTo` globs translate to `paths:` frontmatter, so Claude Code lazy-loads
  each rule exactly when touching matching files (same semantics Copilot gives `applyTo`).
  Previously instructions were only injected into session context.
- Nested directories under `.github/instructions/` are mirrored into `.claude/rules/` and pruned
  when stale; `clean` covers rules.
- Session context now lists the bridged rules (source → rule → globs) instead of inlining bodies,
  with a MUST-read fallback on the very first sync (rules created mid-startup only auto-load from
  the next session on).
- Removed `--inline-limit` / `CLAUPILOT_INLINE_LIMIT` (obsolete — rule bodies are never inlined).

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
