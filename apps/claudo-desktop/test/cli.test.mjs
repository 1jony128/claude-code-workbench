import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, stat, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { forkClaudeSession, sshDirectoryIdentity, startClaude } from '../cli.mjs';

const credential = 'sk-claudo-fake-test-credential';
const base = { id: 'aa0c9ecb-3749-462e-b9f6-f00434a6fa7a', model: 'claude-opus-5-5', mode: 'manual', effort: 'medium', directories: [] };

async function fixture(t, source) {
  const cwd = await mkdtemp(join(tmpdir(), 'claudo-cli-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const executable = join(cwd, 'fake-claude');
  await writeFile(executable, '#!' + process.execPath + '\n' + source, { mode: 0o700 });
  return { cwd, executable };
}

test('SSH rejects a replaced additional directory before starting the CLI', async (t) => {
  const { cwd } = await fixture(t, '');
  const root = await realpath(cwd);
  const primary = join(root, 'project');
  const extra = join(root, 'extra');
  await mkdir(primary);
  await mkdir(extra);
  const identity = sshDirectoryIdentity(extra);
  assert.ok(identity);
  await rename(extra, join(root, 'old-extra'));
  await mkdir(extra);
  assert.notEqual(sshDirectoryIdentity(extra), identity);
  assert.throws(() => startClaude({
    session: { ...base, cwd: primary, sshScopes: { [extra]: identity } },
    key: credential, gateway: 'http://127.0.0.1:1234', configDir: root,
  }), /Дополнительная папка изменилась/);
});

test('stopping SSH with an additional folder drains child processes before closing', {
  timeout: 7000, skip: process.platform === 'win32',
}, async (t) => {
  const { cwd, executable } = await fixture(t, `
    const { spawn } = require('node:child_process');
    const worker = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); const fs = require('node:fs'); fs.writeFileSync('activity',''); setInterval(()=>fs.appendFileSync('activity','.'),40); console.log(process.pid)"],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    worker.stdout.once('data', data => console.log(JSON.stringify({ type: 'fixture', worker: Number(data) })));
  `);
  const root = await realpath(cwd);
  const primary = join(root, 'project');
  const extra = join(root, 'extra');
  await mkdir(primary);
  await mkdir(extra);
  let worker;
  let run;
  t.after(() => {
    if (worker) try { process.kill(worker, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    run?.stop();
  });
  let stoppingAt;
  const closed = await new Promise((onClose) => {
    run = startClaude({
      session: { ...base, cwd: primary, sshScopes: { [extra]: sshDirectoryIdentity(extra) } },
      key: credential, gateway: 'http://127.0.0.1:1234', configDir: root,
      executable, content: [{ type: 'text', text: 'Test cancellation' }], plugins: [], onClose,
      onEvent(event) { worker = event.worker; stoppingAt = Date.now(); run.stop(); },
    });
  });
  assert.equal(closed.stopped, true);
  assert.ok(worker);
  assert.ok(Date.now() - stoppingAt >= 1700, 'the app closed before escalating to SIGKILL');
  const activity = join(primary, 'activity');
  await new Promise((resolve) => setTimeout(resolve, 100));
  const stoppedAt = await readFile(activity, 'utf8');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await readFile(activity, 'utf8'), stoppedAt);
});

test('uses the configured provider, resumes the same CLI session and sends images as native blocks', { timeout: 7000, skip: process.platform === 'win32' }, async (t) => {
  const { cwd, executable } = await fixture(t, `
    const readline = require('node:readline');
    const lines = readline.createInterface({ input: process.stdin });
    lines.on('line', line => {
      const input = JSON.parse(line);
      console.log(JSON.stringify({ type: 'system', args: process.argv.slice(2), cwd: process.cwd(), provider: process.env.ANTHROPIC_BASE_URL, apiKeyInherited: Boolean(process.env.ANTHROPIC_API_KEY), reserved: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, toolSearch: process.env.ENABLE_TOOL_SEARCH, scrub: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, input }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success' }));
    });
  `);
  const input = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }, { type: 'text', text: 'пример\nстрока' }];
  const events = [];
  const closed = await new Promise((onClose) => startClaude({
    session: { ...base, cwd, resumable: true },
    key: credential, configDir: join(cwd, 'config'), content: input, plugins: [], executable, onClose,
    onEvent: (event) => events.push(event),
  }));
  assert.deepEqual(closed, { result: true, stopped: false, error: '' });
  assert.equal(events[0].provider, 'https://claudo.ru');
  assert.equal(events[0].apiKeyInherited, false);
  assert.equal(events[0].reserved, undefined);
  assert.equal(events[0].toolSearch, undefined);
  assert.ok(!events[0].args.includes('--disallowedTools'));
  assert.equal(events[0].scrub, '1');
  assert.equal(events[0].args[events[0].args.indexOf('--resume') + 1], base.id);
  assert.equal(events[0].args.includes('--dangerously-skip-permissions'), false);
  assert.deepEqual(events[0].input, { type: 'user', message: { role: 'user', content: input } });
});

test('a compaction request resumes the existing transcript with native tools disabled', { timeout: 7000, skip: process.platform === 'win32' }, async (t) => {
  const { cwd, executable } = await fixture(t, `
    require('node:readline').createInterface({ input: process.stdin }).once('line', line => {
      const args = process.argv.slice(2);
      const content = JSON.parse(line).message.content;
      if (args[args.indexOf('--resume') + 1] === ${JSON.stringify(base.id)} &&
          args.includes('--tools') && args[args.indexOf('--tools') + 1] === '' &&
          content[0].text === '/compact') {
        console.log(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } }));
      }
      console.log(JSON.stringify({ type: 'result', subtype: 'success' }));
    });
  `);
  const events = [];
  const closed = await new Promise((onClose) => startClaude({
    session: { ...base, cwd, resumable: true }, key: credential, configDir: cwd,
    compactOnly: true, content: [{ type: 'text', text: '/compact' }], plugins: [], executable,
    onEvent: (event) => events.push(event), onClose,
  }));
  assert.equal(closed.error, '');
  assert.equal(events.find((event) => event.subtype === 'compact_boundary')?.compact_metadata.trigger, 'manual');
});

test('SSH executor uses only its loopback gateway, does not resume a local transcript, and cannot disable the sandbox', { timeout: 7000, skip: process.platform !== 'darwin' }, async (t) => {
  const { cwd, executable } = await fixture(t, `
    require('node:readline').createInterface({ input: process.stdin }).once('line', () => {
      const args = process.argv.slice(2);
      console.log(JSON.stringify({ type: 'configuration', args, provider: process.env.ANTHROPIC_BASE_URL,
        bashDefault: process.env.BASH_DEFAULT_TIMEOUT_MS, bashCeiling: process.env.BASH_MAX_TIMEOUT_MS,
        mcpTimeout: process.env.MCP_TOOL_TIMEOUT, mcpIdle: process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success' }));
    });
  `);
  const events = [];
  const launch = {
    session: { ...base, cwd, resumable: true, mode: 'bypassPermissions', directories: ['/untrusted'] },
    configDir: cwd, executable, key: credential, transient: true,
    plugins: ['/untrusted'], mcpServers: { untrusted: {} }, content: [],
    onEvent: (event) => events.push(event),
  };
  assert.throws(() => startClaude({ ...launch, gateway: 'https://example.com:8443' }), /локальному адресу/);
  const closed = await new Promise((onClose) => startClaude({ ...launch, gateway: 'http://127.0.0.1:8123', onClose }));
  assert.equal(closed.error, '');
  const { args, provider } = events[0];
  assert.equal(provider, 'http://127.0.0.1:8123');
  assert.equal(Number(events[0].bashDefault), 8 * 60 * 60 * 1000);
  assert.equal(events[0].bashCeiling, events[0].bashDefault);
  assert.equal(events[0].mcpTimeout, events[0].bashCeiling);
  assert.equal(events[0].mcpIdle, '0');
  assert.ok(args.includes('--no-session-persistence'));
  for (const arg of ['--resume', '--add-dir', '--mcp-config', '--plugin-dir', 'bypassPermissions']) assert.ok(!args.includes(arg), arg);
  const { sandbox, permissions } = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(sandbox.failIfUnavailable, true);
  assert.equal(sandbox.allowUnsandboxedCommands, false);
  assert.equal(permissions.blockReadsOutsideWorkingDirectories, true);
});

test('manual SSH cannot approve an out-of-project write or a path that changed after display', { timeout: 7000, skip: process.platform !== 'darwin' }, async (t) => {
  const { cwd, executable } = await fixture(t, `
    const path = require('node:path');
    const root = process.cwd();
    const req = (id, file) => console.log(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: file, content: 'fixture' } } }));
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const input = JSON.parse(line);
      if (input.type === 'user') req('outside', path.join(path.dirname(root), 'other.txt'));
      if (input.type !== 'control_response') return;
      const { request_id, response } = input.response;
      console.log(JSON.stringify({ type: 'decision', id: request_id, behavior: response.behavior, path: response.updatedInput?.file_path }));
      if (request_id === 'outside') req('swapped', path.join(root, 'becomes-symlink.txt'));
      if (request_id === 'swapped') req('valid', path.join(root, 'valid.txt'));
      if (request_id === 'valid') console.log(JSON.stringify({ type: 'result', subtype: 'success' }));
    });
  `);
  const root = await realpath(cwd);
  const returned = [];
  const shown = [];
  const closed = await new Promise((onClose) => {
    const runner = startClaude({
      session: { ...base, cwd: root, sshMode: 'manual' }, key: credential, configDir: root,
      gateway: 'http://127.0.0.1:8123', executable, transient: true, content: [], onClose,
      onEvent(event) {
        if (event.type === 'decision') returned.push(event);
        if (event.type !== 'control_request') return;
        const id = event.request_id;
        shown.push(id);
        if (id === 'swapped') {
          void symlink('/etc/passwd', join(root, 'becomes-symlink.txt')).then(() => runner.permission(id, true, {}));
        } else runner.permission(id, true, { file_path: '/synthetic-outside' });
      },
    });
    assert.equal(runner.permission('not-a-real-request', true, {}), false);
  });
  assert.equal(closed.error, '');
  assert.deepEqual(shown, ['swapped', 'valid']);
  assert.deepEqual(returned.map(({ id, behavior, path }) => [id, behavior, path]), [
    ['outside', 'deny', undefined], ['swapped', 'deny', undefined], ['valid', 'allow', join(root, 'valid.txt')],
  ]);
});

test('SSH answers only the original pending question and never accepts model-supplied answers', { timeout: 7000, skip: process.platform !== 'darwin' }, async (t) => {
  const { cwd, executable } = await fixture(t, `
    const questions = [{ question: 'Which version?', header: 'Version', options: [{ label: 'Stable' }, { label: 'Preview' }], multiSelect: false }];
    function request(id, input) { console.log(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input } })); }
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const event = JSON.parse(line);
      if (event.type === 'user') request('spoofed', { questions, answers: { 'Which version?': 'Preview' } });
      if (event.type !== 'control_response') return;
      console.log(JSON.stringify({ type: 'decision', decision: event.response }));
      if (event.response.request_id === 'spoofed') request('real', { questions });
      if (event.response.request_id === 'real') console.log(JSON.stringify({ type: 'result', subtype: 'success' }));
    });
  `);
  const root = await realpath(cwd);
  const shown = [];
  const decisions = [];
  const closed = await new Promise((onClose) => {
    const runner = startClaude({
      session: { ...base, cwd: root, sshMode: 'plan' }, key: credential, configDir: root,
      gateway: 'http://127.0.0.1:8123', executable, transient: true, content: [], onClose,
      onEvent(event) {
        if (event.type === 'decision') decisions.push(event.decision.response);
        if (event.type !== 'control_request') return;
        shown.push(event.request_id);
        assert.equal(runner.permission('real', true, { answers: { different: 'Stable' } }), false);
        assert.equal(runner.permission('real', true, { questions: [], answers: { 'Which version?': 'Stable', different: 'ignored' } }), true);
        assert.equal(runner.permission('real', true, {}), false);
      },
    });
  });
  assert.equal(closed.error, '');
  assert.deepEqual(shown, ['real']);
  assert.equal(decisions[0]?.behavior, 'deny');
  assert.deepEqual(decisions[1]?.updatedInput.answers, { 'Which version?': 'Stable' });
  assert.equal(decisions[1]?.updatedInput.questions[0].question, 'Which version?');
});

test('local fork uses a different session id and rejects confirmations for the original', { timeout: 7000, skip: process.platform === 'win32' }, async (t) => {
  const destination = 'aa0c9ecb-3749-462e-b9f6-f00434a6fa7b';
  const { cwd, executable } = await fixture(t, `
    require('node:readline').createInterface({ input: process.stdin }).once('line', line => {
      const args = process.argv.slice(2);
      const { content } = JSON.parse(line).message;
      const source = args[args.indexOf('--resume') + 1];
      const dest = args[args.indexOf('--session-id') + 1];
      const valid = args.includes('--fork-session') && dest === ${JSON.stringify(destination)} &&
        source === ${JSON.stringify(base.id)} && args[args.indexOf('--tools') + 1] === '' &&
        process.env.ANTHROPIC_BASE_URL === 'http://127.0.0.1:0' && !process.env.ANTHROPIC_API_KEY;
      const session_id = valid && content[0].text === '/rename Wrong' ? source : valid ? dest : 'unexpected';
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id }));
    });
  `);
  const fork = (title) => forkClaudeSession({
    session: { ...base, id: destination, cwd, title }, sourceId: base.id, configDir: cwd, executable,
  }).done;
  await fork('Local copy');
  await assert.rejects(fork('Wrong'), /не подтвердил/);
});

test('keeps stdin open for permission decisions and sends the original input only when approved', { timeout: 7000, skip: process.platform === 'win32' }, async (t) => {
  const { cwd, executable } = await fixture(t, `
    const readline = require('node:readline');
    const lines = readline.createInterface({ input: process.stdin });
    lines.on('line', line => {
      const event = JSON.parse(line);
      if (event.type === 'user') console.log(JSON.stringify({ type: 'control_request', request_id: 'request-1', request: { subtype: 'can_use_tool', input: { command: 'printf safe' } } }));
      if (event.type === 'control_response') {
        console.log(JSON.stringify({ type: 'decision', decision: event.response }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success' }));
      }
    });
  `);
  for (const approved of [true, false]) {
    let decision;
    const closed = await new Promise((onClose) => {
      const child = startClaude({
        session: { ...base, cwd },
        key: credential, configDir: cwd, content: [{ type: 'text', text: 'test' }], plugins: [], executable, onClose,
        onEvent(event) {
          if (event.type === 'control_request') child.permission(event.request_id, approved, event.request.input);
          if (event.type === 'decision') decision = event.decision;
        },
      });
    });
    assert.equal(closed.error, '');
    assert.equal(decision.request_id, 'request-1');
    assert.equal(decision.response.behavior, approved ? 'allow' : 'deny');
    assert.deepEqual(decision.response.updatedInput, approved ? { command: 'printf safe' } : undefined);
  }
});

test('removes credentials from child diagnostics and reports a lost response as a failure', { timeout: 7000, skip: process.platform === 'win32' }, async (t) => {
  const { cwd, executable } = await fixture(t, `
    console.error('No response for ' + process.env.ANTHROPIC_AUTH_TOKEN);
    process.exit(1);
  `);
  const closed = await new Promise((onClose) => startClaude({
    session: { ...base, cwd }, key: credential, configDir: cwd, content: [], plugins: [], executable, onClose, onEvent() {},
  }));
  assert.equal(closed.result, false);
  assert.equal(closed.error, 'No response for [ключ скрыт]');
});

test('stops a waiting child and reports cancellation rather than a provider error', { timeout: 7000, skip: process.platform === 'win32' }, async (t) => {
  const { cwd, executable } = await fixture(t, `
    process.stdin.resume();
    process.stdin.once('data', () => console.log(JSON.stringify({ type: 'waiting' })));
  `);
  const closed = await new Promise((onClose) => {
    const child = startClaude({
      session: { ...base, cwd }, key: credential, configDir: cwd, content: [], plugins: [], executable, onClose,
      onEvent(event) { if (event.type === 'waiting') child.stop(); },
    });
  });
  assert.deepEqual(closed, { stopped: true, result: false, error: '' });
});

test('SSH stdio config stays off argv and stop cleans up children after the leader exits', { timeout: 8000, skip: process.platform !== 'darwin' }, async (t) => {
  const { cwd, executable } = await fixture(t, `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const argv = process.argv.slice(2);
    const file = argv[argv.indexOf('--mcp-config') + 1];
    const config = JSON.parse(fs.readFileSync(file));
    const marker = require('node:path').join(process.cwd(), 'beats.log');
    const child = spawn(process.execPath, ['-e', "const fs=require('fs'); process.on('SIGTERM',()=>{}); setInterval(()=>fs.appendFileSync(process.argv[1],'beat\\\\n'),30)", marker],
      { stdio: 'ignore' });
    const sync = setInterval(() => {
      if (!fs.existsSync(marker)) return;
      clearInterval(sync);
      console.log(JSON.stringify({ type:'waiting', file, argvHasValue:argv.some(x=>x.includes('synthetic-stdio-secret')),
        mode:fs.statSync(file).mode & 0o777, configured:config.mcpServers.test.env.FIXTURE === 'synthetic-stdio-secret' }));
    }, 10);
    process.stdin.resume();
  `);
  let event;
  const result = await new Promise((onClose) => {
    const run = startClaude({ session: { ...base, cwd }, key: credential, configDir: cwd, gateway: 'http://127.0.0.1:8123',
      executable, plugins: [], mcpServers: { test: { type: 'stdio', command: executable, args: [], env: { FIXTURE: 'synthetic-stdio-secret' } } },
      content: [], onClose, onEvent(value) { if (value.type === 'waiting') { event = value; run.stop(); } } });
  });
  assert.equal(result.stopped, true);
  assert.equal(event.argvHasValue, false);
  assert.equal(event.mode, 0o600);
  assert.equal(event.configured, true);
  await assert.rejects(stat(event.file), { code: 'ENOENT' });
  const marker = join(cwd, 'beats.log');
  // SIGKILL can land just as a beat is written; take the baseline after settling.
  await new Promise((resolve) => setTimeout(resolve, 90));
  const content = await readFile(marker, 'utf8');
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(await readFile(marker, 'utf8'), content);
});
