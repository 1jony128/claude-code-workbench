import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginCatalog, installedPluginPath, parseMarketplace, remoteConnector, resolveSshStdio, sshStdioInstalled, sshStdioSources } from '../plugin-catalog.mjs';
import { sshConnectorId } from '../cli.mjs';

const published = { pluginId: 'skills@anthropic-plugin-directory', source: { source: 'url', url: 'https://github.com/example/skills.git' }, description: 'Useful skills' };

test('SSH stdio grants identify the configured plugin and do not follow a disabled or changed source', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'claudo-ssh-stdio-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = await realpath(directory);
  const cache = join(config, 'plugins', 'cache');
  const dir = join(cache, 'plugin');
  const unrelated = join(config, 'outside');
  await mkdir(dir, { recursive: true });
  await mkdir(unrelated);
  await symlink(unrelated, join(cache, 'redirected'));
  const fixture = { type: 'stdio', command: 'node', args: ['one.js'], env: { TOKEN: 'synthetic-only' } };
  const plugin = { id: 'plugin@market', dir, mcp: { automatic: { plugin_tool: fixture } } };
  const first = sshStdioSources([plugin], sshConnectorId).get('plugin_tool');
  assert.equal(sshStdioInstalled(config, first.dir), true);
  assert.equal(sshStdioInstalled(config, join(cache, 'redirected')), false);
  assert.equal(sshStdioInstalled(config, unrelated), false);
  assert.deepEqual(first.configuration, fixture);
  const changed = { ...plugin, mcp: { automatic: { plugin_tool: { ...fixture, args: ['two.js'] } } } };
  assert.notEqual(sshStdioSources([changed], sshConnectorId).get('plugin_tool').fingerprint, first.fingerprint);
  assert.equal(sshStdioSources([{ ...plugin, disabled: true }], sshConnectorId).size, 0);
  assert.equal(sshStdioSources([plugin, { ...plugin, id: 'other@market' }], sshConnectorId).size, 0);
  const script = join(dir, 'connector.js');
  await writeFile(script, 'first version');
  const resolved = { ...first, configuration: { ...fixture, command: process.execPath, args: [script] } };
  const approved = resolveSshStdio(resolved, config, unrelated);
  assert.ok(approved?.fingerprint);
  await writeFile(script, 'second version');
  assert.notEqual(resolveSshStdio(resolved, config, unrelated).fingerprint, approved.fingerprint);
  assert.equal(resolveSshStdio({ ...resolved, configuration: { ...resolved.configuration, command: './node' } }, config, unrelated), null);
  assert.equal(resolveSshStdio({ ...resolved, configuration: { ...resolved.configuration, args: ['relative.js'] } }, config, unrelated), null);
});

test('official catalog reads real records and excludes executable and foreign marketplace entries', () => {
  const { items } = parseMarketplace({ installed: [], available: [
    published, { pluginId: 'installer@anthropic-plugin-directory', source: { source: 'command', command: 'install' } },
    { ...published, pluginId: 'skills@untrusted-market' },
    { ...published, pluginId: 'other@anthropic-plugin-directory', source: { source: 'url', url: 'file:///tmp/other' } },
  ] });
  assert.equal(items.size, 1);
  assert.equal(items.get(published.pluginId).publisher, 'example');
});

test('active plugin paths stay inside the standalone profile cache', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'claudo-plugins-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cache = join(directory, 'plugins', 'cache');
  await mkdir(join(cache, 'valid'), { recursive: true });
  await symlink(directory, join(cache, 'escape'));
  assert.ok(await installedPluginPath(directory, join(cache, 'valid')));
  assert.equal(await installedPluginPath(directory, join(cache, 'escape')), null);
});

test('disabling an installed plugin does not need marketplace availability', async () => {
  const calls = [];
  const run = new PluginCatalog('/tmp/unused', async (_dir, args) => {
    calls.push(args);
    if (args[1] === 'list' && !args.includes('--available')) return JSON.stringify([{ id: published.pluginId, scope: 'user' }]);
    if (args[1] === 'disable') return '{"outcome":"ok"}';
    throw new Error('unexpected call');
  });
  assert.equal(await run.changeSkill(published.pluginId, 'disable'), null);
  assert.deepEqual(calls[1], ['plugin', 'disable', '--scope', 'user', '--json', published.pluginId]);
});

test('failed connector authentication removes the CLI configuration before returning', async () => {
  const calls = [];
  const run = new PluginCatalog('/tmp/unused', async (_dir, args) => {
    calls.push(args);
    if (args[1] === 'login') throw new Error('Login cancelled');
    return '';
  });
  await assert.rejects(run.connect({ id: 'fixture', url: 'https://mcp.example.com/mcp' }), /cancelled/);
  assert.deepEqual(calls.map((args) => args[1]), ['remove', 'add-json', 'get', 'login', 'logout', 'remove']);
  assert.equal(JSON.parse(calls[1].at(-1)).url, 'https://mcp.example.com/mcp');
});

test('custom remote connector accepts an HTTPS address without inline secrets', () => {
  assert.equal(remoteConnector({ id: 'fixture', url: 'https://mcp.example.com/mcp' }).publisher, 'mcp.example.com');
  assert.throws(() => remoteConnector({ id: 'fixture', url: 'https://mcp.example.com/mcp?token=example' }), /без параметров/);
  assert.throws(() => remoteConnector({ id: 'fixture', url: 'file:///tmp/fixture' }), /HTTPS/);
});

test('shutdown waits for connector cleanup with an independent cancellation signal', async () => {
  const calls = [];
  let beganLogin;
  const login = new Promise((resolve) => { beganLogin = resolve; });
  const run = new PluginCatalog('/tmp/unused', async (_dir, args, options) => {
    calls.push({ command: args[1], aborted: Boolean(options.signal?.aborted) });
    if (args[1] !== 'login') return '';
    beganLogin();
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
  });
  const connecting = assert.rejects(run.connect({ id: 'fixture', url: 'https://mcp.example.com/mcp' }), /cancelled/);
  await login;
  assert.equal(run.authenticating, true);
  await run.close();
  await connecting;
  assert.deepEqual(calls.slice(-2), [{ command: 'logout', aborted: false }, { command: 'remove', aborted: false }]);
  assert.equal(run.authenticating, false);
});

test('Windows stdio launcher pins the installed executable and the plugin entrypoint', async (t) => {
  const config = await realpath(await mkdtemp(join(tmpdir(), 'claudo-stdio-win-paths-')));
  t.after(() => rm(config, { force: true, recursive: true }));
  const dir = join(config, 'plugins', 'cache', 'fixture');
  const runtime = join(config, 'runtime');
  const cwd = join(config, 'project');
  await mkdir(dir, { recursive: true });
  await mkdir(runtime);
  await mkdir(cwd);
  const script = join(dir, 'entry.js');
  const node = join(runtime, 'node.exe');
  await writeFile(script, 'original');
  await writeFile(node, 'fixture executable');
  const option = { dir, fingerprint: 'fixture', configuration: { type: 'stdio', command: node, args: ['entry.js'], env: {} } };
  const lookup = (configuration) => resolveSshStdio({ ...option, configuration }, config, cwd, { platform: 'win32' });
  const granted = lookup(option.configuration);
  assert.deepEqual(granted.configuration, { type: 'stdio', command: node, args: [script], cwd: dir, env: {} });
  await writeFile(script, 'modified entrypoint');
  assert.notEqual(lookup(option.configuration).fingerprint, granted.fingerprint);
  assert.equal(lookup({ ...option.configuration, args: ['-e', 'console.log("not an entrypoint")'] }), null);
  assert.equal(lookup({ ...option.configuration, args: ['../../../project/entry.js'] }), null);
  const batch = join(dir, 'node.cmd');
  await writeFile(batch, '@echo off');
  assert.equal(lookup({ ...option.configuration, command: batch }), null);
});
