import { test } from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSshSkills, loadSshSkill, parseSshSkill } from '../ssh-skills.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-skills-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = await realpath(directory);
  const project = join(root, 'project');
  const config = join(root, 'profile');
  const cache = join(config, 'plugins', 'cache');
  const plugin = join(cache, 'trusted');
  await mkdir(project);
  await mkdir(plugin, { recursive: true });
  const enabled = { id: 'toolbox@marketplace', name: 'Toolbox', dir: plugin };
  async function skill(base, name, body) {
    const directory = join(base, name);
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'SKILL.md');
    await writeFile(file, body);
    return file;
  }
  return { root, project, config, cache, plugin, enabled, skill };
}

test('SSH resolves only the selected project or enabled installed skill, with a digest of the exact contents', async (t) => {
  const { project, config, plugin, enabled, skill } = await fixture(t);
  const projectRoot = join(project, '.claude', 'skills');
  const pluginRoot = join(plugin, 'skills');
  const source = await skill(pluginRoot, 'review', '!\`printf not-executed\`\nReview the changes.');
  await skill(projectRoot, 'audit', 'Audit project health.');
  await writeFile(join(pluginRoot, 'unrelated.txt'), 'Never read this.');
  assert.deepEqual(listSshSkills(project, config, [enabled]), [
    { id: 'project:audit', source: 'Проект' }, { id: 'toolbox:review', source: 'Toolbox' },
  ]);
  const invocation = parseSshSkill('/toolbox:review focus the tests\nmore details');
  assert.deepEqual(invocation, { id: 'toolbox:review', args: 'focus the tests\nmore details' });
  const initial = loadSshSkill(project, config, [enabled], invocation.id);
  assert.match(initial.text, /printf not-executed/);
  assert.doesNotMatch(initial.text, /Never read this/);
  await writeFile(source, 'Review changed instructions.');
  assert.notEqual(loadSshSkill(project, config, [enabled], invocation.id).digest, initial.digest);
  assert.equal(loadSshSkill(project, config, [{ ...enabled, disabled: true }], invocation.id), null);
  assert.equal(parseSshSkill('/skill ../../outside'), null);
});

test('SSH rejects linked, malformed, oversized and ambiguous skill payloads', { skip: process.platform === 'win32' }, async (t) => {
  const { root, project, config, cache, plugin, enabled, skill } = await fixture(t);
  const directory = join(project, '.claude', 'skills');
  const outside = await skill(root, 'outside', 'outside fixture');
  await mkdir(join(directory, 'redirected'), { recursive: true });
  await symlink(outside, join(directory, 'redirected', 'SKILL.md'));
  await mkdir(join(directory, 'hardlinked'));
  await link(outside, join(directory, 'hardlinked', 'SKILL.md'));
  await symlink(join(root, 'outside'), join(directory, 'linked-folder'));
  await skill(directory, 'oversized', 'x'.repeat(32 * 1024 + 1));
  await skill(directory, 'invalid', Buffer.from([0xff, 0xfe]));
  await skill(join(plugin, 'skills'), 'review', 'primary skill');
  const other = join(cache, 'other');
  await skill(join(other, 'skills'), 'review', 'other skill');
  const fallback = { ...enabled, id: 'toolbox@other', dir: other };
  for (const id of ['project:redirected', 'project:hardlinked', 'project:linked-folder', 'project:oversized', 'project:invalid', 'toolbox:review', 'project:../outside']) {
    assert.equal(loadSshSkill(project, config, [enabled, fallback], id), null, id);
  }
  assert.equal(loadSshSkill(project, config, [{ ...enabled, id: 'outside@marketplace', dir: root }], 'outside:outside'), null);
});

test('SSH will not follow a plugin-cache link outside the app profile', { skip: process.platform === 'win32' }, async (t) => {
  const { root, config, project, enabled, skill } = await fixture(t);
  const external = join(root, 'elsewhere');
  const installed = join(external, 'copied');
  await skill(join(installed, 'skills'), 'review', 'external copy');
  await rm(join(config, 'plugins', 'cache'), { recursive: true });
  await symlink(external, join(config, 'plugins', 'cache'));
  const plugin = { ...enabled, dir: installed };
  assert.deepEqual(listSshSkills(project, config, [plugin]), []);
  assert.equal(loadSshSkill(project, config, [plugin], 'toolbox:review'), null);
});
