import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parsePreviewConfig, ProjectPreviews } from '../project-preview.mjs';

const config = (...configurations) => JSON.stringify({ version: '0.0.1', configurations });
const example = { name: 'Frontend', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 4321 };

test('reads JSON with comments without changing URL, slashes, escapes or arguments', () => {
  const base = { ...example, runtimeArgs: ['run', '/path//with/slashes', 'quotes " and /* comment */'] };
  const [parsed, attached] = parsePreviewConfig('/* comment */\n' +
    config(base, { name: 'Already running', url: 'http://example.localhost:4000' }) + '\n// trailing comment');
  assert.deepEqual(parsed.args, base.runtimeArgs);
  assert.equal(parsed.address.href, 'http://localhost:4321/');
  assert.equal(attached.command, undefined);
  assert.equal(attached.address.href, 'http://example.localhost:4000/');
  for (const entry of [
    { ...example, url: 'https://example.test' }, { ...example, url: 'http://localhost:4321/other' },
    { ...example, url: 'http://name@localhost:4321' }, { ...example, url: 'http:///localhost:4321' },
    { ...example, url: 'http://localhost:4322' }, { ...example, url: 'http://localhost:4321?data=1' },
    { ...example, runtimeExecutable: '/usr/bin/something' }, { ...example, runtimeExecutable: 'npm; echo test' },
    { ...example, env: { invalid: { format: 1 } } }, { ...example, name: 'illegal\nname' },
    { ...example, program: 'server.mjs' },
  ]) assert.throws(() => parsePreviewConfig(config(entry)), /launch\.json/);
  assert.throws(() => parsePreviewConfig(config(example, example)), /уникальность/);
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-local-preview-')));
  await mkdir(join(root, '.claude'));
  const previews = new ProjectPreviews();
  t.after(async () => { previews.dispose(); await rm(root, { recursive: true, force: true }); });
  const path = join(root, '.claude', 'launch.json');
  return { root, previews, path, write: (...entries) => writeFile(path, config(...entries)) };
}

async function serve(t) {
  const server = createServer((_request, reply) => reply.end('A separately started fixture'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { server, port: server.address().port };
}

test('launches only after consent, rechecks modified configuration, and can stop a real server', { skip: process.platform !== 'darwin' }, async (t) => {
  const { root, previews, write } = await fixture(t);
  const { server: holder, port } = await serve(t);
  await new Promise((resolve) => holder.close(resolve));
  await mkdir(join(root, 'website'));
  await writeFile(join(root, 'website', 'server.mjs'), `
    import { createServer } from 'node:http';
    createServer((_request, reply) => reply.end(JSON.stringify({
      path: process.cwd(), args: process.argv.slice(2), lab: process.env.PREVIEW_FIXTURE
    }))).listen(Number(process.env.PORT), '127.0.0.1');
  `);
  const entry = { name: 'Website', program: 'server.mjs', args: ['one argument'], cwd: '${workspaceFolder}/website',
    port, env: { PREVIEW_FIXTURE: 'enabled' } };
  await write(entry);
  const allowed = () => true;
  assert.equal((await previews.list(root)).entries[0].state, undefined);
  assert.deepEqual(await previews.start(root, entry.name, async () => false, allowed), { cancelled: true });
  assert.equal((await previews.list(root)).entries[0].state, undefined);
  await assert.rejects(previews.start(root, entry.name, async () => {
    await write({ ...entry, args: ['unexpected'] });
    return true;
  }, allowed), /Настройки запуска изменились/);
  await write(entry);
  const script = join(root, 'website', 'server.mjs');
  const previous = await readFile(script, 'utf8');
  await assert.rejects(previews.start(root, entry.name, async () => {
    await writeFile(script + '.replacement', 'process.exit()');
    await rename(script + '.replacement', script);
    return true;
  }, allowed), /файл запуска изменились/);
  await writeFile(script, previous);
  const ready = await previews.start(root, entry.name, async (details) => {
    assert.equal(details.command, 'node');
    assert.equal(details.folder, 'website');
    assert.deepEqual(details.envKeys, ['PREVIEW_FIXTURE']);
    return true;
  }, allowed);
  const actual = await (await fetch(ready.url)).json();
  assert.deepEqual(actual, { path: join(root, 'website'), args: ['one argument'], lab: 'enabled' });
  assert.equal((await previews.list(root)).entries[0].state, 'ready');
  assert.deepEqual(await previews.start(root, entry.name, () => assert.fail('Already running'), allowed), ready);
  previews.stop(root, entry.name);
  for (let attempt = 0; (await previews.list(root)).entries[0]?.state === 'stopping' && attempt < 30; attempt++) await delay(50);
  await assert.rejects(fetch(ready.url, { signal: AbortSignal.timeout(1000) }));
});

test('attaches without executing a command and refuses to replace an occupied port', async (t) => {
  const { root, previews, write } = await fixture(t);
  const { port } = await serve(t);
  await write({ name: 'Attach', url: 'http://127.0.0.1:' + port }, { ...example, port, autoPort: false });
  const confirm = () => assert.fail('No executable can be approved in either case');
  const ready = await previews.start(root, 'Attach', confirm, () => true);
  assert.match(await (await fetch(ready.url)).text(), /separately started/);
  if (process.platform === 'darwin') await assert.rejects(previews.start(root, example.name, confirm, () => true), /Порт уже занят/);
  await t.test('rejects a symbolic launch configuration', async (t) => {
    const another = await fixture(t);
    await symlink(join(root, '.claude', 'launch.json'), another.path);
    assert.match((await another.previews.list(another.root)).error, /путь к файлу/);
  });
});

test('does not open a foreign listener that occupies the port after launch', { skip: process.platform !== 'darwin' }, async (t) => {
  const { root, previews, write } = await fixture(t);
  const { server: holder, port } = await serve(t);
  await new Promise((resolve) => holder.close(resolve));
  await writeFile(join(root, 'fixture.mjs'), `
    import { writeFile } from 'node:fs/promises';
    await writeFile('started', String(process.pid));
    setInterval(() => {}, 250);
  `);
  await write({ name: 'Pending server', program: 'fixture.mjs', port, autoPort: false });
  const result = previews.start(root, 'Pending server', () => true, () => true);
  void result.catch(() => {});
  let pid;
  for (let attempts = 0; !pid && attempts < 120; attempts++) {
    pid = Number(await readFile(join(root, 'started'), 'utf8').catch(() => ''));
    if (!pid) await delay(50);
  }
  assert.ok(pid, 'the project process must start before an unrelated listener is opened');
  holder.listen(port, '127.0.0.1');
  await once(holder, 'listening');
  await assert.rejects(result, /Порт открыл другой процесс/);
  assert.match(await (await fetch('http://127.0.0.1:' + port)).text(), /separately started/);
  for (let attempts = 0; attempts < 25; attempts++) {
    const alive = (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
    if (!alive) return;
    await delay(50);
  }
  assert.fail('the app-owned failed launch was left running');
});

test('autoPort passes a nearby port through PORT while preserving the original server', { skip: process.platform !== 'darwin' }, async (t) => {
  const { root, previews, write } = await fixture(t);
  const { port } = await serve(t);
  await writeFile(join(root, 'fixture.mjs'), `
    import { createServer } from 'node:http';
    createServer((_request, reply) => reply.end(process.env.PORT))
      .listen(Number(process.env.PORT), '127.0.0.1');
  `);
  await write({ name: 'Alternate', program: 'fixture.mjs', port, autoPort: true });
  const result = await previews.start(root, 'Alternate', (details) => {
    assert.ok(details.port > port && details.port <= port + 20);
    return true;
  }, () => true);
  assert.equal(await (await fetch(result.url)).text(), new URL(result.url).port);
  assert.match(await (await fetch('http://127.0.0.1:' + port)).text(), /separately started/);
});

test('reopening a preview verifies its listener again if the watcher remains alive', { skip: process.platform !== 'darwin' }, async (t) => {
  const { root, previews, write } = await fixture(t);
  const { server: holder, port } = await serve(t);
  await new Promise((resolve) => holder.close(resolve));
  await writeFile(join(root, 'fixture.mjs'), `
    import { createServer } from 'node:http';
    const server = createServer((_request, reply) => {
      reply.setHeader('Connection', 'close');
      reply.end('Listening', () => server.close());
    });
    server.listen(Number(process.env.PORT), '127.0.0.1');
    setInterval(() => {}, 250);
  `);
  await write({ name: 'Watcher', program: 'fixture.mjs', port, autoPort: false });
  const granted = () => true;
  const { url } = await previews.start(root, 'Watcher', granted, granted);
  assert.equal(await (await fetch(url)).text(), 'Listening');
  await assert.rejects(previews.start(root, 'Watcher', () => assert.fail('Already running'), granted), /больше не отвечает/);
  holder.listen(port, '127.0.0.1');
  await once(holder, 'listening');
  await assert.rejects(previews.start(root, 'Watcher', () => assert.fail('Already running'), granted), /открыл другой процесс/);
  assert.match(await (await fetch(url)).text(), /separately started/);
});
