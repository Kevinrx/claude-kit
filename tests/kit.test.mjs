// Structure and docs consistency: catches drift between the plugin's files and what the docs claim.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './helpers.mjs';

const PLUGIN = join(ROOT, 'plugins', 'kit');
const read = (...p) => readFileSync(join(...p), 'utf8');

// Minimal frontmatter reader: top-level `key: value` lines only (enough for our files).
function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(m, 'missing frontmatter');
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

const skills = readdirSync(join(PLUGIN, 'skills'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => {
    const text = read(PLUGIN, 'skills', d.name, 'SKILL.md');
    return { dir: d.name, text, fm: frontmatter(text) };
  });
const agents = readdirSync(join(PLUGIN, 'agents'))
  .filter((f) => f.endsWith('.md'))
  .map((f) => ({ file: f.replace(/\.md$/, ''), fm: frontmatter(read(PLUGIN, 'agents', f)) }));

test('skills have valid frontmatter and stay small', () => {
  assert.ok(skills.length > 0);
  for (const { dir, text, fm } of skills) {
    assert.equal(fm.name, dir, `${dir}: name must match its directory`);
    assert.ok(fm.description, `${dir}: description required`);
    assert.ok(fm.description.length + (fm.when_to_use ?? '').length <= 1536, `${dir}: description over 1536 chars`);
    assert.ok(text.split('\n').length < 500, `${dir}: SKILL.md must stay under 500 lines`);
  }
});

test('agents have name, description and model', () => {
  assert.ok(agents.length > 0);
  for (const { file, fm } of agents) {
    assert.equal(fm.name, file, `${file}: name must match the file name`);
    assert.ok(fm.description, `${file}: description required`);
    assert.ok(fm.model, `${file}: model required`);
  }
});

test('reviewer defaults to sonnet; security-reviewer defaults to opus', () => {
  const byFile = Object.fromEntries(agents.map(({ file, fm }) => [file, fm]));
  assert.equal(byFile.reviewer.model, 'sonnet', 'reviewer should default to the cheap tier; callers override to opus per diff size/risk');
  // It only runs on already-sensitive diffs, and a missed security bug costs far more than the Opus premium (docs/spikes/opus-5-5-review.md).
  assert.equal(byFile['security-reviewer'].model, 'opus', 'security-reviewer should default to opus');
});

test('analyst runs on opus and is only spawned on request', () => {
  const analyst = agents.find(({ file }) => file === 'analyst');
  assert.equal(analyst.fm.model, 'opus', 'analyst is the deep-analysis agent; it should run on opus');
  assert.match(analyst.fm.description, /ONLY when the user explicitly asks/, 'analyst must say it is opt-in so it is not auto-delegated');
});

test('no doc tells callers to pass a per-spawn effort override', () => {
  // The Agent tool takes a per-invocation `model` but no `effort`; effort comes only from frontmatter.
  const docs = [
    ...readdirSync(join(PLUGIN, 'agents')).filter((f) => f.endsWith('.md')).map((f) => join(PLUGIN, 'agents', f)),
    ...skills.map(({ dir }) => join(PLUGIN, 'skills', dir, 'SKILL.md')),
  ];
  for (const path of docs) {
    assert.ok(!read(path).includes('`effort: "'), `${path}: spawns can't override effort; set it in the agent's frontmatter`);
  }
});

test('every hook script referenced in hooks.json exists', () => {
  const { hooks } = JSON.parse(read(PLUGIN, 'hooks', 'hooks.json'));
  const paths = Object.values(hooks).flat().flatMap((m) => m.hooks).flatMap((h) => h.args ?? []);
  assert.ok(paths.length > 0);
  for (const p of paths) {
    const resolved = p.replace('${CLAUDE_PLUGIN_ROOT}', PLUGIN);
    assert.ok(existsSync(resolved), `missing hook script: ${p}`);
  }
});

test('README and global CLAUDE.md list every command and agent', () => {
  const readme = read(ROOT, 'README.md');
  const globalLines = read(ROOT, 'global', 'CLAUDE.md').split('\n');
  const commandsLine = globalLines[globalLines.findIndex((l) => /^## Kit commands/.test(l)) + 1] ?? '';
  // Stack skills are reference skills that load by path; they aren't commands.
  const commands = skills.filter(({ dir, fm }) => !dir.startsWith('stack-') && fm['user-invocable'] !== 'false');
  for (const { dir } of commands) {
    assert.ok(readme.includes(`/kit:${dir}`), `README.md doesn't mention /kit:${dir}`);
    assert.ok(commandsLine.includes(`/kit:${dir}`), `global/CLAUDE.md "Kit commands" line doesn't mention /kit:${dir}`);
  }
  for (const { file } of agents) assert.ok(readme.includes(`kit:${file}`), `README.md doesn't mention kit:${file}`);
});

test('plugin.json has no version (updates follow the git commit)', () => {
  for (const plugin of readdirSync(join(ROOT, 'plugins'))) {
    const manifest = JSON.parse(read(ROOT, 'plugins', plugin, '.claude-plugin', 'plugin.json'));
    assert.equal(manifest.version, undefined, `${plugin}: plugin.json must not set a version`);
  }
});

test('every plugin folder is listed in the marketplace and installed by setup', () => {
  const listed = JSON.parse(read(ROOT, '.claude-plugin', 'marketplace.json')).plugins.map((p) => p.source);
  const setup = read(ROOT, 'setup', 'setup.mjs');
  for (const dir of readdirSync(join(ROOT, 'plugins'))) {
    assert.ok(listed.includes(`./plugins/${dir}`), `marketplace.json doesn't list plugins/${dir}`);
    assert.ok(setup.includes(`'${dir}@\${MARKETPLACE}'`) || setup.includes(`\`${dir}@\${MARKETPLACE}\``), `setup.mjs doesn't install ${dir}`);
  }
});

test('setup installs modern-web-guidance from its marketplace and the README says so', () => {
  const setup = read(ROOT, 'setup', 'setup.mjs');
  assert.ok(setup.includes(`'GoogleChrome/modern-web-guidance'`), "setup.mjs doesn't add the GoogleChrome/modern-web-guidance marketplace");
  assert.ok(setup.includes(`'modern-web-guidance@googlechrome'`), "setup.mjs doesn't install modern-web-guidance@googlechrome");
  assert.ok(read(ROOT, 'README.md').includes('modern-web-guidance'), "README.md doesn't mention modern-web-guidance");
});

test('setup installs impeccable from its marketplace instead of frontend-design and the README says so', () => {
  const setup = read(ROOT, 'setup', 'setup.mjs');
  assert.ok(setup.includes(`'pbakaus/impeccable'`), "setup.mjs doesn't add the pbakaus/impeccable marketplace");
  assert.ok(setup.includes(`'impeccable@impeccable'`), "setup.mjs doesn't install impeccable@impeccable");
  // frontend-design still appears in setupSettings (it's turned off once), so check only the install list.
  const recommended = setup.slice(setup.indexOf('const RECOMMENDED = ['), setup.indexOf('];', setup.indexOf('const RECOMMENDED = [')));
  assert.ok(recommended.length > 0, 'setup.mjs has no RECOMMENDED list');
  assert.ok(!recommended.includes('frontend-design'), 'setup.mjs still installs frontend-design; Impeccable replaces it');
  assert.ok(read(ROOT, 'README.md').includes('pbakaus/impeccable'), "README.md doesn't mention Impeccable");
});

test('vendored pick-ui-library keeps its LICENSE and names its upstream commit', () => {
  const dir = join(PLUGIN, 'skills', 'pick-ui-library');
  assert.match(read(dir, 'LICENSE'), /MIT License[\s\S]*Emil Kowalski/, 'pick-ui-library/LICENSE must be the upstream MIT license');
  assert.match(read(dir, 'SKILL.md'), /github\.com\/emilkowalski\/skills\/blob\/[0-9a-f]{40}\//, 'pick-ui-library/SKILL.md must name the upstream commit it was copied from');
});

test('setup installs the third-party mods from their marketplaces and enables you-should-know', () => {
  const setup = read(ROOT, 'setup', 'setup.mjs');
  const mods = [
    ['hellosverre/claude-skins', 'skins@hellosverre-mods'],
    ['data-goblin/claude-code-filetree', 'filetree@claude-code-filetree'],
    ['karanb192/claude-code-mods', 'cache-tax@claude-code-mods'],
    ['bayramannakov/claude-reflect', 'reflect-mod@claude-reflect-marketplace'],
  ];
  for (const [marketplace, plugin] of mods) {
    assert.ok(setup.includes(`['${marketplace}', '${plugin}']`), `setup.mjs doesn't add ${marketplace} and install ${plugin}`);
  }
  assert.ok(setup.includes("claude('plugin', 'marketplace', 'add', marketplace)"), "setup.mjs doesn't add the third-party marketplaces");
  assert.ok(setup.includes(`'cc-plugin-you-should-know@builtin'`), "setup.mjs doesn't enable you-should-know");
  assert.ok(setup.includes("claude('plugin', 'enable', plugin)"), "setup.mjs doesn't enable the built-in mods");
});

test('README names every mod setup installs', () => {
  const readme = read(ROOT, 'README.md');
  for (const mod of ['savvy-progress', 'Skins', 'Filetree', 'Cache Tax', 'Reflect', 'You Should Know', 'Blast Radius', 'Replay Theater']) {
    assert.ok(readme.includes(mod), `README.md doesn't mention ${mod}`);
  }
});

test('global settings pre-approve the modern-web-guidance npx command and never bare npx', () => {
  const allow = JSON.parse(read(ROOT, 'global', 'settings.json')).permissions?.allow ?? [];
  assert.ok(allow.includes('Bash(npx -y modern-web-guidance@latest *)'), 'global/settings.json does not allow the modern-web-guidance npx command');
  for (const rule of allow) {
    assert.doesNotMatch(rule, /^(?:Bash|PowerShell)\((?:npx(?:\.cmd)?|pnpx|bunx)(?: -y)?(?:[ :]\*)?\)$/, `${rule} lets any npm package run without a prompt`);
  }
});
