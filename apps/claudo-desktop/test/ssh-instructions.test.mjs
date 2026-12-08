import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readSshProjectInstructions } from '../ssh-instructions.mjs';

test('SSH reads only fresh literal instructions from the primary project', async (t) => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ssh-project-rules-')));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'project');
  const path = join(root, 'CLAUDE.md');
  await mkdir(join(root, '.claude'), { recursive: true });
  await writeFile(join(root, '.claude', 'CLAUDE.md'), 'NOT THE PRIMARY FILE');
  await writeFile(join(sandbox, 'outside.md'), 'NOT IMPORTED');
  assert.equal(await readSshProjectInstructions(root), undefined);
  await writeFile(path, 'Правила проекта\n@../outside.md\n');
  assert.equal(await readSshProjectInstructions(root), 'Правила проекта\n@../outside.md\n');
  await writeFile(path, 'Updated instructions\nsk-claudo-private-fixture\n');
  assert.equal(await readSshProjectInstructions(root), 'Updated instructions\n[ключ скрыт]\n');
  await rm(path);
  assert.equal(await readSshProjectInstructions(root), undefined);
  await rm(root, { recursive: true });
  assert.equal(await readSshProjectInstructions(root, { allowMissingRoot: true }), undefined);
  await assert.rejects(readSshProjectInstructions(root), { code: 'ENOENT' });
});

test('automatic SSH instructions ignore linked, oversized and invalid files', { skip: process.platform === 'win32' }, async (t) => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'ssh-project-rules-')));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'project');
  const path = join(root, 'CLAUDE.md');
  const outside = join(sandbox, 'outside.md');
  await mkdir(root);
  await writeFile(outside, 'outside');
  await symlink(outside, path);
  assert.equal(await readSshProjectInstructions(root), undefined);
  await rm(path);
  await link(outside, path);
  assert.equal(await readSshProjectInstructions(root), undefined);
  await rm(path);
  await writeFile(path, Buffer.alloc(64 * 1024 + 1, 65));
  assert.equal(await readSshProjectInstructions(root), undefined);
  await writeFile(path, Buffer.from([0, 255]));
  assert.equal(await readSshProjectInstructions(root), undefined);
});
