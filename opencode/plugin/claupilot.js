/**
 * claupilot — OpenCode plugin.
 *
 * Bridges a repository's GitHub Copilot customization (.github/copilot-instructions.md,
 * instructions/, prompts/, agents/, skills/, AGENTS.md) into OpenCode's native layout at
 * session start — without committing anything OpenCode-specific to the repository.
 *
 * On every session it runs `claupilot sync --target opencode`, which:
 *   • generates .opencode/agents/*.md and .opencode/commands/*.md,
 *   • links .github/skills/** into .opencode/skills/,
 *   • writes .opencode/opencode.json pointing `instructions` at the .github/ files,
 *   • keeps all of the above out of git via .git/info/exclude (never .gitignore).
 * It then merges the discovered instruction files into the in-memory config so they also
 * apply in the current session (OpenCode unions + dedupes `instructions`, so this never
 * double-loads and never clobbers the user's own opencode.json).
 *
 * Install (global — bridges every repo you open):
 *   mkdir -p ~/.config/opencode/plugin
 *   cp opencode/plugin/claupilot.js ~/.config/opencode/plugin/claupilot.js
 *   # or fetch it:
 *   # curl -fsSL https://raw.githubusercontent.com/slipalison/claupilot/main/opencode/plugin/claupilot.js \
 *   #   -o ~/.config/opencode/plugin/claupilot.js
 *
 * Install (per-repo, local only): copy to <repo>/.opencode/plugin/claupilot.js
 * (that path is itself git-excluded by the sync, so it stays local).
 *
 * Requires Node.js >= 18 on PATH and claupilot >= 0.3.0 (fetched on demand via npx).
 * Set CLAUPILOT_DISABLE=1 to make this a no-op. Never breaks a session: any failure is
 * swallowed and OpenCode starts normally.
 */
export const claupilot = async ({ $, directory, worktree }) => {
  const root = worktree || directory;
  let injected = {};

  if (root && process.env.CLAUPILOT_DISABLE !== '1') {
    try {
      // The CLI writes .opencode/ and prints {"instructions":[...]} on stdout (--hook mode).
      const res = await $`npx --yes @slipalison/claupilot sync --target opencode --hook --project ${root}`
        .quiet()
        .nothrow();
      const stdout = (res && res.stdout ? res.stdout.toString() : '').trim();
      if (stdout) injected = JSON.parse(stdout);
    } catch {
      // never break the session — the on-disk .opencode/opencode.json (if the CLI wrote it)
      // is picked up by OpenCode on its own from the next session.
    }
  }

  return {
    config: async (config) => {
      const list = injected && Array.isArray(injected.instructions) ? injected.instructions : [];
      if (list.length) config.instructions = [...(config.instructions ?? []), ...list];
    },
  };
};
