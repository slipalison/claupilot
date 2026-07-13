# Changelog

## 0.3.0 — 2026-07-13

- **OpenCode support.** `--target opencode` (or `both`) bridges the same `.github/` Copilot
  layout into [OpenCode](https://opencode.ai)'s native customization; `--target claude`
  stays the default, so existing behavior is unchanged.
  - `.github/agents/*.md` → `.opencode/agents/*.md` (`mode: subagent`; Copilot tool allowlists
    become an OpenCode `permission` map, or inherit-all + note when a token can't be mapped).
  - `.github/prompts/*.prompt.md` → `.opencode/commands/*.md` (`${input:*}` → `$ARGUMENTS`/`$1..$N`).
  - `.github/copilot-instructions.md` and `.github/instructions/*.instructions.md` are referenced
    in place from `.opencode/opencode.json` `instructions` (no copy — `.github/` stays the source
    of truth; OpenCode has no `applyTo` scoping, so they load unconditionally). `AGENTS.md` is read
    natively by OpenCode and needs no bridging.
  - `.github/skills/` and `.agents/skills/` → `.opencode/skills/` (junction/symlink, copy fallback).
  - Everything stays out of git via a separate `/.opencode/` block in `.git/info/exclude`; a
    pre-existing, unmanaged `.opencode/opencode.json` is never modified (skip + warn).
- **OpenCode plugin** (`opencode/plugin/claupilot.js`): drop it in `~/.config/opencode/plugin/`
  for zero-effort auto-sync every session (the analog of the Claude Code SessionStart hook). It
  runs `sync --target opencode` and merges the discovered instruction files into the in-memory
  config so they apply immediately.
- New `--target claude|opencode|both` flag and `CLAUPILOT_TARGET` env var; `check`, `clean` and
  `context` are all target-aware. Model hints with no OpenCode equivalent are dropped (OpenCode
  uses its configured model) and noted, mirroring the Claude translator's conservative stance.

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
