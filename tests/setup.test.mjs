import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, tempDir } from './helpers.mjs';

test('setup --dry-run reports what it would change and touches nothing', () => {
  const home = tempDir();
  const claudeDir = join(home, '.claude');
  mkdirSync(claudeDir);
  const settings = JSON.stringify({ permissions: { allow: ['Bash(ls:*)'] } }, null, 2);
  const claudeMd = '<!-- OMC:START -->\nomc rules\n<!-- OMC:END -->\n\nmy notes\n';
  writeFileSync(join(claudeDir, 'settings.json'), settings);
  writeFileSync(join(claudeDir, 'CLAUDE.md'), claudeMd);

  const r = spawnSync(process.execPath, [join(ROOT, 'setup', 'setup.mjs'), '--dry-run', '--skip-plugins'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[dry-run\] would update ~\/\.claude\/CLAUDE\.md/);
  assert.match(r.stdout, /\[dry-run\] would update settings\.json merged/);
  assert.match(r.stdout, /oh-my-claudecode block/);
  assert.equal(readFileSync(join(claudeDir, 'settings.json'), 'utf8'), settings);
  assert.equal(readFileSync(join(claudeDir, 'CLAUDE.md'), 'utf8'), claudeMd);
});

test('setup leaves superpowers alone by default', () => {
  const home = tempDir();
  const claudeDir = join(home, '.claude');
  mkdirSync(claudeDir);
  const enabledPlugins = {
    'superpowers@superpowers-marketplace': true,
    'superpowers@claude-plugins-official': false,
    'context7@claude-plugins-official': true,
  };
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins }));

  const r = spawnSync(process.execPath, [join(ROOT, 'setup', 'setup.mjs'), '--skip-plugins'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /disabling superpowers/);
  const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8'));
  assert.deepEqual(settings.enabledPlugins, enabledPlugins);
});

test('setup --disable-superpowers disables it and leaves other plugins alone', () => {
  const home = tempDir();
  const claudeDir = join(home, '.claude');
  mkdirSync(claudeDir);
  const enabledPlugins = {
    'superpowers@superpowers-marketplace': true,
    'superpowers@claude-plugins-official': false,
    'context7@claude-plugins-official': true,
  };
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins }));

  const r = spawnSync(process.execPath, [join(ROOT, 'setup', 'setup.mjs'), '--skip-plugins', '--disable-superpowers'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /disabling superpowers@superpowers-marketplace/);
  assert.doesNotMatch(r.stdout, /disabling superpowers@claude-plugins-official/);
  const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8'));
  assert.deepEqual(settings.enabledPlugins, {
    'superpowers@superpowers-marketplace': false,
    'superpowers@claude-plugins-official': false,
    'context7@claude-plugins-official': true,
  });
});

// Runs setup (settings only) against a temp HOME holding these enabledPlugins.
// Pass `home` to re-run against the same HOME, and `extraArgs` for flags such as --dry-run.
function runSetupWithPlugins(enabledPlugins, { home = tempDir(), extraArgs = [] } = {}) {
  const claudeDir = join(home, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins }));
  const r = spawnSync(process.execPath, [join(ROOT, 'setup', 'setup.mjs'), '--skip-plugins', ...extraArgs], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(r.status, 0, r.stderr);
  const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8'));
  return { home, stdout: r.stdout, enabledPlugins: settings.enabledPlugins, stateFile: join(claudeDir, 'claude-kit-state.json') };
}

test('setup disables frontend-design when moving to impeccable and leaves other plugins alone', () => {
  const r = runSetupWithPlugins({
    'frontend-design@claude-plugins-official': true,
    'context7@claude-plugins-official': true,
  });
  assert.match(r.stdout, /disabling frontend-design@claude-plugins-official — Impeccable replaces it/);
  assert.deepEqual(r.enabledPlugins, {
    'frontend-design@claude-plugins-official': false,
    'context7@claude-plugins-official': true,
  });
  assert.deepEqual(JSON.parse(readFileSync(r.stateFile, 'utf8')).migrations, ['frontend-design-to-impeccable']);
});

test('setup says nothing about frontend-design when it is already off', () => {
  const r = runSetupWithPlugins({ 'frontend-design@claude-plugins-official': false });
  assert.doesNotMatch(r.stdout, /disabling frontend-design/);
  assert.deepEqual(r.enabledPlugins, { 'frontend-design@claude-plugins-official': false });
});

test('setup keeps frontend-design on once impeccable is installed (re-enabled on purpose)', () => {
  const enabledPlugins = {
    'frontend-design@claude-plugins-official': true,
    'impeccable@impeccable': true,
  };
  const r = runSetupWithPlugins(enabledPlugins);
  assert.doesNotMatch(r.stdout, /disabling frontend-design/);
  assert.deepEqual(r.enabledPlugins, enabledPlugins);
});

test('setup does not add frontend-design when it was never installed', () => {
  const r = runSetupWithPlugins({ 'context7@claude-plugins-official': true });
  assert.doesNotMatch(r.stdout, /disabling frontend-design/);
  assert.deepEqual(r.enabledPlugins, { 'context7@claude-plugins-official': true });
});

test('setup disables frontend-design only once: a re-enable sticks on later runs, even without impeccable', () => {
  const first = runSetupWithPlugins({ 'frontend-design@claude-plugins-official': true });
  assert.equal(first.enabledPlugins['frontend-design@claude-plugins-official'], false);
  // The user turns it back on; impeccable never got installed (--skip-plugins, or the install failed).
  const again = runSetupWithPlugins({ 'frontend-design@claude-plugins-official': true }, { home: first.home });
  assert.doesNotMatch(again.stdout, /disabling frontend-design/);
  assert.deepEqual(again.enabledPlugins, { 'frontend-design@claude-plugins-official': true });
});

test('setup --dry-run reports the frontend-design switch but changes nothing', () => {
  const r = runSetupWithPlugins({ 'frontend-design@claude-plugins-official': true }, { extraArgs: ['--dry-run'] });
  assert.match(r.stdout, /disabling frontend-design@claude-plugins-official/);
  assert.deepEqual(r.enabledPlugins, { 'frontend-design@claude-plugins-official': true });
  assert.ok(!existsSync(r.stateFile), 'dry run must not write the state file');
});
