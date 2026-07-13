#!/usr/bin/env node
/**
 * claupilot — use a repository's GitHub Copilot customization from Claude Code
 * (and, with `--target opencode`, from OpenCode) without committing any tool-specific
 * file to the repository.
 *
 * The `.github/` Copilot layout is discovered once (target-agnostic) and translated into
 * the native customization of the chosen coding CLI. Pick with `--target claude|opencode|both`
 * (default `claude` — the original behavior is unchanged).
 *
 * Bridged sources (repo, committed)          → Claude Code (`--target claude`, local, untracked)
 *   .github/copilot-instructions.md          → injected as session context (SessionStart hook)
 *   AGENTS.md                                → injected as session context
 *   .github/instructions/*.instructions.md   → .claude/rules/*.md     (path-scoped rules, generated)
 *   .github/prompts/*.prompt.md              → .claude/commands/*.md  (generated)
 *   .github/agents/*.md                      → .claude/agents/*.md    (generated)
 *   .github/skills/** and .agents/skills/**  → .claude/skills/*       (symlink/junction, copy fallback)
 *
 * Bridged sources (repo, committed)          → OpenCode (`--target opencode`, local, untracked)
 *   .github/copilot-instructions.md          → .opencode/opencode.json "instructions" (referenced in place)
 *   .github/instructions/*.instructions.md   → .opencode/opencode.json "instructions" (referenced in place)
 *   AGENTS.md                                → read natively by OpenCode (no bridging needed)
 *   .github/prompts/*.prompt.md              → .opencode/commands/*.md (generated)
 *   .github/agents/*.md                      → .opencode/agents/*.md  (generated)
 *   .github/skills/** and .agents/skills/**  → .opencode/skills/*     (symlink/junction, copy fallback)
 *
 * Everything claupilot writes stays out of git via .git/info/exclude (never .gitignore).
 * Runs as a Claude Code SessionStart hook (`sync --hook`), an OpenCode plugin
 * (`sync --target opencode --hook`, see opencode/plugin/claupilot.js) or a standalone CLI.
 * Cross-platform: Windows (junctions, no admin needed) and Linux/macOS (symlinks).
 * Zero dependencies. Node >= 18.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import process from 'node:process';

const TRANSLATOR_VERSION = '2';
const MARKER_RE = /<!--\s*claupilot:managed\s+source="([^"]+)"\s+hash="([^"]+)"\s+v="([^"]+)"\s*-->/;
const EXCLUDE_BEGIN = '# >>> claupilot (auto-managed local bridge for Claude Code — safe to delete) >>>';
const EXCLUDE_END = '# <<< claupilot <<<';
// OpenCode gets its own exclude block so `--target claude` and `--target opencode` never
// overwrite each other's line in .git/info/exclude (the Claude markers above are kept
// verbatim for backward compatibility with already-synced repos).
const EXCLUDE_BEGIN_OC = '# >>> claupilot:opencode (auto-managed local bridge for OpenCode — safe to delete) >>>';
const EXCLUDE_END_OC = '# <<< claupilot:opencode <<<';
const COPY_MARKER = '.claupilot-managed.json';
// OpenCode config file we own (deep-merges with any user opencode.json — instructions
// concatenate + dedupe, so we never clobber the user's config) and its ownership sidecar.
const OC_CONFIG_FILE = 'opencode.json';
const OC_CONFIG_SIDECAR = '.claupilot.json';
const OC_SCHEMA_URL = 'https://opencode.ai/config.json';

const TARGETS = new Set(['claude', 'opencode']);

// ---------------------------------------------------------------------------
// small utils

const eol = /\r\n|\r|\n/;

function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function readText(p) {
  return stripBom(fs.readFileSync(p, 'utf8'));
}

function sha(...parts) {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(p, 'utf8');
  return h.digest('hex').slice(0, 16);
}

function exists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function listFiles(dir, filter) {
  if (!isDir(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && (!filter || filter(e.name)))
    .map((e) => path.join(dir, e.name))
    .sort();
}

function walkFiles(dir, out = [], base = dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out, base);
    else if (e.isFile()) out.push(path.relative(base, p));
  }
  return out;
}

function hashDir(dir) {
  const h = crypto.createHash('sha256');
  for (const rel of walkFiles(dir)) {
    h.update(rel.split(path.sep).join('/'), 'utf8');
    h.update(fs.readFileSync(path.join(dir, rel)));
  }
  return h.digest('hex').slice(0, 16);
}

function rel(root, p) {
  return path.relative(root, p).split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// tolerant frontmatter parser (subset of YAML: scalars, inline arrays, dash lists)

function splitFrontmatter(text) {
  const lines = text.split(eol);
  if (lines[0]?.trim() !== '---') return { attrs: {}, body: text };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') { end = i; break; }
  }
  if (end === -1) return { attrs: {}, body: text };
  const attrs = parseAttrs(lines.slice(1, end));
  const body = lines.slice(end + 1).join('\n').replace(/^\n+/, '');
  return { attrs, body };
}

function unquote(s) {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseInlineArray(s) {
  const inner = s.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!inner.trim()) return [];
  return inner.split(',').map((x) => unquote(x)).filter(Boolean);
}

function parseAttrs(lines) {
  const attrs = {};
  let currentKey = null;
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const dash = raw.match(/^\s+-\s*(.+)$/);
    if (dash && currentKey) {
      if (!Array.isArray(attrs[currentKey])) attrs[currentKey] = [];
      attrs[currentKey].push(unquote(dash[1]));
      continue;
    }
    const kv = raw.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    currentKey = key;
    if (val === '') { attrs[key] = attrs[key] ?? ''; continue; }
    if (val.startsWith('[')) attrs[key] = parseInlineArray(val);
    else attrs[key] = unquote(val);
  }
  return attrs;
}

function asList(v) {
  if (v == null || v === '') return [];
  if (Array.isArray(v)) return v.map(String);
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------
// translation maps: Copilot → Claude Code

// Copilot canonical tool names + aliases (docs.github.com → custom agents configuration
// reference) and the VS Code chat tool vocabulary used in prompt/agent files.
const TOOL_MAP = {
  // execution
  execute: ['Bash'], shell: ['Bash'], bash: ['Bash'], powershell: ['Bash', 'PowerShell'],
  runcommands: ['Bash'], runtasks: ['Bash'], runinterminal: ['Bash'], terminal: ['Bash'],
  // reading
  read: ['Read'], notebookread: ['Read'], readfile: ['Read'], view: ['Read'],
  // editing
  edit: ['Edit', 'Write'], multiedit: ['Edit', 'Write'], write: ['Write', 'Edit'],
  notebookedit: ['NotebookEdit', 'Edit', 'Write'], editfiles: ['Edit', 'Write'],
  createfile: ['Write'], new: ['Write'], str_replace: ['Edit'],
  // search
  search: ['Grep', 'Glob'], grep: ['Grep'], glob: ['Glob'], codebase: ['Read', 'Grep', 'Glob'],
  searchresults: ['Grep'], findtestfiles: ['Grep', 'Glob'], usages: ['Grep'],
  // web
  web: ['WebSearch', 'WebFetch'], websearch: ['WebSearch'], 'web-search': ['WebSearch'],
  webfetch: ['WebFetch'], 'web-fetch': ['WebFetch'], fetch: ['WebFetch'],
  // delegation
  agent: ['Agent'], 'custom-agent': ['Agent'], customagent: ['Agent'], task: ['Agent'], subagent: ['Agent'],
  // planning
  todo: ['TodoWrite'], todowrite: ['TodoWrite'], todos: ['TodoWrite'],
};

const ALL_TOOLS_TOKENS = new Set(['all', '*', 'full']);

function mapTools(copilotTools) {
  const tokens = asList(copilotTools);
  if (tokens.length === 0) return { tools: null, dropped: [] };
  const mapped = new Set();
  const dropped = [];
  for (const t of tokens) {
    // MCP tools: Copilot "server/tool" → Claude "mcp__server__tool"; "server/*" can't map
    if (t.includes('/')) {
      const [server, tool] = t.split('/', 2);
      if (server && tool && tool !== '*') mapped.add(`mcp__${server}__${tool}`);
      else dropped.push(t);
      continue;
    }
    const norm = t.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (ALL_TOOLS_TOKENS.has(norm)) return { tools: null, dropped: [] };
    const m = TOOL_MAP[norm];
    if (m) m.forEach((x) => mapped.add(x));
    else dropped.push(t);
  }
  // an unmappable token means the intent can't be preserved exactly;
  // inheriting all tools is safer than silently removing a capability
  if (dropped.length > 0) return { tools: null, dropped };
  return { tools: [...mapped], dropped };
}

function mapModel(model) {
  if (!model) return null;
  const m = String(model).toLowerCase();
  if (m.includes('sonnet')) return 'sonnet';
  if (m.includes('opus')) return 'opus';
  if (m.includes('haiku')) return 'haiku';
  return null; // GPT/Gemini/etc: let Claude Code use its session model
}

// ---------------------------------------------------------------------------
// translation maps: Copilot → OpenCode
//
// OpenCode references models as "provider/model" (e.g. "anthropic/claude-sonnet-4-...")
// with version-pinned slugs from models.dev — there is no short alias like Claude Code's
// "sonnet". A Copilot model hint ("gpt-4o", "claude-3.5-sonnet") can't be turned into a
// valid provider slug without guessing a version, and an invalid string would make OpenCode
// error, so we drop it (OpenCode falls back to the user's configured model) and note it —
// the same conservative stance mapModel() takes for non-Claude models.
function mapModelOpenCode(model) {
  return null;
}

// OpenCode gates tools through a coarse `permission` map (allow | ask | deny). These are the
// gateable "action" keys we manage; `edit` covers write/edit/apply_patch. We deliberately
// leave skill/question/lsp/todoread at their defaults (a Copilot allowlist never mentions them).
const OC_PERMISSION_KEYS = ['bash', 'read', 'edit', 'grep', 'glob', 'list', 'webfetch', 'websearch', 'task', 'todowrite'];

const TOOL_MAP_OPENCODE = {
  // execution
  execute: ['bash'], shell: ['bash'], bash: ['bash'], powershell: ['bash'],
  runcommands: ['bash'], runtasks: ['task'], runinterminal: ['bash'], terminal: ['bash'],
  // reading
  read: ['read'], notebookread: ['read'], readfile: ['read'], view: ['read'],
  // editing
  edit: ['edit'], multiedit: ['edit'], write: ['edit'], notebookedit: ['edit'],
  editfiles: ['edit'], createfile: ['edit'], new: ['edit'], str_replace: ['edit'],
  // search
  search: ['grep', 'glob', 'read'], grep: ['grep'], glob: ['glob'],
  codebase: ['read', 'grep', 'glob'], searchresults: ['grep'],
  findtestfiles: ['grep', 'glob'], usages: ['grep'],
  // web
  web: ['websearch', 'webfetch'], websearch: ['websearch'], 'web-search': ['websearch'],
  webfetch: ['webfetch'], 'web-fetch': ['webfetch'], fetch: ['webfetch'],
  // delegation
  agent: ['task'], 'custom-agent': ['task'], customagent: ['task'], task: ['task'], subagent: ['task'],
  // planning
  todo: ['todowrite'], todowrite: ['todowrite'], todos: ['todowrite'],
};

// Copilot `tools` is an allowlist. In OpenCode that means: allow the mapped keys, deny the
// rest of the managed set. Mirrors mapTools(): if any token can't be mapped (unknown tool, or
// an MCP "server/tool" whose OpenCode name we can't safely predict), we omit the restriction
// entirely — inheriting all tools is safer than silently dropping a capability.
function mapToolsOpenCode(copilotTools) {
  const tokens = asList(copilotTools);
  if (tokens.length === 0) return { permission: null, dropped: [] };
  const allow = new Set();
  const dropped = [];
  for (const t of tokens) {
    if (t.includes('/')) { dropped.push(t); continue; } // MCP tool naming differs in OpenCode
    const norm = t.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (ALL_TOOLS_TOKENS.has(norm)) return { permission: null, dropped: [] };
    const m = TOOL_MAP_OPENCODE[norm];
    if (m) m.forEach((x) => allow.add(x));
    else dropped.push(t);
  }
  if (dropped.length > 0) return { permission: null, dropped };
  const permission = {};
  for (const key of OC_PERMISSION_KEYS) permission[key] = allow.has(key) ? 'allow' : 'deny';
  return { permission, dropped };
}

function sanitizeName(name) {
  return String(name).trim().toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .replace(/^[.-]+|[.-]+$/g, '') || 'unnamed';
}

function marker(sourceRel, hash) {
  return `<!-- claupilot:managed source="${sourceRel}" hash="${hash}" v="${TRANSLATOR_VERSION}" -->`;
}

function yamlQuote(s) {
  const v = String(s).replace(/\r?\n/g, ' ').trim();
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// ---------------------------------------------------------------------------
// translators

function translateAgent(root, srcPath) {
  const raw = readText(srcPath);
  const { attrs, body } = splitFrontmatter(raw);
  const sourceRel = rel(root, srcPath);
  const base = path.basename(srcPath).replace(/\.agent\.md$/i, '').replace(/\.md$/i, '');
  const name = sanitizeName(attrs.name || base);
  const description = attrs.description || `Custom agent "${name}" (bridged from ${sourceRel})`;
  const { tools, dropped } = mapTools(attrs.tools);
  const model = mapModel(attrs.model);

  const fm = [`name: ${name}`, `description: ${yamlQuote(description)}`];
  if (tools && tools.length) fm.push(`tools: [${tools.join(', ')}]`);
  if (model) fm.push(`model: ${model}`);
  const skills = asList(attrs.skills);
  if (skills.length) fm.push(`skills: [${skills.join(', ')}]`);

  const notes = [];
  if (dropped.length) notes.push(`Copilot tools not mapped (${dropped.join(', ')}) — inheriting all tools.`);
  if (attrs.model && !model) notes.push(`Copilot model "${attrs.model}" has no Claude equivalent — using session model.`);

  const hash = sha(raw, TRANSLATOR_VERSION);
  const out = [
    '---', ...fm, '---',
    marker(sourceRel, hash),
    ...(notes.length ? [`<!-- claupilot:notes ${notes.join(' | ')} -->`] : []),
    '',
    body.trim(),
    '',
  ].join('\n');
  return { name, fileName: `${name}.md`, content: out, hash, sourceRel };
}

const INPUT_VAR_RE = /\$\{input(?::([A-Za-z0-9_-]+))?(?::[^}]*)?\}/g;
const SELECTION_VAR_RE = /\$\{(?:selection|selectedText)\}/g;

// Shared prompt translation for Claude commands and OpenCode commands: resolve the target agent
// (a custom Copilot agent name — built-in ask/edit/agent/plan modes have no equivalent) and rewrite
// ${input:*} → $ARGUMENTS (single var) or $1..$N (multiple, by first appearance) plus ${selection},
// the vocabulary both Claude Code and OpenCode understand.
function translatePromptBody(attrs, body) {
  const agentAttr = attrs.agent || attrs.mode;
  const customAgent = agentAttr && !['ask', 'edit', 'agent', 'plan'].includes(String(agentAttr).toLowerCase())
    ? sanitizeName(agentAttr) : null;

  const varOrder = [];
  for (const m of body.matchAll(INPUT_VAR_RE)) {
    const v = m[1] || 'input';
    if (!varOrder.includes(v)) varOrder.push(v);
  }
  let newBody = body;
  if (varOrder.length === 1) {
    newBody = newBody.replace(INPUT_VAR_RE, '$ARGUMENTS');
  } else if (varOrder.length > 1) {
    newBody = newBody.replace(INPUT_VAR_RE, (_, v) => `$${varOrder.indexOf(v || 'input') + 1}`);
  }
  newBody = newBody.replace(SELECTION_VAR_RE, 'the code the user is referring to (ask if unclear)');
  return { customAgent, varOrder, newBody };
}

function translatePrompt(root, srcPath) {
  const raw = readText(srcPath);
  const { attrs, body } = splitFrontmatter(raw);
  const sourceRel = rel(root, srcPath);
  const base = path.basename(srcPath).replace(/\.prompt\.md$/i, '').replace(/\.md$/i, '');
  const name = sanitizeName(attrs.name || base);
  const description = attrs.description || `Prompt "${name}" (bridged from ${sourceRel})`;
  const model = mapModel(attrs.model);
  const { customAgent, varOrder, newBody } = translatePromptBody(attrs, body);

  const fm = [`description: ${yamlQuote(description)}`];
  const hint = attrs['argument-hint'] || (varOrder.length ? varOrder.map((v) => `<${v}>`).join(' ') : null);
  if (hint) fm.push(`argument-hint: ${yamlQuote(hint)}`);
  if (model) fm.push(`model: ${model}`);
  if (customAgent) fm.push(`agent: ${customAgent}`);

  const notes = [];
  if (attrs.model && !model) notes.push(`Copilot model "${attrs.model}" has no Claude equivalent.`);
  if (attrs.tools) notes.push('Copilot "tools" list not carried over — Claude Code permissions apply.');

  const hash = sha(raw, TRANSLATOR_VERSION);
  const out = [
    '---', ...fm, '---',
    marker(sourceRel, hash),
    ...(notes.length ? [`<!-- claupilot:notes ${notes.join(' | ')} -->`] : []),
    '',
    newBody.trim(),
    '',
  ].join('\n');
  return { name, fileName: `${name}.md`, content: out, hash, sourceRel };
}

// .github/instructions/*.instructions.md → .claude/rules/*.md
// applyTo (comma-separated globs in one string) → paths (YAML list); "**" or no
// applyTo means unconditional, which in Claude Code is a rule without paths
function translateInstruction(root, srcPath, instrRoot) {
  const raw = readText(srcPath);
  const { attrs, body } = splitFrontmatter(raw);
  const sourceRel = rel(root, srcPath);
  const relFromInstr = path.relative(instrRoot, srcPath).split(path.sep).join('/');
  const base = relFromInstr.replace(/\.instructions\.md$/i, '').replace(/\.md$/i, '');
  const fileName = base.split('/').map(sanitizeName).join('/') + '.md';
  const globs = asList(attrs.applyto).map((g) => g.trim()).filter(Boolean);
  const scoped = globs.length > 0 && !globs.includes('**');

  const fm = [];
  if (scoped) {
    fm.push('paths:');
    for (const g of globs) fm.push(`  - ${yamlQuote(g)}`);
  }

  const hash = sha(raw, TRANSLATOR_VERSION);
  const out = [
    ...(fm.length ? ['---', ...fm, '---'] : []),
    marker(sourceRel, hash),
    ...(attrs.description ? [`> ${String(attrs.description).replace(/\r?\n/g, ' ').trim()}`] : []),
    '',
    body.trim(),
    '',
  ].join('\n');
  return { name: base, fileName, content: out, hash, sourceRel, applyTo: globs.join(', ') || '**' };
}

// ---------------------------------------------------------------------------
// translators: Copilot → OpenCode

// .github/agents/*.md → .opencode/agents/*.md. Copilot custom agents are specialized
// delegates, so they become OpenCode subagents (invoked via @mention or the task tool).
function translateAgentOpenCode(root, srcPath) {
  const raw = readText(srcPath);
  const { attrs, body } = splitFrontmatter(raw);
  const sourceRel = rel(root, srcPath);
  const base = path.basename(srcPath).replace(/\.agent\.md$/i, '').replace(/\.md$/i, '');
  const name = sanitizeName(attrs.name || base);
  const description = attrs.description || `Custom agent "${name}" (bridged from ${sourceRel})`;
  const { permission, dropped } = mapToolsOpenCode(attrs.tools);
  const model = mapModelOpenCode(attrs.model);

  const fm = [`description: ${yamlQuote(description)}`, 'mode: subagent'];
  if (model) fm.push(`model: ${model}`);
  if (permission) {
    fm.push('permission:');
    for (const key of OC_PERMISSION_KEYS) fm.push(`  ${key}: ${permission[key]}`);
  }

  const notes = [];
  if (dropped.length) notes.push(`Copilot tools not mapped (${dropped.join(', ')}) — inheriting all tools.`);
  if (attrs.model) notes.push(`Copilot model "${attrs.model}" not carried over — OpenCode uses its configured model.`);

  const hash = sha(raw, TRANSLATOR_VERSION, 'opencode');
  const out = [
    '---', ...fm, '---',
    marker(sourceRel, hash),
    ...(notes.length ? [`<!-- claupilot:notes ${notes.join(' | ')} -->`] : []),
    '',
    body.trim(),
    '',
  ].join('\n');
  return { name, fileName: `${name}.md`, content: out, hash, sourceRel };
}

// .github/prompts/*.prompt.md → .opencode/commands/*.md. OpenCode uses the same $ARGUMENTS/$1
// placeholder vocabulary as Claude Code, so the variable translation is identical; OpenCode
// commands have no `argument-hint` field, so it is dropped.
function translateCommandOpenCode(root, srcPath) {
  const raw = readText(srcPath);
  const { attrs, body } = splitFrontmatter(raw);
  const sourceRel = rel(root, srcPath);
  const base = path.basename(srcPath).replace(/\.prompt\.md$/i, '').replace(/\.md$/i, '');
  const name = sanitizeName(attrs.name || base);
  const description = attrs.description || `Prompt "${name}" (bridged from ${sourceRel})`;
  const model = mapModelOpenCode(attrs.model);
  const { customAgent, newBody } = translatePromptBody(attrs, body);

  const fm = [`description: ${yamlQuote(description)}`];
  if (model) fm.push(`model: ${model}`);
  if (customAgent) fm.push(`agent: ${customAgent}`);

  const notes = [];
  if (attrs.model) notes.push(`Copilot model "${attrs.model}" not carried over — OpenCode uses its configured model.`);
  if (attrs.tools) notes.push('Copilot "tools" list not carried over to the command — restrict tools on a bridged agent instead.');

  const hash = sha(raw, TRANSLATOR_VERSION, 'opencode');
  const out = [
    '---', ...fm, '---',
    marker(sourceRel, hash),
    ...(notes.length ? [`<!-- claupilot:notes ${notes.join(' | ')} -->`] : []),
    '',
    newBody.trim(),
    '',
  ].join('\n');
  return { name, fileName: `${name}.md`, content: out, hash, sourceRel };
}

// copilot-instructions.md + instructions/*.instructions.md are referenced in place: OpenCode
// resolves `instructions` globs from the project root even when declared in .opencode/opencode.json,
// so no copy is needed — .github/ stays the single source of truth. OpenCode has no `applyTo`
// path-scoping, so these load unconditionally (their frontmatter still carries the glob for the
// model to self-scope). AGENTS.md is intentionally absent: OpenCode reads it natively.
function openCodeInstructionPaths(root, d) {
  const paths = [];
  if (d.copilotInstructions) paths.push(rel(root, d.copilotInstructions.path));
  for (const i of d.instructions) paths.push(i.rel);
  return paths;
}

// ---------------------------------------------------------------------------
// discovery

const SKIP_BASENAMES = new Set(['readme.md', 'license.md', 'contributing.md']);

function discover(root) {
  const gh = path.join(root, '.github');
  const d = {
    copilotInstructions: null,   // { path, content }
    agentsMd: null,              // { path, content }
    instructions: [],            // { path, rel, applyTo, description, body }
    prompts: [],                 // file paths
    agents: [],                  // file paths
    skills: [],                  // { name, dir }
  };

  const ci = path.join(gh, 'copilot-instructions.md');
  if (exists(ci)) d.copilotInstructions = { path: ci, content: readText(ci) };

  const am = path.join(root, 'AGENTS.md');
  if (exists(am)) d.agentsMd = { path: am, content: readText(am) };

  const instrDir = path.join(gh, 'instructions');
  if (isDir(instrDir)) {
    for (const f of walkFiles(instrDir).filter((f) => f.toLowerCase().endsWith('.instructions.md'))) {
      const p = path.join(instrDir, f);
      const raw = readText(p);
      const { attrs, body } = splitFrontmatter(raw);
      d.instructions.push({
        path: p,
        rel: rel(root, p),
        applyTo: asList(attrs.applyto).join(', ') || '**',
        description: attrs.description || '',
        body: body.trim(),
      });
    }
  }

  d.prompts = listFiles(path.join(gh, 'prompts'), (n) => n.toLowerCase().endsWith('.prompt.md'));
  d.agents = listFiles(path.join(gh, 'agents'), (n) =>
    n.toLowerCase().endsWith('.md') && !SKIP_BASENAMES.has(n.toLowerCase()));

  for (const skillsRoot of [path.join(gh, 'skills'), path.join(root, '.agents', 'skills')]) {
    if (!isDir(skillsRoot)) continue;
    for (const e of fs.readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory()) continue;
      const dir = path.join(skillsRoot, e.name);
      if (!exists(path.join(dir, 'SKILL.md'))) continue;
      if (d.skills.some((s) => s.name === e.name)) continue; // .github/skills wins
      d.skills.push({ name: e.name, dir });
    }
  }

  return d;
}

function isEmptyDiscovery(d) {
  return !d.copilotInstructions && !d.agentsMd && d.instructions.length === 0 &&
    d.prompts.length === 0 && d.agents.length === 0 && d.skills.length === 0;
}

// ---------------------------------------------------------------------------
// managed file writing (agents/commands)

function readMarker(p) {
  try {
    const head = readText(p).split(eol).slice(0, 30).join('\n');
    const m = head.match(MARKER_RE);
    if (!m) return null;
    return { source: m[1], hash: m[2], v: m[3] };
  } catch {
    return null;
  }
}

function syncGenerated(root, destDir, items, report, dryRun, recursive = false) {
  const managedNames = new Set(items.map((i) => i.fileName));

  for (const item of items) {
    const dest = path.join(destDir, ...item.fileName.split('/'));
    const mk = exists(dest) ? readMarker(dest) : null;
    if (exists(dest) && !mk) {
      report.skipped.push(`${rel(root, dest)} exists and is not managed by claupilot — left untouched`);
      continue;
    }
    if (mk && mk.hash === item.hash && mk.v === TRANSLATOR_VERSION) {
      report.unchanged.push(rel(root, dest));
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, item.content, 'utf8');
    }
    report[mk ? 'updated' : 'created'].push(rel(root, dest));
  }

  // orphans: managed files whose source disappeared
  if (isDir(destDir)) {
    const candidates = recursive
      ? walkFiles(destDir).filter((f) => f.endsWith('.md')).map((f) => f.split(path.sep).join('/'))
      : listFiles(destDir, (n) => n.endsWith('.md')).map((f) => path.basename(f));
    for (const relName of candidates) {
      if (managedNames.has(relName)) continue;
      const abs = path.join(destDir, ...relName.split('/'));
      const mk = readMarker(abs);
      if (mk && !exists(path.join(root, ...mk.source.split('/')))) {
        if (!dryRun) {
          fs.rmSync(abs);
          pruneEmptyDirs(path.dirname(abs), destDir);
        }
        report.removed.push(rel(root, abs));
      }
    }
  }
}

function pruneEmptyDirs(dir, stopAt) {
  let d = path.resolve(dir);
  const stop = path.resolve(stopAt);
  while (d !== stop && d.startsWith(stop + path.sep) && isDir(d) && fs.readdirSync(d).length === 0) {
    fs.rmdirSync(d);
    d = path.dirname(d);
  }
}

// ---------------------------------------------------------------------------
// skills: link (junction on Windows, symlink elsewhere) with copy fallback

function linkTargetOf(p) {
  try {
    const st = fs.lstatSync(p);
    if (!st.isSymbolicLink()) return null;
    return path.resolve(path.dirname(p), fs.readlinkSync(p));
  } catch {
    return null;
  }
}

function makeLink(srcDir, dest) {
  if (process.platform === 'win32') {
    fs.symlinkSync(path.resolve(srcDir), dest, 'junction');
  } else {
    fs.symlinkSync(path.relative(path.dirname(dest), srcDir), dest, 'dir');
  }
}

function copySkill(srcDir, dest, sourceRel) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(srcDir, dest, { recursive: true });
  fs.writeFileSync(path.join(dest, COPY_MARKER), JSON.stringify({ source: sourceRel, hash: hashDir(srcDir) }, null, 2));
}

function readCopyMarker(dest) {
  try {
    return JSON.parse(readText(path.join(dest, COPY_MARKER)));
  } catch {
    return null;
  }
}

function syncSkills(root, skills, report, { dryRun, noLinks, skillsDestRoot }) {
  const destRoot = skillsDestRoot || path.join(root, '.claude', 'skills');
  const managed = new Set(skills.map((s) => s.name));
  if (skills.length && !dryRun) fs.mkdirSync(destRoot, { recursive: true });
  for (const s of skills) syncOneSkill(root, s, path.join(destRoot, s.name), report, { dryRun, noLinks });
  cleanupOrphanSkills(root, destRoot, managed, report, dryRun);
}

// Reconcile one skill's dest against its source: a link, an existing managed copy, or absent.
function syncOneSkill(root, s, dest, report, opts) {
  const target = linkTargetOf(dest);
  if (target) return reconcileSkillLink(root, s, dest, target, report, opts.dryRun);
  if (exists(dest)) return reconcileSkillCopy(root, s, dest, report, opts);
  return materializeSkill(root, s, dest, report, opts);
}

// dest is a symlink/junction: keep it if it already points at the source, re-point it if it's one
// of ours (into .github/skills or .agents/skills), otherwise leave the user's link untouched.
function reconcileSkillLink(root, s, dest, target, report, dryRun) {
  const sourceRel = rel(root, s.dir);
  if (path.resolve(target) === path.resolve(s.dir)) {
    report.unchanged.push(`${rel(root, dest)} → ${sourceRel}`);
  } else if (isManagedSkillPath(root, target)) {
    if (!dryRun) { fs.rmSync(dest, { recursive: true, force: true }); makeLink(s.dir, dest); }
    report.updated.push(`${rel(root, dest)} → ${sourceRel}`);
  } else {
    report.skipped.push(`${rel(root, dest)} is a link not managed by claupilot — left untouched`);
  }
}

// dest is a real directory: refresh it only if it is a claupilot copy (marker present) whose source
// changed; an unmanaged directory is left alone.
function reconcileSkillCopy(root, s, dest, report, { dryRun, noLinks }) {
  const sourceRel = rel(root, s.dir);
  const cm = readCopyMarker(dest);
  if (!cm) {
    report.skipped.push(`${rel(root, dest)} exists and is not managed by claupilot — left untouched`);
    return;
  }
  if (cm.hash === hashDir(s.dir) && noLinks) {
    report.unchanged.push(rel(root, dest));
    return;
  }
  if (!dryRun) {
    if (noLinks) copySkill(s.dir, dest, sourceRel);
    else {
      fs.rmSync(dest, { recursive: true, force: true });
      try { makeLink(s.dir, dest); } catch { copySkill(s.dir, dest, sourceRel); }
    }
  }
  report.updated.push(`${rel(root, dest)} ← ${sourceRel}`);
}

// dest is absent: link it (junction/symlink) with a copy fallback, or copy when --no-links.
function materializeSkill(root, s, dest, report, { dryRun, noLinks }) {
  const sourceRel = rel(root, s.dir);
  if (!dryRun) {
    if (noLinks) copySkill(s.dir, dest, sourceRel);
    else {
      try { makeLink(s.dir, dest); } catch (e) {
        report.warnings.push(`link failed for ${s.name} (${e.code || e.message}) — copied instead`);
        copySkill(s.dir, dest, sourceRel);
      }
    }
  }
  report.created.push(`${rel(root, dest)} → ${sourceRel}`);
}

// Remove managed skill entries (our links or copies) whose source is no longer discovered.
function cleanupOrphanSkills(root, destRoot, managed, report, dryRun) {
  if (!isDir(destRoot)) return;
  for (const e of fs.readdirSync(destRoot, { withFileTypes: true })) {
    const dest = path.join(destRoot, e.name);
    if (managed.has(e.name)) continue;
    const target = linkTargetOf(dest);
    const isManagedLink = target && isManagedSkillPath(root, target);
    const isManagedCopy = !target && e.isDirectory() && readCopyMarker(dest);
    if (isManagedLink || isManagedCopy) {
      if (!dryRun) fs.rmSync(dest, { recursive: true, force: true });
      report.removed.push(rel(root, dest));
    }
  }
}

function isManagedSkillPath(root, p) {
  const r = path.resolve(p);
  return r.startsWith(path.resolve(root, '.github', 'skills') + path.sep) ||
    r.startsWith(path.resolve(root, '.agents', 'skills') + path.sep);
}

// ---------------------------------------------------------------------------
// .git/info/exclude management

function gitInfoDir(root) {
  const dotGit = path.join(root, '.git');
  try {
    const st = fs.statSync(dotGit);
    let gitDir;
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else {
      const m = readText(dotGit).match(/^gitdir:\s*(.+)\s*$/m);
      if (!m) return null;
      gitDir = path.resolve(root, m[1].trim());
    }
    const commonFile = path.join(gitDir, 'commondir');
    if (exists(commonFile)) gitDir = path.resolve(gitDir, readText(commonFile).trim());
    return path.join(gitDir, 'info');
  } catch {
    return null;
  }
}

function ensureExcludeBlock(root, report, dryRun, begin, end, line) {
  const infoDir = gitInfoDir(root);
  if (!infoDir) {
    report.warnings.push('not a git repository — skipped .git/info/exclude (nothing to hide from git)');
    return;
  }
  const excludeFile = path.join(infoDir, 'exclude');
  const block = [begin, line, end].join('\n');
  let current = '';
  try { current = readText(excludeFile); } catch { /* absent is fine */ }

  const beginIdx = current.indexOf(begin);
  let next;
  if (beginIdx !== -1) {
    const endIdx = current.indexOf(end, beginIdx);
    const after = endIdx !== -1 ? current.slice(endIdx + end.length) : '';
    next = current.slice(0, beginIdx) + block + after;
  } else {
    next = current.length && !current.endsWith('\n') ? current + '\n' + block + '\n' : current + block + '\n';
  }
  if (next !== current) {
    if (!dryRun) {
      fs.mkdirSync(infoDir, { recursive: true });
      fs.writeFileSync(excludeFile, next, 'utf8');
    }
    report.updated.push(rel(root, excludeFile) + ' (git exclude block)');
  }
}

function removeExcludeBlock(root, report, begin, end) {
  const infoDir = gitInfoDir(root);
  if (!infoDir) return;
  const excludeFile = path.join(infoDir, 'exclude');
  if (!exists(excludeFile)) return;
  const current = readText(excludeFile);
  const beginIdx = current.indexOf(begin);
  if (beginIdx === -1) return;
  const endIdx = current.indexOf(end, beginIdx);
  const after = endIdx !== -1 ? current.slice(endIdx + end.length).replace(/^\r?\n/, '') : '';
  fs.writeFileSync(excludeFile, current.slice(0, beginIdx) + after, 'utf8');
  report.removed.push(rel(root, excludeFile) + ' (git exclude block)');
}

const ensureExclude = (root, report, dryRun) => ensureExcludeBlock(root, report, dryRun, EXCLUDE_BEGIN, EXCLUDE_END, '/.claude/');
const removeExclude = (root, report) => removeExcludeBlock(root, report, EXCLUDE_BEGIN, EXCLUDE_END);
const ensureExcludeOpenCode = (root, report, dryRun) => ensureExcludeBlock(root, report, dryRun, EXCLUDE_BEGIN_OC, EXCLUDE_END_OC, '/.opencode/');
const removeExcludeOpenCode = (root, report) => removeExcludeBlock(root, report, EXCLUDE_BEGIN_OC, EXCLUDE_END_OC);

// ---------------------------------------------------------------------------
// context builder (what gets injected into the Claude Code session)

// The "Bridged Copilot assets" list (skills / subagents / commands), shared by both context
// builders. `labels` supplies the per-target wording. Returns [] when nothing was bridged.
function bridgedAssetsSection(d, report, labels) {
  const bridged = [];
  if (d.skills.length) bridged.push(`- ${labels.skills}: ${d.skills.map((s) => s.name).join(', ')}`);
  if (d.agents.length) bridged.push(`- ${labels.agents}: ${report.agentNames.join(', ')}`);
  if (d.prompts.length) bridged.push(`- ${labels.commands}: ${report.commandNames.map((n) => '/' + n).join(', ')}`);
  return bridged.length ? ['## Bridged Copilot assets', '', ...bridged, ''] : [];
}

function buildContext(root, d, report, opts) {
  if (isEmptyDiscovery(d)) return '';
  const bigLimit = opts.bigInlineLimit;
  const out = [];

  out.push('# Repository context bridged from GitHub Copilot customization (claupilot)');
  out.push('');
  out.push('This repository standardizes on GitHub Copilot\'s `.github/` customization layout. ' +
    'Treat everything below as project memory, exactly as if it came from CLAUDE.md. ' +
    'The `.github/` files are the source of truth — never edit the generated files under `.claude/`; ' +
    'edit the `.github/` sources instead (claupilot re-syncs at session start).');
  out.push('');

  if (d.copilotInstructions) {
    out.push('## Repository instructions (`.github/copilot-instructions.md`)');
    out.push('');
    if (d.copilotInstructions.content.length <= bigLimit) {
      out.push(d.copilotInstructions.content.trim());
    } else {
      out.push(`File is large (${d.copilotInstructions.content.length} chars). ` +
        'You MUST Read `.github/copilot-instructions.md` before doing any work in this repository.');
    }
    out.push('');
  }

  if (d.agentsMd) {
    out.push('## Repository instructions (`AGENTS.md`)');
    out.push('');
    if (d.agentsMd.content.length <= bigLimit) {
      out.push(d.agentsMd.content.trim());
    } else {
      out.push(`File is large (${d.agentsMd.content.length} chars). ` +
        'You MUST Read `AGENTS.md` before doing any work in this repository.');
    }
    out.push('');
  }

  if (d.instructions.length) {
    out.push('## Path-specific instructions (`.github/instructions/`)');
    out.push('');
    out.push('Bridged as native Claude Code rules under `.claude/rules/` — each is glob-scoped via ' +
      '`paths` and loads automatically when you touch matching files:');
    out.push('');
    for (const r of report.rules) {
      out.push(`- \`${r.sourceRel}\` → \`.claude/rules/${r.fileName}\` — applies to: \`${r.applyTo}\``);
    }
    out.push('');
    if (report.created.some((c) => c.includes('.claude/rules/'))) {
      out.push('Some of these rules were created just now and only auto-load starting from the next ' +
        'session. Until then, before creating or editing any file matching a glob above, you MUST ' +
        'Read the corresponding source file and follow it.');
      out.push('');
    }
  }

  const bridgedLines = bridgedAssetsSection(d, report, {
    skills: 'Skills (available via the Skill tool)',
    agents: 'Subagents (available via the Agent tool)',
    commands: 'Slash commands (from `.github/prompts/`)',
  });
  if (bridgedLines.length) {
    out.push(...bridgedLines);
    if (report.created.length) {
      out.push('Note: some assets were linked for the first time in this sync; ' +
        'if a skill is not yet listed as available, it will be after the next session start.', '');
    }
  }

  return out.join('\n').trim() + '\n';
}

// Human-readable summary of what was bridged for OpenCode (`context --target opencode`).
// OpenCode reads the generated files natively, so — unlike Claude Code — there is no session
// payload to inject; this is purely informational.
function buildContextOpenCode(root, d, report) {
  if (isEmptyDiscovery(d)) return '';
  const out = [
    '# GitHub Copilot customization bridged into OpenCode (claupilot)',
    '',
    'The `.github/` Copilot files are the source of truth. Generated files live under ' +
      '`.opencode/` (git-excluded) — edit the `.github/` sources, never the generated files.',
    '',
  ];
  if (report.instructions.length) {
    out.push(
      '## Instructions (`.opencode/opencode.json` → "instructions")',
      '',
      'Referenced in place. OpenCode has no `applyTo` path-scoping, so these load ' +
        'unconditionally (each file\'s frontmatter still carries its glob for you to self-scope):',
      '',
      ...report.instructions.map((p) => `- \`${p}\``),
      '',
    );
  }
  if (d.agentsMd) {
    out.push('## `AGENTS.md`', '', 'Read natively by OpenCode — no bridging needed.', '');
  }
  out.push(...bridgedAssetsSection(d, report, {
    skills: 'Skills (via the skill tool)',
    agents: 'Subagents (`.opencode/agents/`)',
    commands: 'Commands (`.opencode/commands/`)',
  }));
  return out.join('\n').trim() + '\n';
}

// ---------------------------------------------------------------------------
// sync / check / clean

function newReport() {
  return { created: [], updated: [], unchanged: [], removed: [], skipped: [], warnings: [], agentNames: [], commandNames: [], rules: [], instructions: [] };
}

function runSync(root, opts) {
  const report = newReport();
  const d = discover(root);

  const agentItems = d.agents.map((p) => translateAgent(root, p));
  const promptItems = d.prompts.map((p) => translatePrompt(root, p));
  const instrRoot = path.join(root, '.github', 'instructions');
  const ruleItems = d.instructions.map((i) => translateInstruction(root, i.path, instrRoot));
  report.agentNames = agentItems.map((a) => a.name);
  report.commandNames = promptItems.map((c) => c.name);
  report.rules = ruleItems.map((r) => ({ sourceRel: r.sourceRel, fileName: r.fileName, applyTo: r.applyTo }));

  if (!isEmptyDiscovery(d)) {
    syncGenerated(root, path.join(root, '.claude', 'agents'), agentItems, report, opts.dryRun);
    syncGenerated(root, path.join(root, '.claude', 'commands'), promptItems, report, opts.dryRun);
    syncGenerated(root, path.join(root, '.claude', 'rules'), ruleItems, report, opts.dryRun, true);
    syncSkills(root, d.skills, report, opts);
    ensureExclude(root, report, opts.dryRun);
  }

  return { d, report };
}

// --- OpenCode target -------------------------------------------------------

function readOcSidecar(dir) {
  try { return JSON.parse(readText(path.join(dir, OC_CONFIG_SIDECAR))); } catch { return null; }
}

// Owns .opencode/opencode.json (tracked by the .claupilot.json sidecar beside it). It only sets
// `instructions` → the .github/ Copilot files, referenced in place. Deep-merges with any user
// opencode.json and OpenCode unions+dedupes `instructions`, so it never clobbers user settings.
// A pre-existing, unmanaged .opencode/opencode.json is left untouched (skip + warn).
function syncOpenCodeConfig(root, instructions, report, dryRun) {
  const ocDir = path.join(root, '.opencode');
  const configPath = path.join(ocDir, OC_CONFIG_FILE);
  const sidecarPath = path.join(ocDir, OC_CONFIG_SIDECAR);
  const relConfig = rel(root, configPath);
  const hash = sha(JSON.stringify(instructions), TRANSLATOR_VERSION, 'opencode-config');
  const sidecar = readOcSidecar(ocDir);
  const configExists = exists(configPath);

  if (instructions.length === 0) {
    if (configExists && sidecar) { // ours, but nothing left to bridge → stale cleanup
      if (!dryRun) { fs.rmSync(configPath, { force: true }); fs.rmSync(sidecarPath, { force: true }); }
      report.removed.push(relConfig);
    }
    return;
  }
  if (configExists && !sidecar) {
    report.skipped.push(`${relConfig} exists and is not managed by claupilot — left untouched ` +
      '(add the .github/ instruction paths to its "instructions" yourself)');
    return;
  }
  if (configExists && sidecar && sidecar.hash === hash) {
    report.unchanged.push(relConfig);
    return;
  }
  if (!dryRun) {
    fs.mkdirSync(ocDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ $schema: OC_SCHEMA_URL, instructions }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(sidecarPath, JSON.stringify({ managed: OC_CONFIG_FILE, hash, instructions }, null, 2) + '\n', 'utf8');
  }
  report[configExists ? 'updated' : 'created'].push(relConfig);
}

function runSyncOpenCode(root, opts) {
  const report = newReport();
  const d = discover(root);

  const agentItems = d.agents.map((p) => translateAgentOpenCode(root, p));
  const commandItems = d.prompts.map((p) => translateCommandOpenCode(root, p));
  const instructions = openCodeInstructionPaths(root, d);
  report.agentNames = agentItems.map((a) => a.name);
  report.commandNames = commandItems.map((c) => c.name);
  report.instructions = instructions;

  if (!isEmptyDiscovery(d)) {
    syncGenerated(root, path.join(root, '.opencode', 'agents'), agentItems, report, opts.dryRun);
    syncGenerated(root, path.join(root, '.opencode', 'commands'), commandItems, report, opts.dryRun);
    syncSkills(root, d.skills, report, { ...opts, skillsDestRoot: path.join(root, '.opencode', 'skills') });
    syncOpenCodeConfig(root, instructions, report, opts.dryRun);
    ensureExcludeOpenCode(root, report, opts.dryRun);
  }

  return { d, report };
}

function cleanGeneratedDirs(root, baseDir, subs, report) {
  for (const sub of subs) {
    const dir = path.join(baseDir, sub);
    if (!isDir(dir)) continue;
    for (const f of walkFiles(dir).filter((x) => x.endsWith('.md'))) {
      const abs = path.join(dir, f);
      if (readMarker(abs)) {
        fs.rmSync(abs);
        report.removed.push(rel(root, abs));
        pruneEmptyDirs(path.dirname(abs), dir);
      }
    }
    if (isDir(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  }
}

function cleanManagedSkills(root, skillsDir, report) {
  if (!isDir(skillsDir)) return;
  for (const e of fs.readdirSync(skillsDir)) {
    const dest = path.join(skillsDir, e);
    const target = linkTargetOf(dest);
    if ((target && isManagedSkillPath(root, target)) || (!target && isDir(dest) && readCopyMarker(dest))) {
      fs.rmSync(dest, { recursive: true, force: true });
      report.removed.push(rel(root, dest));
    }
  }
  if (fs.readdirSync(skillsDir).length === 0) fs.rmdirSync(skillsDir);
}

function runCleanClaude(root, report) {
  const claudeDir = path.join(root, '.claude');
  cleanGeneratedDirs(root, claudeDir, ['agents', 'commands', 'rules'], report);
  cleanManagedSkills(root, path.join(claudeDir, 'skills'), report);
  if (isDir(claudeDir) && fs.readdirSync(claudeDir).length === 0) fs.rmdirSync(claudeDir);
  removeExclude(root, report);
}

function runCleanOpenCode(root, report) {
  const ocDir = path.join(root, '.opencode');
  cleanGeneratedDirs(root, ocDir, ['agents', 'commands'], report);
  cleanManagedSkills(root, path.join(ocDir, 'skills'), report);
  const configPath = path.join(ocDir, OC_CONFIG_FILE);
  if (exists(configPath) && readOcSidecar(ocDir)) {
    fs.rmSync(configPath, { force: true });
    fs.rmSync(path.join(ocDir, OC_CONFIG_SIDECAR), { force: true });
    report.removed.push(rel(root, configPath));
  }
  // .opencode/ may still hold OpenCode's own install artifacts (node_modules, package.json,
  // bun.lock, .gitignore) — those are OpenCode's, gitignored by its own .gitignore, so we only
  // remove the dir if nothing remains.
  if (isDir(ocDir) && fs.readdirSync(ocDir).length === 0) fs.rmdirSync(ocDir);
  removeExcludeOpenCode(root, report);
}

function runClean(root, targets) {
  const report = newReport();
  if (targets.includes('claude')) runCleanClaude(root, report);
  if (targets.includes('opencode')) runCleanOpenCode(root, report);
  return report;
}

// ---------------------------------------------------------------------------
// CLI

function parseArgs(argv) {
  const args = { cmd: 'sync', hook: false, dryRun: false, verbose: false, project: null, noLinks: false, target: null };
  const rest = [...argv];
  while (rest.length) {
    const a = rest.shift();
    switch (a) {
      case 'sync': case 'check': case 'clean': case 'context': args.cmd = a; break;
      case '--hook': args.hook = true; break;
      case '--check': case '--dry-run': args.cmd = 'check'; break;
      case '--verbose': case '-v': args.verbose = true; break;
      case '--no-links': args.noLinks = true; break;
      case '--project': args.project = rest.shift(); break;
      case '--target': args.target = (rest.shift() || '').toLowerCase(); break;
      case '--help': case '-h': args.cmd = 'help'; break;
      default:
        if (a.startsWith('--target=')) args.target = a.slice('--target='.length).toLowerCase();
        else if (!a.startsWith('-') && !args.projectPositional) args.projectPositional = a;
    }
  }
  return args;
}

// claude (default) | opencode | both → ordered target list; null on an invalid value.
function resolveTargets(target) {
  const t = target || process.env.CLAUPILOT_TARGET?.toLowerCase() || 'claude';
  if (t === 'both') return ['claude', 'opencode'];
  if (TARGETS.has(t)) return [t];
  return null;
}

async function readStdinJson() {
  if (process.stdin.isTTY) return {};
  try {
    let data = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) data += chunk;
    return data.trim() ? JSON.parse(data) : {};
  } catch {
    return {};
  }
}

function printReport(report, verbose) {
  const line = (label, arr) => { if (arr.length) console.log(`  ${label}: ${arr.length}${verbose ? '\n    ' + arr.join('\n    ') : ' — ' + arr.slice(0, 6).join(', ') + (arr.length > 6 ? ', …' : '')}`); };
  line('created', report.created);
  line('updated', report.updated);
  line('unchanged', report.unchanged);
  line('removed (stale)', report.removed);
  line('skipped (unmanaged)', report.skipped);
  for (const w of report.warnings) console.log(`  warning: ${w}`);
  if (!report.created.length && !report.updated.length && !report.removed.length && !report.skipped.length) {
    console.log('  everything up to date');
  }
}

const HELP = `claupilot — GitHub Copilot customization bridge for Claude Code and OpenCode

Usage: claupilot [command] [options]

Commands:
  sync       (default) bridge .github/{copilot-instructions.md,instructions,prompts,agents,skills}
             and AGENTS.md into the chosen tool's local, git-excluded directory
  check      dry-run: show what sync would change
  clean      remove everything claupilot created (generated files + git exclude block)
  context    print what would be bridged/injected (debugging)

Options:
  --target <t>     claude (default) | opencode | both
                     claude   → .claude/{agents,commands,rules,skills} + SessionStart context
                     opencode → .opencode/{agents,commands,skills} + opencode.json "instructions"
  --hook           hook mode. For claude: reads hook JSON on stdin, emits a SessionStart
                   {"hookSpecificOutput":{...,"additionalContext":"..."}} on stdout.
                   For opencode: emits {"instructions":[...]} for the OpenCode plugin to merge.
  --project <dir>  project root (default: $CLAUDE_PROJECT_DIR, hook cwd, or cwd)
  --no-links       copy skills instead of symlinking/junctioning
  --verbose, -v    list every file touched
  --help, -h       this help

Environment:
  CLAUPILOT_DISABLE=1        do nothing (hook becomes a no-op)
  CLAUPILOT_NO_LINKS=1       same as --no-links
  CLAUPILOT_TARGET=<t>       default target when --target is omitted
`;

// hook mode never breaks the session: warnings → stderr, one payload → stdout. The payload shape
// follows the primary target (claude → SessionStart additionalContext; opencode → { instructions }
// for the plugin's config hook).
function writeHookPayload(root, runs, opts) {
  for (const run of runs) for (const w of run.report.warnings) console.error(`claupilot: ${w}`);
  const primary = runs.find((r) => r.target === 'claude') || runs[0];
  if (primary.target === 'claude') {
    const context = buildContext(root, primary.d, primary.report, opts);
    if (context) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
      }));
    }
  } else if (primary.report.instructions.length) {
    process.stdout.write(JSON.stringify({ instructions: primary.report.instructions }));
  }
}

function writeContextPreview(root, runs, opts) {
  const parts = runs
    .map((run) => (run.target === 'opencode'
      ? buildContextOpenCode(root, run.d, run.report)
      : buildContext(root, run.d, run.report, opts)))
    .filter(Boolean);
  process.stdout.write(parts.join('\n') || '(nothing to inject — no Copilot customization found)\n');
}

function printRuns(runs, root, cmd, verbose) {
  const multi = runs.length > 1;
  for (const run of runs) {
    const tag = multi ? ` [${run.target}]` : '';
    console.log(`claupilot ${cmd}${tag} — ${root}`);
    if (isEmptyDiscovery(run.d)) {
      console.log('  no GitHub Copilot customization found (.github/copilot-instructions.md, instructions/, prompts/, agents/, skills/, AGENTS.md)');
      continue;
    }
    printReport(run.report, verbose);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.cmd === 'help') { console.log(HELP); return; }
  if (process.env.CLAUPILOT_DISABLE === '1') { process.exit(0); }

  const targets = resolveTargets(args.target);
  if (!targets) {
    console.error(`claupilot: unknown --target "${args.target}" (use claude, opencode or both)`);
    process.exit(args.hook ? 0 : 1);
  }

  const stdinJson = args.hook ? await readStdinJson() : {};
  const root = path.resolve(
    args.project || args.projectPositional || process.env.CLAUDE_PROJECT_DIR || stdinJson.cwd || process.cwd()
  );

  const opts = {
    dryRun: args.cmd === 'check' || (args.cmd === 'context' && !args.hook),
    noLinks: args.noLinks || process.env.CLAUPILOT_NO_LINKS === '1',
    bigInlineLimit: 16000,
  };

  if (args.cmd === 'clean') {
    const report = runClean(root, targets);
    console.log(`claupilot clean [${targets.join(', ')}] — ${root}`);
    printReport(report, true);
    return;
  }

  const syncFor = (t) => (t === 'opencode' ? runSyncOpenCode(root, opts) : runSync(root, opts));
  const runs = targets.map((t) => ({ target: t, ...syncFor(t) }));

  if (args.hook) { writeHookPayload(root, runs, opts); return; }
  if (args.cmd === 'context') { writeContextPreview(root, runs, opts); return; }
  printRuns(runs, root, args.cmd, args.verbose);
}

main().catch((e) => {
  // a broken bridge must never break the session
  console.error(`claupilot: ${e.stack || e}`);
  process.exit(process.argv.includes('--hook') ? 0 : 1);
});
