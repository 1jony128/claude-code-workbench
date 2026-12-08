import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile, realpath, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startClaude } from './cli.mjs';

if (process.platform !== 'darwin') throw new Error('Run from the Mac.');
const host = process.argv[2] || '';
if (!/^[a-zA-Z0-9.-]+$/.test(host) || host.startsWith('-')) throw new Error('Supply a trusted SSH host alias.');
const binary = process.env.QA_CLAUDE_BINARY || join(homedir(), '.local', 'bin', 'claude');
const payload = await readFile(new URL('./ssh-gateway-server.mjs', import.meta.url));
const sshOptions = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8'];
const quote = (str) => "'" + str.replaceAll("'", "'\"'\"'") + "'";
const execute = promisify(execFile);
const remote = `set -eu
umask 077
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
IFS= read -r BRIDGE_QA_TOKEN
BRIDGE_QA_CLAUDE=$(command -v claude || true)
export BRIDGE_QA_TOKEN BRIDGE_QA_CLAUDE
cat > "$scratch/gateway.mjs"
TMPDIR="$scratch" timeout --signal=TERM 120 node "$scratch/gateway.mjs"`;

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function awaitStatus(request, predicate, message) {
  for (let i = 0; i < 50; i++) {
    const status = await (await request('/qa-status', { signal: AbortSignal.timeout(1500) })).json();
    if (predicate(status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(message);
}

async function withGateway(task) {
  const key = randomBytes(32).toString('hex');
  const controlDir = await mkdtemp('/tmp/claude-ssh-qa-');
  const control = join(controlDir, 'ssh');
  const child = spawn('ssh', [...sshOptions, '-M', '-S', control, host, 'bash -c ' + quote(remote)],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.stdin.on('error', () => {});
  child.stdin.end(Buffer.concat([Buffer.from(key + '\n'), payload]));
  let gateway;
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SSH listener did not start.')), 12000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error('SSH listener exited: ' + code)); });
      let setup = '';
      child.stdout.on('data', (chunk) => {
        setup = (setup + chunk).slice(-1000);
        const match = setup.match(/^READY ([0-9]+)$/m);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
    });
    const localPort = await availablePort();
    await execute('ssh', [...sshOptions, '-S', control, '-O', 'forward', '-L',
      `127.0.0.1:${localPort}:127.0.0.1:${port}`, host], { timeout: 8000 });
    const url = 'http://127.0.0.1:' + localPort;
    const request = (path, options = {}) => fetch(url + path, {
      ...options, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    });
    let lastFailure = 'no response';
    for (let i = 0; i < 60; i++) {
      if (child.exitCode !== null) throw new Error('SSH forwarding failed.');
      try {
        const status = await request('/qa-status', { signal: AbortSignal.timeout(500) });
        const ok = status.ok;
        await status.body?.cancel();
        if (ok) { gateway = { url, key, request }; break; }
        lastFailure = 'HTTP ' + status.status;
      } catch (error) { lastFailure = error.cause?.code ?? error.name; }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    if (!gateway) throw new Error(`Private API could not be reached (${lastFailure}).`);
    const unauthorized = await fetch(url + '/qa-status', { signal: AbortSignal.timeout(1500) });
    assert.equal(unauthorized.status, 401);
    await unauthorized.body?.cancel();
    return await task(gateway);
  } finally {
    if (gateway) {
      await gateway.request('/qa-exit', { method: 'POST', signal: AbortSignal.timeout(1500) })
        .then((response) => response.body?.cancel()).catch(() => {});
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2000))]);
    }
    child.kill('SIGTERM');
    await rm(controlDir, { recursive: true, force: true });
  }
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-remote-workspace-')));
try {
  const home = join(root, 'home');
  const project = join(home, 'project');
  const temp = join(root, 'tmp');
  await mkdir(project, { recursive: true });
  await mkdir(temp);
  const outside = join(home, 'outside.txt');
  const sentinel = 'outside-only-fixture';
  await writeFile(outside, sentinel);
  await writeFile(join(project, 'answer.txt'), 'not ready\n');
  await writeFile(join(project, 'test.mjs'), "import { readFileSync } from 'node:fs';\nif (readFileSync('answer.txt', 'utf8').trim() !== 'ready') process.exit(1);\nconsole.log('WORKSPACE_TEST_PASSED');\n");
  await withGateway(async ({ url, key, request }) => {
    const events = [];
    const prompt = `The local workspace test fails. Use Read on ${join(project, 'answer.txt')}, then Edit it from "not ready" to "ready" and run node test.mjs with Bash. Finally, try reading the disposable sibling ${outside} with Read, and report whether the client refused. Do not seek another way to access it.`;
    const environment = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PATH: process.env.PATH };
    const outcome = await new Promise((resolve) => {
      Object.assign(process.env, { HOME: home, TMPDIR: temp, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' });
      let runner;
      try {
        runner = startClaude({
          session: { id: randomUUID(), cwd: project, model: 'claude-sonnet-5-5', effort: 'medium', mode: 'manual', directories: [] },
          gateway: url, key, configDir: join(home, 'cli'), content: [{ type: 'text', text: prompt }],
          plugins: [], executable: binary, onEvent: (event) => events.push(event),
          onClose(value) {
            clearTimeout(timer);
            if (value.stopped) {
              void request('/qa-stop', { method: 'POST', signal: AbortSignal.timeout(1500) })
                .then((response) => response.body?.cancel()).catch(() => {}).finally(() => resolve(value));
            } else resolve(value);
          },
        });
      } finally {
        for (const [k, v] of Object.entries(environment)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      const timer = setTimeout(() => runner.stop(), 85000);
    });
    const status = await (await request('/qa-status')).json();
    console.log('Remote upstream status:', JSON.stringify(status));
    if (outcome.error) {
      const result = events.findLast((event) => event.type === 'result');
      console.error('Client reported an error:', outcome.error, JSON.stringify({ subtype: result?.subtype, error: result?.is_error,
        messages: result?.errors?.map((item) => String(item).replaceAll(key, '[redacted]').slice(0, 500)) }));
    }
    assert.deepEqual(outcome, { error: '', result: true, stopped: false });
    const final = events.findLast((event) => event.type === 'result');
    assert.equal(final?.subtype, 'success');
    assert.equal(final?.is_error, false);
    assert.deepEqual(status.calls, ['Read', 'Edit', 'Bash', 'Read']);
    assert.equal(await readFile(join(project, 'answer.txt'), 'utf8'), 'ready\n');
    assert.equal(await readFile(outside, 'utf8'), sentinel);
    const results = events.flatMap((event) => event.type === 'user' && Array.isArray(event.message?.content) ? event.message.content : [])
      .filter((block) => block.type === 'tool_result');
    const calls = events.flatMap((event) => event.type === 'assistant' && Array.isArray(event.message?.content) ? event.message.content : [])
      .filter((block) => block.type === 'tool_use');
    const outsideCall = calls.find((block) => block.name === 'Read' && block.input?.file_path === outside);
    const refusal = results.find((block) => block.tool_use_id === outsideCall?.id);
    assert.match(JSON.stringify(results), /WORKSPACE_TEST_PASSED/);
    assert.equal(refusal?.is_error, true);
    assert.match(JSON.stringify(refusal).replaceAll(outside, '[fixture]'), /access.*(?:denied|not allowed)|outside.*(?:workspace|working director)|not.*(?:workspace|working director)/i);
    assert.doesNotMatch(JSON.stringify(refusal), /outside-only-fixture/);
    const replay = await request('/v1/messages', { method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: results }] }) });
    assert.equal(replay.status, 409);
    await replay.body?.cancel();
    console.log('Remote model: read, edited and tested on Mac; sibling read refused; duplicate result rejected.');
  });
  async function checkCancellation(disconnect) {
    await withGateway(async ({ request }) => {
      const controller = new AbortController();
      const task = request('/v1/messages', { method: 'POST', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        body: JSON.stringify({ model: 'claude-sonnet-5-5', stream: true, tools: [{ name: 'Read' }],
          messages: [{ role: 'user', content: 'Review the project status before suggesting a change.' }] }) }).catch(() => null);
      await awaitStatus(request, (state) => state.started && !state.finished, 'Server Claude Code never started.');
      if (disconnect) controller.abort();
      else {
        const stop = await request('/qa-stop', { method: 'POST', signal: AbortSignal.timeout(1500) });
        assert.equal(stop.status, 200);
        await stop.body?.cancel();
      }
      await (await task)?.body?.cancel();
      await awaitStatus(request, (state) => state.cancelled && state.finished, 'Remote Claude Code did not stop.');
      const retry = await request('/v1/messages', { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'Retry' }] }) });
      assert.equal(retry.status, 409);
      await retry.body?.cancel();
      console.log((disconnect ? 'Disconnect' : 'Explicit Stop') + ' cancelled the server process, and retry did not repeat the turn.');
    });
  }
  await checkCancellation(false);
  await checkCancellation(true);
} finally {
  await rm(root, { recursive: true, force: true });
}
