import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverWindowsMcp } from '../windows-ssh-mcp.mjs';

const fixture = String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';
const args = process.argv.slice(2);
if (args.shift() === 'test-wrapper') console.log('READY');
const trace = './requests.log';
const write = (value) => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  appendFileSync(trace, JSON.stringify(request) + '\n');
  if (request.method === 'initialize') write({ id: request.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } } });
  if (request.method === 'tools/list') {
    write({ id: 'check-ping', method: 'ping' });
    write({ id: request.id, result: { tools: [
      { name: 'echo', description: 'Echo a string', inputSchema: { type: 'object' } },
      { name: 'private', description: process.env.CONNECTOR_API_TOKEN, inputSchema: { type: 'object' } },
    ] } });
  }
  if (request.method === 'tools/call') {
    if (request.params.arguments.image) {
      const base = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z5YQAAAAASUVORK5CYII=', 'base64');
      const text = Buffer.alloc(550 * 1024, 97);
      text.write('Note\0');
      const chunk = Buffer.alloc(12 + text.length);
      chunk.writeUInt32BE(text.length);
      chunk.write('tEXt', 4);
      text.copy(chunk, 8);
      chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
      const data = Buffer.concat([base.subarray(0, -12), chunk, base.subarray(-12)]).toString('base64');
      write({ id: request.id, result: { content: [{ type: 'image', mimeType: 'image/png', data }] } });
      continue;
    }
    const message = { text: request.params.arguments.text, args, data: process.env.CONNECTOR_API_TOKEN,
      ambient: Object.hasOwn(process.env, 'ANTHROPIC_AUTH_TOKEN') };
    write({ id: request.id, result: { structuredContent: message } });
  }
}
`;
const secret = 'fixture-connector-token';
const argFixtures = ['with a space', 'trailing slash \\', 'with "quotes"', '', 'кириллица'];

async function scenario(t, stdioStart) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'claudo-stdio-mcp-')));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const script = join(cwd, 'plugin entry.mjs');
  await writeFile(script, fixture);
  const configuration = { type: 'stdio', command: process.execPath, cwd, args: [script, 'run', ...argFixtures],
    env: { CONNECTOR_API_TOKEN: secret, ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: '1' }) } };
  const signal = new AbortController().signal;
  let granted = false;
  const errors = [];
  const options = { signal, key: 'unused-fixture-bridge-key', canUse: () => granted, stdioStart,
    onUnavailable: (...args) => errors.push(args) };

  const disabled = await discoverWindowsMcp({ example: configuration }, options);
  assert.equal(disabled.tools.size, 0);
  await assert.rejects(readFile(join(cwd, 'requests.log')), { code: 'ENOENT' });

  granted = true;
  const connectors = await discoverWindowsMcp({ example: configuration }, options);
  try {
    assert.deepEqual(errors, []);
    assert.deepEqual([...connectors.tools.keys()], ['mcp__example__echo']);
    const echo = connectors.tools.get('mcp__example__echo');
    assert.doesNotMatch(JSON.stringify(echo.definition), /fixture-connector-token|plugin entry/);
    const result = await echo.call({ text: 'Привет' });
    assert.equal(result.failed, false, result.output);
    assert.deepEqual(JSON.parse(result.output), { text: 'Привет', args: argFixtures, data: '[connector data hidden]', ambient: false });

    const image = await echo.call({ image: true });
    assert.equal(image.failed, false);
    assert.equal(image.output[0].source.media_type, 'image/png');
    assert.ok(Buffer.from(image.output[0].source.data, 'base64').length > 512 * 1024);

    granted = false;
    await assert.rejects(echo.call({ text: 'not dispatched' }), /revoked/);
    const observed = (await readFile(join(cwd, 'requests.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(observed.filter((row) => row.method).map((row) => row.method),
      ['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call']);
    assert.deepEqual(observed.find((row) => row.id === 'check-ping')?.result, {});
  } finally { await connectors.close(); }
}

test('Windows stdio MCP communicates over a child process and checks current grants', { timeout: 5000 }, async (t) => {
  let child;
  await scenario(t, ({ cwd, command, args: [script, , ...args], env }) => {
    child = spawn(command, [script, 'test-wrapper', ...args], { cwd, env: { ...env, ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }) },
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    return { child };
  });
  assert.ok(child, 'the granted connector was never launched');
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
});

test('Native Windows launcher preserves arguments, UTF-8 and local connector permissions', {
  timeout: 15000, skip: process.platform !== 'win32',
}, (t) => scenario(t));

test('Revocation while the Windows wrapper starts does not launch the connector', { timeout: 5000 }, async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'claudo-stdio-revoke-')));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const configuration = { type: 'stdio', command: process.execPath, cwd, args: [], env: {} };
  let granted = true;
  const onUnavailable = () => assert.fail('A revoked connector should not be advertised as unavailable.');
  let exited;
  const result = await discoverWindowsMcp({ example: configuration }, { signal: new AbortController().signal,
    canUse: () => granted, onUnavailable, stdioStart() {
      const child = spawn(process.execPath, ['-e',
        "process.stdin.once('data',()=>require('node:fs').writeFileSync('executed','bad')); console.log('BOOTED'); process.stdin.resume();"],
      { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      exited = once(child, 'close');
      // The launcher exists but hasn't reported readiness or evaluated the configuration.
      granted = false;
      return { child, hello: 'fixture launch configuration\n' };
    } });
  assert.equal(result.tools.size, 0);
  await exited;
  await assert.rejects(readFile(join(cwd, 'executed')), { code: 'ENOENT' });
});
