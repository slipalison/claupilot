# claupilot — development guide

Bridge that lets **Claude Code** and **OpenCode** consume a repository's GitHub Copilot customization
(`.github/copilot-instructions.md`, `instructions/`, `prompts/`, `agents/`, `skills/`, `AGENTS.md`)
without committing any tool-specific file to that repository. Ships as a Claude Code plugin
(SessionStart hook), an OpenCode plugin (`opencode/plugin/claupilot.js`), and a standalone CLI
(`npx @slipalison/claupilot`). Target is selected with `--target claude|opencode|both` (default
`claude`).

## Commands

- `npm test` — full suite (`test/run.mjs`, plain node, no framework)
- `npm run test:coverage` — same suite under c8, lcov output for SonarQube
- `node scripts/claupilot.mjs sync --project <dir> --verbose` — run the Claude bridge against any repo
- `node scripts/claupilot.mjs sync --target opencode --project <dir> --verbose` — OpenCode bridge
- `node scripts/claupilot.mjs context --project <dir>` — preview injected session context (dry-run)
- `claude plugin validate .` — validate plugin/marketplace manifests

## Architecture

Everything lives in `scripts/claupilot.mjs` (single file, ESM, **zero runtime dependencies** — hard
requirement, it runs as a session-start hook on every machine). `discover()` reads the Copilot
`.github/` assets into a **target-agnostic** structure; each target then owns its translate → sync →
exclude → inject stages:

- **claude** (default, unchanged): translate → sync into `<repo>/.claude/{agents,commands,rules,skills}`
  → `/.claude/` exclude block → emit SessionStart `additionalContext` JSON (`--hook`).
- **opencode**: `translate*OpenCode` → sync into `<repo>/.opencode/{agents,commands,skills}` + write
  `.opencode/opencode.json` (`instructions` referencing the `.github/` files in place) → `/.opencode/`
  exclude block → emit `{"instructions":[...]}` JSON (`--hook`, consumed by the OpenCode plugin's
  `config` hook). Tools map to an OpenCode `permission` allow/deny map; models are dropped (OpenCode
  needs a pinned `provider/model` slug) and noted; `AGENTS.md` is read natively so it is not bridged.

Adding a target = add its `translate*`/`runSync*`/exclude wrappers and route it in `main()`; keep the
default (`claude`) path byte-identical.

Key invariants — do not break these:

- **Never touch unmanaged files.** Generated agents/commands carry an HTML marker comment
  (`claupilot:managed source=... hash=...`); skill copies carry `.claupilot-managed.json`; skill links
  must resolve into `.github/skills/` or `.agents/skills/`; the OpenCode `opencode.json` is owned only
  when its `.claupilot.json` sidecar is present (an unmanaged `opencode.json` is skipped + warned).
  Anything without a marker is the user's.
- **Idempotent.** Re-running sync with unchanged sources writes nothing (hash comparison).
- **Hook mode never fails.** `--hook` always exits 0; stdout is reserved for the JSON payload,
  warnings go to stderr.
- **Git-invisible.** Only `.git/info/exclude` is edited — one block per target between
  `>>> claupilot`/`>>> claupilot:opencode` markers — never `.gitignore`, never anything tracked.
- **Cross-platform.** Windows junctions (no admin) vs POSIX symlinks, copy fallback; tolerate
  CRLF and BOM in all parsed files; build paths with `node:path`.

Tests are fixture-based: `test/fixtures/basic` is copied to a temp dir per test, the CLI runs as a
child process, results are asserted on disk. Add a test for every new translation rule (both targets).

## Releasing

1. Bump the version in **three files**: `package.json`, `.claude-plugin/plugin.json`,
   `.claude-plugin/marketplace.json` (metadata.version).
2. Update `CHANGELOG.md`.
3. Tag `vX.Y.Z` and push the tag — `release.yml` re-runs tests on Linux+Windows, checks the
   version alignment, publishes to npm with provenance (needs `NPM_TOKEN` secret) and creates the
   GitHub Release.

CI (`ci.yml`) runs the matrix (ubuntu/windows × node 18/20/24), validates the plugin manifest,
does an npm publish dry-run, and runs SonarQube with a blocking quality gate (skipped automatically
when the `SONAR_TOKEN` secret is absent, e.g. on forks).
