#!/usr/bin/env node
// claupilot test suite — plain node, zero deps. Run: node test/run.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', 'scripts', 'claupilot.mjs');
const FIXTURE = path.join(here, 'fixtures', 'basic');

const HAS_GIT = spawnSync('git', ['--version'], { shell: false }).status === 0;

function mkProject({ git = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claupilot-test-'));
  fs.cpSync(FIXTURE, dir, { recursive: true });
  if (git && HAS_GIT) {
    const r = spawnSync('git', ['init', '-q'], { cwd: dir, shell: false });
    assert.equal(r.status, 0, 'git init failed');
  }
  return dir;
}

function run(args, { cwd, stdin } = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CLAUPILOT_DISABLE;
  delete env.CLAUPILOT_NO_LINKS;
  delete env.CLAUPILOT_INLINE_LIMIT;
  delete env.CLAUPILOT_TARGET;
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: cwd || process.cwd(),
    input: stdin,
    encoding: 'utf8',
    env,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const exists = (...p) => fs.existsSync(path.join(...p));

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (e) {
    failures.push({ name, e });
    console.log(`  FAIL  ${name}\n        ${String(e.message || e).split('\n').join('\n        ')}`);
  }
}

// ---------------------------------------------------------------------------

console.log('claupilot tests\n');

test('sync generates agent with mapped tools, model and marker', () => {
  const p = mkProject();
  const r = run(['sync', '--project', p]);
  assert.equal(r.status, 0, r.stderr);
  const agent = read(p, '.claude', 'agents', 'db-expert.md');
  assert.match(agent, /name: db-expert/);
  assert.match(agent, /description: "Database migration and query optimization expert"/);
  assert.match(agent, /tools: \[.*Bash.*\]/);
  assert.match(agent, /Read/);
  assert.match(agent, /Write/);
  assert.match(agent, /model: sonnet/);
  assert.match(agent, /claupilot:managed source="\.github\/agents\/db-expert\.md"/);
  assert.match(agent, /You are a database expert/);
});

test('sync generates slash command with $ARGUMENTS and argument-hint', () => {
  const p = mkProject();
  run(['sync', '--project', p]);
  const cmd = read(p, '.claude', 'commands', 'review.md');
  assert.match(cmd, /description: "Review code for security issues"/);
  assert.match(cmd, /argument-hint: "<target>"/);
  assert.match(cmd, /Review \$ARGUMENTS for security issues\./);
  assert.doesNotMatch(cmd, /\$\{input/);
  assert.match(cmd, /claupilot:managed source="\.github\/prompts\/review\.prompt\.md"/);
  // Copilot-only fields must not leak
  assert.doesNotMatch(cmd, /^mode:/m);
  assert.doesNotMatch(cmd, /^tools:/m);
});

test('multiple ${input:*} variables become $1..$N', () => {
  const p = mkProject();
  fs.writeFileSync(path.join(p, '.github', 'prompts', 'migrate.prompt.md'), [
    '---',
    'description: "Migrate a module"',
    '---',
    'Migrate ${input:module} from ${input:from} to ${input:to}. Repeat: module=${input:module}.',
    '',
  ].join('\n'));
  run(['sync', '--project', p]);
  const cmd = read(p, '.claude', 'commands', 'migrate.md');
  assert.match(cmd, /Migrate \$1 from \$2 to \$3\. Repeat: module=\$1\./);
  assert.match(cmd, /argument-hint: "<module> <from> <to>"/);
});

test('sync links skill directory (content readable through link/copy)', () => {
  const p = mkProject();
  run(['sync', '--project', p]);
  const skillMd = read(p, '.claude', 'skills', 'pdf-tools', 'SKILL.md');
  assert.match(skillMd, /Extract text and tables/);
  assert.ok(exists(p, '.claude', 'skills', 'pdf-tools', 'scripts', 'extract.py'));
});

test('git exclude block added once, idempotently', function () {
  if (!HAS_GIT) return; // environment without git: covered by non-git test
  const p = mkProject();
  run(['sync', '--project', p]);
  run(['sync', '--project', p]);
  const excl = read(p, '.git', 'info', 'exclude');
  assert.equal(excl.split('>>> claupilot').length, 2, 'exclude block duplicated');
  assert.match(excl, /^\/\.claude\/$/m);
  // git must consider .claude untracked-and-ignored
  const st = spawnSync('git', ['status', '--porcelain'], { cwd: p, encoding: 'utf8', shell: false });
  assert.doesNotMatch(st.stdout, /\.claude/);
});

test('hook mode emits SessionStart additionalContext JSON', () => {
  const p = mkProject();
  const r = run(['sync', '--hook'], { stdin: JSON.stringify({ cwd: p, source: 'startup' }) });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(ctx, /Package manager is pnpm/);              // copilot-instructions inlined
  assert.match(ctx, /pnpm test/);                            // AGENTS.md inlined
  assert.match(ctx, /applies to: `\*\*\/\*\.ts, \*\*\/\*\.tsx`/); // applyTo surfaced (normalized)
  assert.match(ctx, /\.claude\/rules\/typescript\.md/);      // bridged rule listed
  assert.doesNotMatch(ctx, /Use strict mode\./);             // rule body lives in the rule, not context
  assert.match(ctx, /MUST\s+Read the corresponding source/); // first-sync fallback while rules not loaded
  assert.match(ctx, /pdf-tools/);                            // bridged skill listed
  assert.match(ctx, /\/review/);                             // bridged command listed
});

test('instructions become path-scoped rules under .claude/rules', () => {
  const p = mkProject();
  run(['sync', '--project', p]);
  const rule = read(p, '.claude', 'rules', 'typescript.md');
  assert.match(rule, /^---\npaths:\n  - "\*\*\/\*\.ts"\n  - "\*\*\/\*\.tsx"\n---\n/);
  assert.match(rule, /claupilot:managed source="\.github\/instructions\/typescript\.instructions\.md"/);
  assert.match(rule, /> TypeScript conventions/);
  assert.match(rule, /Use strict mode\./);
});

test('applyTo "**" (or missing) produces an unconditional rule without paths', () => {
  const p = mkProject();
  fs.writeFileSync(path.join(p, '.github', 'instructions', 'always.instructions.md'), [
    '---',
    'applyTo: "**"',
    '---',
    'Always follow the team glossary.',
    '',
  ].join('\n'));
  run(['sync', '--project', p]);
  const rule = read(p, '.claude', 'rules', 'always.md');
  assert.doesNotMatch(rule, /paths:/);
  assert.match(rule, /^<!-- claupilot:managed/);
  assert.match(rule, /team glossary/);
});

test('nested instruction dirs are mirrored and pruned when stale', () => {
  const p = mkProject();
  const sub = path.join(p, '.github', 'instructions', 'backend');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'api.instructions.md'),
    '---\napplyTo: "src/api/**"\n---\nValidate all inputs.\n');
  run(['sync', '--project', p]);
  assert.match(read(p, '.claude', 'rules', 'backend', 'api.md'), /Validate all inputs\./);
  fs.rmSync(sub, { recursive: true });
  run(['sync', '--project', p]);
  assert.ok(!exists(p, '.claude', 'rules', 'backend'), 'empty rule subdir should be pruned');
});

test('second sync context drops the first-sync MUST-read fallback', () => {
  const p = mkProject();
  run(['sync', '--project', p]);
  const r = run(['sync', '--hook'], { stdin: JSON.stringify({ cwd: p, source: 'startup' }) });
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /\.claude\/rules\/typescript\.md/);
  assert.doesNotMatch(ctx, /MUST\s+Read the corresponding source/);
});

test('second sync is a no-op (idempotent)', () => {
  const p = mkProject();
  run(['sync', '--project', p]);
  const before = read(p, '.claude', 'agents', 'db-expert.md');
  const r = run(['sync', '--project', p, '--verbose']);
  assert.match(r.stdout, /unchanged/);
  assert.doesNotMatch(r.stdout, /created:/);
  assert.equal(read(p, '.claude', 'agents', 'db-expert.md'), before);
});

test('source edit triggers regeneration', () => {
  const p = mkProject();
  run(['sync', '--project', p]);
  const src = path.join(p, '.github', 'agents', 'db-expert.md');
  fs.writeFileSync(src, read(src).replace('database expert', 'database wizard'));
  const r = run(['sync', '--project', p, '--verbose']);
  assert.match(r.stdout, /updated/);
  assert.match(read(p, '.claude', 'agents', 'db-expert.md'), /database wizard/);
});

test('deleted source removes generated file and skill link (stale cleanup)', () => {
  const p = mkProject();
  run(['sync', '--project', p]);
  fs.rmSync(path.join(p, '.github', 'agents', 'db-expert.md'));
  fs.rmSync(path.join(p, '.github', 'skills', 'pdf-tools'), { recursive: true });
  run(['sync', '--project', p]);
  assert.ok(!exists(p, '.claude', 'agents', 'db-expert.md'), 'stale agent not removed');
  assert.ok(!exists(p, '.claude', 'skills', 'pdf-tools'), 'stale skill not removed');
});

test('user files without claupilot marker are never touched', () => {
  const p = mkProject();
  fs.mkdirSync(path.join(p, '.claude', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(p, '.claude', 'commands', 'review.md'), 'MINE, HANDS OFF');
  const r = run(['sync', '--project', p, '--verbose']);
  assert.equal(read(p, '.claude', 'commands', 'review.md'), 'MINE, HANDS OFF');
  assert.match(r.stdout, /skipped/);
  // clean must not remove it either
  run(['clean', '--project', p]);
  assert.equal(read(p, '.claude', 'commands', 'review.md'), 'MINE, HANDS OFF');
});

test('clean removes everything claupilot created', () => {
  const p = mkProject();
  run(['sync', '--project', p]);
  run(['clean', '--project', p]);
  assert.ok(!exists(p, '.claude', 'agents', 'db-expert.md'));
  assert.ok(!exists(p, '.claude', 'commands', 'review.md'));
  assert.ok(!exists(p, '.claude', 'rules', 'typescript.md'));
  assert.ok(!exists(p, '.claude', 'skills', 'pdf-tools'));
  if (HAS_GIT) assert.doesNotMatch(read(p, '.git', 'info', 'exclude'), />>> claupilot/);
});

test('non-git project works (warning only)', () => {
  const p = mkProject({ git: false });
  const r = run(['sync', '--project', p, '--verbose']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /not a git repository/);
  assert.ok(exists(p, '.claude', 'agents', 'db-expert.md'));
});

test('repo without any Copilot customization: hook emits nothing', () => {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'claupilot-empty-'));
  const r = run(['sync', '--hook'], { stdin: JSON.stringify({ cwd: p }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '');
  assert.ok(!exists(p, '.claude'), '.claude must not be created in repos without Copilot files');
});

test('check (dry-run) reports without writing', () => {
  const p = mkProject();
  const r = run(['check', '--project', p, '--verbose']);
  assert.match(r.stdout, /created/);
  assert.ok(!exists(p, '.claude'), 'check must not write');
});

test('--no-links copies skill with managed marker', () => {
  const p = mkProject();
  run(['sync', '--project', p, '--no-links']);
  const st = fs.lstatSync(path.join(p, '.claude', 'skills', 'pdf-tools'));
  assert.ok(!st.isSymbolicLink(), 'expected a real directory copy');
  assert.ok(exists(p, '.claude', 'skills', 'pdf-tools', '.claupilot-managed.json'));
  // copied skill refreshes when source changes
  const src = path.join(p, '.github', 'skills', 'pdf-tools', 'SKILL.md');
  fs.writeFileSync(src, read(src) + '\nNEW LINE\n');
  run(['sync', '--project', p, '--no-links']);
  assert.match(read(p, '.claude', 'skills', 'pdf-tools', 'SKILL.md'), /NEW LINE/);
});

test('NAME.agent.md extension is accepted and stripped', () => {
  const p = mkProject();
  fs.writeFileSync(path.join(p, '.github', 'agents', 'security-auditor.agent.md'), [
    '---',
    'description: Audits code for security issues',
    'tools: ["execute", "read", "search"]',
    '---',
    'You are a security auditor.',
    '',
  ].join('\n'));
  run(['sync', '--project', p]);
  const agent = read(p, '.claude', 'agents', 'security-auditor.md');
  assert.match(agent, /name: security-auditor/);
  assert.match(agent, /tools: \[/);
  assert.match(agent, /Bash/);
  assert.match(agent, /Grep/);
});

test('unknown Copilot tool → tools omitted (inherit all) with explanatory note', () => {
  const p = mkProject();
  fs.writeFileSync(path.join(p, '.github', 'agents', 'gh-helper.md'), [
    '---',
    'description: Works with GitHub issues',
    'tools: ["read", "some-weird-tool"]',
    '---',
    'Body.',
    '',
  ].join('\n'));
  run(['sync', '--project', p]);
  const agent = read(p, '.claude', 'agents', 'gh-helper.md');
  assert.doesNotMatch(agent, /^tools:/m);
  assert.match(agent, /claupilot:notes.*some-weird-tool/);
});

test('MCP tool "server/tool" maps to mcp__server__tool', () => {
  const p = mkProject();
  fs.writeFileSync(path.join(p, '.github', 'agents', 'issue-bot.md'), [
    '---',
    'description: Manages issues via MCP',
    'tools: ["read", "github/get_issue"]',
    '---',
    'Body.',
    '',
  ].join('\n'));
  run(['sync', '--project', p]);
  const agent = read(p, '.claude', 'agents', 'issue-bot.md');
  assert.match(agent, /tools: \[.*mcp__github__get_issue.*\]/);
});

test('prompt frontmatter name/argument-hint/custom agent are honored', () => {
  const p = mkProject();
  fs.writeFileSync(path.join(p, '.github', 'prompts', 'db-review.prompt.md'), [
    '---',
    'name: review-db',
    'description: Review database changes',
    "argument-hint: 'migration file path'",
    'agent: db-expert',
    '---',
    'Review the migration at ${input:file}.',
    '',
  ].join('\n'));
  run(['sync', '--project', p]);
  assert.ok(exists(p, '.claude', 'commands', 'review-db.md'), 'frontmatter name should define the command name');
  const cmd = read(p, '.claude', 'commands', 'review-db.md');
  assert.match(cmd, /argument-hint: "migration file path"/);
  assert.match(cmd, /agent: db-expert/);
  assert.match(cmd, /Review the migration at \$ARGUMENTS\./);
});

test('.agents/skills is discovered as a secondary skill source', () => {
  const p = mkProject();
  const dir = path.join(p, '.agents', 'skills', 'changelog');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: changelog\ndescription: Writes changelogs\n---\nBody.\n');
  run(['sync', '--project', p]);
  assert.ok(exists(p, '.claude', 'skills', 'changelog', 'SKILL.md'));
});

// ---------------------------------------------------------------------------
// OpenCode target (--target opencode)

test('opencode: agent is generated with subagent mode, mapped permission and marker', () => {
  const p = mkProject();
  const r = run(['sync', '--target', 'opencode', '--project', p]);
  assert.equal(r.status, 0, r.stderr);
  const agent = read(p, '.opencode', 'agents', 'db-expert.md');
  assert.match(agent, /description: "Database migration and query optimization expert"/);
  assert.match(agent, /^mode: subagent$/m);
  // Copilot ["shell","read","write"] → allow bash/read/edit, deny the rest of the managed set
  assert.match(agent, /^permission:$/m);
  assert.match(agent, /^ {2}bash: allow$/m);
  assert.match(agent, /^ {2}read: allow$/m);
  assert.match(agent, /^ {2}edit: allow$/m);
  assert.match(agent, /^ {2}grep: deny$/m);
  assert.match(agent, /^ {2}websearch: deny$/m);
  assert.match(agent, /claupilot:managed source="\.github\/agents\/db-expert\.md"/);
  assert.match(agent, /You are a database expert/);
  // Claude-only shapes must not leak
  assert.doesNotMatch(agent, /^tools: \[/m);
  assert.doesNotMatch(agent, /^model:/m);
});

test('opencode: model has no OpenCode alias → dropped with a note', () => {
  const p = mkProject();
  run(['sync', '--target', 'opencode', '--project', p]);
  const agent = read(p, '.opencode', 'agents', 'db-expert.md');
  assert.match(agent, /claupilot:notes.*claude-sonnet-4\.5.*not carried over/);
});

test('opencode: prompt becomes a command with $ARGUMENTS and no argument-hint', () => {
  const p = mkProject();
  run(['sync', '--target', 'opencode', '--project', p]);
  const cmd = read(p, '.opencode', 'commands', 'review.md');
  assert.match(cmd, /description: "Review code for security issues"/);
  assert.match(cmd, /Review \$ARGUMENTS for security issues\./);
  assert.doesNotMatch(cmd, /\$\{input/);
  // OpenCode commands have no argument-hint field
  assert.doesNotMatch(cmd, /argument-hint/);
  assert.match(cmd, /claupilot:managed source="\.github\/prompts\/review\.prompt\.md"/);
});

test('opencode: instructions are referenced in place via opencode.json + sidecar', () => {
  const p = mkProject();
  run(['sync', '--target', 'opencode', '--project', p]);
  const cfg = JSON.parse(read(p, '.opencode', 'opencode.json'));
  assert.equal(cfg.$schema, 'https://opencode.ai/config.json');
  assert.deepEqual(cfg.instructions, [
    '.github/copilot-instructions.md',
    '.github/instructions/typescript.instructions.md',
  ]);
  // ownership sidecar exists and records the same list
  const sidecar = JSON.parse(read(p, '.opencode', '.claupilot.json'));
  assert.equal(sidecar.managed, 'opencode.json');
  assert.deepEqual(sidecar.instructions, cfg.instructions);
  // AGENTS.md is read natively by OpenCode — never duplicated into opencode.json
  assert.doesNotMatch(read(p, '.opencode', 'opencode.json'), /AGENTS\.md/);
});

test('opencode: skill directory is linked under .opencode/skills', () => {
  const p = mkProject();
  run(['sync', '--target', 'opencode', '--project', p]);
  assert.match(read(p, '.opencode', 'skills', 'pdf-tools', 'SKILL.md'), /Extract text and tables/);
  assert.ok(exists(p, '.opencode', 'skills', 'pdf-tools', 'scripts', 'extract.py'));
});

test('opencode: git exclude adds a separate /.opencode/ block, idempotently', function () {
  if (!HAS_GIT) return;
  const p = mkProject();
  run(['sync', '--target', 'opencode', '--project', p]);
  run(['sync', '--target', 'opencode', '--project', p]);
  const excl = read(p, '.git', 'info', 'exclude');
  assert.equal(excl.split('>>> claupilot:opencode').length, 2, 'opencode exclude block duplicated');
  assert.match(excl, /^\/\.opencode\/$/m);
  // the git-status effect of an exclude block is already covered by the Claude exclude test;
  // here we assert the /.opencode/ block itself is written once and only once.
});

test('opencode: --hook emits {instructions:[...]} JSON on stdout', () => {
  const p = mkProject();
  const r = run(['sync', '--target', 'opencode', '--hook'], { stdin: JSON.stringify({ cwd: p }) });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.instructions, [
    '.github/copilot-instructions.md',
    '.github/instructions/typescript.instructions.md',
  ]);
  // must NOT emit the Claude SessionStart shape
  assert.equal(out.hookSpecificOutput, undefined);
});

test('opencode: second sync is a no-op (idempotent)', () => {
  const p = mkProject();
  run(['sync', '--target', 'opencode', '--project', p]);
  const before = read(p, '.opencode', 'agents', 'db-expert.md');
  const r = run(['sync', '--target', 'opencode', '--project', p, '--verbose']);
  assert.match(r.stdout, /unchanged/);
  assert.doesNotMatch(r.stdout, /created:/);
  assert.equal(read(p, '.opencode', 'agents', 'db-expert.md'), before);
});

test('opencode: unmappable tool → no permission block (inherit all) with a note', () => {
  const p = mkProject();
  fs.writeFileSync(path.join(p, '.github', 'agents', 'gh-helper.md'), [
    '---',
    'description: Works with GitHub issues',
    'tools: ["read", "some-weird-tool"]',
    '---',
    'Body.',
    '',
  ].join('\n'));
  run(['sync', '--target', 'opencode', '--project', p]);
  const agent = read(p, '.opencode', 'agents', 'gh-helper.md');
  assert.doesNotMatch(agent, /^permission:$/m);
  assert.match(agent, /claupilot:notes.*some-weird-tool/);
});

test('opencode: MCP "server/tool" is not restricted (inherit all) with a note', () => {
  const p = mkProject();
  fs.writeFileSync(path.join(p, '.github', 'agents', 'issue-bot.md'), [
    '---',
    'description: Manages issues via MCP',
    'tools: ["read", "github/get_issue"]',
    '---',
    'Body.',
    '',
  ].join('\n'));
  run(['sync', '--target', 'opencode', '--project', p]);
  const agent = read(p, '.opencode', 'agents', 'issue-bot.md');
  assert.doesNotMatch(agent, /^permission:$/m);
  assert.match(agent, /claupilot:notes.*github\/get_issue/);
});

test('opencode: pre-existing unmanaged opencode.json is left untouched', () => {
  const p = mkProject();
  fs.mkdirSync(path.join(p, '.opencode'), { recursive: true });
  const mine = '{\n  "model": "anthropic/claude-sonnet-4"\n}\n';
  fs.writeFileSync(path.join(p, '.opencode', 'opencode.json'), mine);
  const r = run(['sync', '--target', 'opencode', '--project', p, '--verbose']);
  assert.equal(read(p, '.opencode', 'opencode.json'), mine, 'user opencode.json was modified');
  assert.match(r.stdout, /skipped/);
  assert.ok(!exists(p, '.opencode', '.claupilot.json'), 'sidecar must not be written when skipping');
  // the other assets are still bridged
  assert.ok(exists(p, '.opencode', 'agents', 'db-expert.md'));
});

test('opencode: deleted source removes generated file and prunes config (stale cleanup)', () => {
  const p = mkProject();
  run(['sync', '--target', 'opencode', '--project', p]);
  fs.rmSync(path.join(p, '.github', 'agents', 'db-expert.md'));
  fs.rmSync(path.join(p, '.github', 'copilot-instructions.md'));
  fs.rmSync(path.join(p, '.github', 'instructions', 'typescript.instructions.md'));
  run(['sync', '--target', 'opencode', '--project', p]);
  assert.ok(!exists(p, '.opencode', 'agents', 'db-expert.md'), 'stale agent not removed');
  // no instruction sources left → managed opencode.json is removed
  assert.ok(!exists(p, '.opencode', 'opencode.json'), 'stale opencode.json not removed');
});

test('opencode: user file without marker is never touched', () => {
  const p = mkProject();
  fs.mkdirSync(path.join(p, '.opencode', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(p, '.opencode', 'commands', 'review.md'), 'MINE, HANDS OFF');
  const r = run(['sync', '--target', 'opencode', '--project', p, '--verbose']);
  assert.equal(read(p, '.opencode', 'commands', 'review.md'), 'MINE, HANDS OFF');
  assert.match(r.stdout, /skipped/);
});

test('target both generates both trees and two independent exclude blocks', function () {
  const p = mkProject();
  run(['sync', '--target', 'both', '--project', p]);
  assert.ok(exists(p, '.claude', 'agents', 'db-expert.md'));
  assert.ok(exists(p, '.opencode', 'agents', 'db-expert.md'));
  if (HAS_GIT) {
    const excl = read(p, '.git', 'info', 'exclude');
    assert.match(excl, /^\/\.claude\/$/m);
    assert.match(excl, /^\/\.opencode\/$/m);
  }
});

test('clean --target opencode removes only opencode assets and its exclude block', () => {
  const p = mkProject();
  run(['sync', '--target', 'both', '--project', p]);
  run(['clean', '--target', 'opencode', '--project', p]);
  assert.ok(!exists(p, '.opencode'), '.opencode should be gone');
  assert.ok(exists(p, '.claude', 'agents', 'db-expert.md'), 'claude assets must survive an opencode clean');
  if (HAS_GIT) {
    const excl = read(p, '.git', 'info', 'exclude');
    assert.doesNotMatch(excl, />>> claupilot:opencode/);
    assert.match(excl, /^\/\.claude\/$/m, 'claude exclude block must survive');
  }
});

test('context --target opencode lists instructions, agents and commands', () => {
  const p = mkProject();
  const r = run(['context', '--target', 'opencode', '--project', p]);
  assert.match(r.stdout, /bridged into OpenCode/);
  assert.match(r.stdout, /\.github\/copilot-instructions\.md/);
  assert.match(r.stdout, /db-expert/);
  assert.match(r.stdout, /\/review/);
  assert.ok(!exists(p, '.opencode'), 'context is a dry-run and must not write');
});

test('unknown --target fails cleanly (non-hook exit 1)', () => {
  const p = mkProject();
  const r = run(['sync', '--target', 'bogus', '--project', p]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown --target "bogus"/);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
