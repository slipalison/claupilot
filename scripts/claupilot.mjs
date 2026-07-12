#!/usr/bin/env node
/**
 * claupilot — use a repository's GitHub Copilot customization from Claude Code,
 * without committing any Claude-specific file to the repository.
 *
 * Bridged sources (repo, committed)          → Claude Code destinations (local, untracked)
 *   .github/copilot-instructions.md          → injected as session context (SessionStart hook)
 *   AGENTS.md                                → injected as session context
 *   .github/instructions/*.instructions.md   → .claude/rules/*.md     (path-scoped rules, generated)
 *   .github/prompts/*.prompt.md              → .claude/commands/*.md  (generated)
 *   .github/agents/*.md                      → .claude/agents/*.md    (generated)
 *   .github/skills/** and .agents/skills/**  → .claude/skills/*       (symlink/junction, copy fallback)
 *
 * Everything claupilot writes stays out of git via .git/info/exclude (never .gitignore).
 * Runs as a Claude Code SessionStart hook (`sync --hook`) or as a standalone CLI.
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
const COPY_MARKER = '.claupilot-managed.json';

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

function translatePrompt(root, srcPath) {
  const raw = readText(srcPath);
  const { attrs, body } = splitFrontmatter(raw);
  const sourceRel = rel(root, srcPath);
  const base = path.basename(srcPath).replace(/\.prompt\.md$/i, '').replace(/\.md$/i, '');
  const name = sanitizeName(attrs.name || base);
  const description = attrs.description || `Prompt "${name}" (bridged from ${sourceRel})`;
  const model = mapModel(attrs.model);
  // "agent:" replaced legacy "mode:"; built-in values (ask/edit/agent/plan) have no
  // Claude equivalent, but a custom agent name maps to the bridged subagent
  const agentAttr = attrs.agent || attrs.mode;
  const customAgent = agentAttr && !['ask', 'edit', 'agent', 'plan'].includes(String(agentAttr).toLowerCase())
    ? sanitizeName(agentAttr) : null;

  // ${input:x} → $ARGUMENTS (single var) or $1..$N (multiple vars, by first appearance)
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

function syncSkills(root, skills, report, { dryRun, noLinks }) {
  const destRoot = path.join(root, '.claude', 'skills');
  const managed = new Set(skills.map((s) => s.name));
  if (skills.length && !dryRun) fs.mkdirSync(destRoot, { recursive: true });

  for (const s of skills) {
    const dest = path.join(destRoot, s.name);
    const sourceRel = rel(root, s.dir);
    const target = linkTargetOf(dest);

    if (target) {
      if (path.resolve(target) === path.resolve(s.dir)) {
        report.unchanged.push(`${rel(root, dest)} → ${sourceRel}`);
      } else if (isManagedSkillPath(root, target)) {
        if (!dryRun) { fs.rmSync(dest, { recursive: true, force: true }); makeLink(s.dir, dest); }
        report.updated.push(`${rel(root, dest)} → ${sourceRel}`);
      } else {
        report.skipped.push(`${rel(root, dest)} is a link not managed by claupilot — left untouched`);
      }
      continue;
    }

    if (exists(dest)) {
      const cm = readCopyMarker(dest);
      if (!cm) {
        report.skipped.push(`${rel(root, dest)} exists and is not managed by claupilot — left untouched`);
        continue;
      }
      const srcHash = hashDir(s.dir);
      if (cm.hash === srcHash && noLinks) {
        report.unchanged.push(rel(root, dest));
        continue;
      }
      if (!dryRun) {
        if (noLinks) copySkill(s.dir, dest, sourceRel);
        else {
          fs.rmSync(dest, { recursive: true, force: true });
          try { makeLink(s.dir, dest); } catch { copySkill(s.dir, dest, sourceRel); }
        }
      }
      report.updated.push(`${rel(root, dest)} ← ${sourceRel}`);
      continue;
    }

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

  // orphans
  if (isDir(destRoot)) {
    for (const e of fs.readdirSync(destRoot, { withFileTypes: true })) {
      const dest = path.join(destRoot, e.name);
      if (managed.has(e.name)) continue;
      const target = linkTargetOf(dest);
      const isManagedLink = target && isManagedSkillPath(root, target);
      const isManagedCopy = !target && e.isDirectory() && readCopyMarker(dest);
      if (isManagedLink || isManagedCopy) {
        // managed entry whose source is no longer discovered → stale, remove
        if (!dryRun) fs.rmSync(dest, { recursive: true, force: true });
        report.removed.push(rel(root, dest));
      }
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

function ensureExclude(root, report, dryRun) {
  const infoDir = gitInfoDir(root);
  if (!infoDir) {
    report.warnings.push('not a git repository — skipped .git/info/exclude (nothing to hide from git)');
    return;
  }
  const excludeFile = path.join(infoDir, 'exclude');
  const block = [EXCLUDE_BEGIN, '/.claude/', EXCLUDE_END].join('\n');
  let current = '';
  try { current = readText(excludeFile); } catch { /* absent is fine */ }

  const beginIdx = current.indexOf(EXCLUDE_BEGIN);
  let next;
  if (beginIdx !== -1) {
    const endIdx = current.indexOf(EXCLUDE_END, beginIdx);
    const after = endIdx !== -1 ? current.slice(endIdx + EXCLUDE_END.length) : '';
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

function removeExclude(root, report) {
  const infoDir = gitInfoDir(root);
  if (!infoDir) return;
  const excludeFile = path.join(infoDir, 'exclude');
  if (!exists(excludeFile)) return;
  const current = readText(excludeFile);
  const beginIdx = current.indexOf(EXCLUDE_BEGIN);
  if (beginIdx === -1) return;
  const endIdx = current.indexOf(EXCLUDE_END, beginIdx);
  const after = endIdx !== -1 ? current.slice(endIdx + EXCLUDE_END.length).replace(/^\r?\n/, '') : '';
  fs.writeFileSync(excludeFile, current.slice(0, beginIdx) + after, 'utf8');
  report.removed.push(rel(root, excludeFile) + ' (git exclude block)');
}

// ---------------------------------------------------------------------------
// context builder (what gets injected into the Claude Code session)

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

  const bridged = [];
  if (d.skills.length) bridged.push(`- Skills (available via the Skill tool): ${d.skills.map((s) => s.name).join(', ')}`);
  if (d.agents.length) bridged.push(`- Subagents (available via the Agent tool): ${report.agentNames.join(', ')}`);
  if (d.prompts.length) bridged.push(`- Slash commands (from \`.github/prompts/\`): ${report.commandNames.map((n) => '/' + n).join(', ')}`);
  if (bridged.length) {
    out.push('## Bridged Copilot assets');
    out.push('');
    out.push(...bridged);
    out.push('');
    if (report.created.length) {
      out.push('Note: some assets were linked for the first time in this sync; ' +
        'if a skill is not yet listed as available, it will be after the next session start.');
      out.push('');
    }
  }

  return out.join('\n').trim() + '\n';
}

// ---------------------------------------------------------------------------
// sync / check / clean

function newReport() {
  return { created: [], updated: [], unchanged: [], removed: [], skipped: [], warnings: [], agentNames: [], commandNames: [], rules: [] };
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

function runClean(root) {
  const report = newReport();
  for (const sub of ['agents', 'commands', 'rules']) {
    const dir = path.join(root, '.claude', sub);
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
  const skillsDir = path.join(root, '.claude', 'skills');
  if (isDir(skillsDir)) {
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
  const claudeDir = path.join(root, '.claude');
  if (isDir(claudeDir) && fs.readdirSync(claudeDir).length === 0) fs.rmdirSync(claudeDir);
  removeExclude(root, report);
  return report;
}

// ---------------------------------------------------------------------------
// CLI

function parseArgs(argv) {
  const args = { cmd: 'sync', hook: false, dryRun: false, verbose: false, project: null, noLinks: false };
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
      case '--help': case '-h': args.cmd = 'help'; break;
      default:
        if (!a.startsWith('-') && !args.projectPositional) args.projectPositional = a;
    }
  }
  return args;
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

const HELP = `claupilot — GitHub Copilot customization bridge for Claude Code

Usage: claupilot [command] [options]

Commands:
  sync       (default) bridge .github/{copilot-instructions.md,instructions,prompts,agents,skills}
             and AGENTS.md into the local, git-excluded .claude/ directory
             (instructions become path-scoped rules under .claude/rules/)
  check      dry-run: show what sync would change
  clean      remove everything claupilot created (.claude entries + git exclude block)
  context    print the session context that would be injected (debugging)

Options:
  --hook           SessionStart hook mode: reads hook JSON on stdin, emits
                   {"hookSpecificOutput":{...,"additionalContext":"..."}} on stdout
  --project <dir>  project root (default: $CLAUDE_PROJECT_DIR, hook cwd, or cwd)
  --no-links       copy skills instead of symlinking/junctioning
  --verbose, -v    list every file touched
  --help, -h       this help

Environment:
  CLAUPILOT_DISABLE=1        do nothing (hook becomes a no-op)
  CLAUPILOT_NO_LINKS=1       same as --no-links
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.cmd === 'help') { console.log(HELP); return; }
  if (process.env.CLAUPILOT_DISABLE === '1') { process.exit(0); }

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
    const report = runClean(root);
    console.log(`claupilot clean — ${root}`);
    printReport(report, true);
    return;
  }

  const { d, report } = runSync(root, opts);

  if (args.hook) {
    // never break session start: warnings go to stderr, context (if any) to stdout
    for (const w of report.warnings) console.error(`claupilot: ${w}`);
    const context = buildContext(root, d, report, opts);
    if (context) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
      }));
    }
    return;
  }

  if (args.cmd === 'context') {
    process.stdout.write(buildContext(root, d, report, opts) || '(nothing to inject — no Copilot customization found)\n');
    return;
  }

  console.log(`claupilot ${args.cmd} — ${root}`);
  if (isEmptyDiscovery(d)) {
    console.log('  no GitHub Copilot customization found (.github/copilot-instructions.md, instructions/, prompts/, agents/, skills/, AGENTS.md)');
    return;
  }
  printReport(report, args.verbose);
}

main().catch((e) => {
  // a broken bridge must never break the session
  console.error(`claupilot: ${e.stack || e}`);
  process.exit(process.argv.includes('--hook') ? 0 : 1);
});
