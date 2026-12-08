import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inferPreviewConfiguration, projectPackageScript, publishPreviewConfig } from '../preview-discovery.mjs';
import { ProjectPreviews } from '../project-preview.mjs';
import { reservePort } from '../../../scripts/perf/cdp.mjs';

test('detects supported framework scripts and chooses the package manager without running it', () => {
  const infer = (dev, manager, locks) => inferPreviewConfiguration({ scripts: { dev }, packageManager: manager }, locks);
  assert.deepEqual(infer('vite'), {
    name: 'Vite · dev', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev', '--', '--host', '127.0.0.1', '--port', '5173', '--strictPort'],
    port: 5173, autoPort: false,
  });
  assert.deepEqual(infer('next dev --turbopack -p 3333', 'pnpm@10.1.0'), {
    name: 'Next.js · dev', runtimeExecutable: 'pnpm', runtimeArgs: ['run', 'dev', '--hostname', '127.0.0.1'],
    port: 3333, autoPort: false,
  });
  assert.deepEqual(infer('astro dev --host localhost', undefined, ['yarn.lock']), {
    name: 'Astro · dev', runtimeExecutable: 'yarn', runtimeArgs: ['run', 'dev', '--port', '4321'],
    port: 4321, autoPort: false,
  });
  assert.deepEqual(infer('nuxi dev --port=4444', 'bun@1.2.0'), {
    name: 'Nuxt · dev', runtimeExecutable: 'bun', runtimeArgs: ['run', 'dev', '--host', '127.0.0.1'],
    port: 4444, autoPort: false,
  });
  for (const command of ['vite --host', 'vite --host=0.0.0.0', 'vite --host localhost --host 127.0.0.1',
    'vite --port=0', 'vite --port=99999', 'vite --open', 'vite; echo fixture', 'next dev && echo fixture',
    'npm run setup', 'vite build', 'vite --port=123=456']) {
    assert.equal(infer(command), null, command);
  }
  assert.equal(infer('vite', undefined, ['pnpm-lock.yaml', 'package-lock.json']), null);
  assert.equal(infer('vite', 'unknown@1.0.0', ['pnpm-lock.yaml']), null);
  assert.equal(inferPreviewConfiguration({ scripts: { dev: 'unsupported', start: 'next start' } }).name, 'Next.js · start');
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-guess-preview-')));
  const preview = new ProjectPreviews();
  t.after(async () => { preview.dispose(); await rm(root, { recursive: true, force: true }); });
  const manifest = (dev = 'vite') => writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { dev } }));
  return { root, preview, manifest, config: join(root, '.claude', 'launch.json') };
}

test('suggestions are scoped to the current manifest; save never overwrites a launch file', async (t) => {
  const { root, preview, manifest, config } = await fixture(t);
  await manifest();
  const detected = await preview.list(root);
  assert.equal(detected.configured, false);
  assert.equal(detected.entries[0].name, 'Vite · dev');
  await assert.rejects(readFile(config), { code: 'ENOENT' });
  await manifest('vite --port 5123');
  await assert.rejects(preview.saveSuggestion(root, detected.suggestion, () => true), /Настройки проекта изменились/);
  const updated = await preview.list(root);
  assert.notEqual(updated.suggestion, detected.suggestion);
  await assert.rejects(preview.saveSuggestion(root, updated.suggestion, () => false), /Настройки проекта изменились/);
  await preview.saveSuggestion(root, updated.suggestion, () => true);
  const saved = await readFile(config, 'utf8');
  assert.equal(JSON.parse(saved).configurations[0].port, 5123);
  assert.equal((await preview.list(root)).configured, true);
  assert.equal((await preview.list(root)).suggestion, undefined);
  await assert.rejects(preview.saveSuggestion(root, updated.suggestion, () => true), /Настройки проекта изменились/);
  assert.throws(() => publishPreviewConfig(root, 'unrelated'), /уже существует/);
  assert.equal(await readFile(config, 'utf8'), saved);
  await writeFile(config, 'invalid configuration');
  const current = await preview.list(root);
  assert.match(current.error, /синтаксис JSON/);
  assert.equal(current.suggestion, undefined, 'an invalid explicit config must not be masked by a suggestion');
});

test('rejects symlinked manifests and does not create config outside the trusted project', async (t) => {
  const { root, preview } = await fixture(t);
  const outside = await fixture(t);
  await outside.manifest();
  const elsewhere = join(outside.root, '.claude');
  await mkdir(elsewhere);
  await symlink(join(outside.root, 'package.json'), join(root, 'package.json'));
  assert.equal((await preview.list(root)).suggestion, undefined);
  await rm(join(root, 'package.json'));
  await writeFile(join(root, 'package.json'), '{"scripts":{"dev":"vite"}}');
  await symlink(elsewhere, join(root, '.claude'));
  const listed = await preview.list(root);
  await assert.rejects(preview.saveSuggestion(root, listed.suggestion, () => true), /Рабочая папка изменилась/);
  await assert.rejects(readFile(outside.config), { code: 'ENOENT' });
});

test('approving a suggestion does not launch a modified npm script', { skip: process.platform !== 'darwin' }, async (t) => {
  const { root, preview, manifest } = await fixture(t);
  const port = await reservePort();
  await manifest('vite --port ' + port);
  await assert.rejects(preview.start(root, 'Vite · dev', async (launch) => {
    assert.equal(launch.packageScript.text, 'vite --port ' + port);
    await manifest('vite');
    return true;
  }, () => true), /Настройки запуска изменились/);
});

test('the launch review includes related npm lifecycle hooks but not unrelated scripts', async (t) => {
  const { root } = await fixture(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: {
    predev: 'node prepare.mjs', dev: 'vite', postdev: 'node cleanup.mjs', test: 'node test.mjs',
  } }));
  const shown = await projectPackageScript(root, 'npm', ['run', 'dev']);
  assert.equal(shown.text, 'vite');
  assert.deepEqual(shown.hooks, [['predev', 'node prepare.mjs'], ['postdev', 'node cleanup.mjs']]);
  assert.equal(await projectPackageScript(root, 'node', ['run', 'dev']), undefined);
});

test('writes through its exclusive descriptor and preserves a concurrently replaced launch file', async (t) => {
  const { root, config } = await fixture(t);
  const directory = join(root, '.claude');
  const moved = join(directory, 'moved.txt');
  const original = fs.writeFileSync;
  const mocked = t.mock.method(fs, 'writeFileSync', (handle, ...args) => {
    if (typeof handle === 'number') {
      fs.renameSync(config, moved);
      original(config, 'Another process created this fixture.');
      original(join(directory, 'unrelated.txt'), 'Keep this file.');
    }
    return original(handle, ...args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => publishPreviewConfig(root, 'discovered config'), /Рабочая папка изменилась/); }
  finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(await readFile(config, 'utf8'), 'Another process created this fixture.');
  assert.equal(await readFile(moved, 'utf8'), 'discovered config');
  assert.equal(await readFile(join(directory, 'unrelated.txt'), 'utf8'), 'Keep this file.');
});
