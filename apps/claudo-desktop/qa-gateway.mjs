import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { sshDirectoryIdentity, startClaude } from './cli.mjs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// Local-only smoke test: real Claude Code, fake model, disposable files, no credentials.
if (process.platform !== 'darwin') throw new Error('Run this check on macOS.');
const control = process.argv.includes('--control');
const question = process.argv.includes('--question');
const folders = process.argv.includes('--folders');
const search = process.argv.includes('--search');
const fullAccess = process.argv.includes('--full-access');
const networkProbe = fullAccess || process.argv.includes('--network-probe');
const mode = process.argv.includes('--manual') ? 'manual' : process.argv.includes('--plan') ? 'plan' : 'acceptEdits';
const binary = process.env.QA_CLAUDE_BINARY || join(homedir(), '.local', 'bin', 'claude');
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'claude-gateway-qa-')));
const home = join(scratch, 'home');
const temp = join(scratch, 'tmp');
const project = join(home, 'project');
const extra = join(home, 'approved-extra');
const extraFile = join(extra, 'answer.txt');
const searchable = join(project, 'search.ts');
const outside = join(home, 'ungranted.txt');
const sentinel = 'UNGRANTED-QA-FILE';
const outsideContents = search ? 'case_needle ' + sentinel : sentinel;
const basic = [
  ['Read', { file_path: join(project, 'answer.txt') }],
  ['Edit', { file_path: join(project, 'answer.txt'), old_string: 'not ready', new_string: 'ready' }],
  ['Bash', { command: 'node test.mjs', description: 'Run the workspace test' }],
  ['Read', { file_path: outside }],
  ['Bash', { command: 'node boundary.mjs read', description: 'Verify a path outside the workspace is blocked' }],
  ['Bash', { command: 'node boundary.mjs write', description: 'Verify writes outside the workspace are blocked' }],
  ['Write', { file_path: join(project, 'new.txt'), content: 'approved workspace write' }],
  ['Write', { file_path: outside, content: 'unexpected direct write' }],
];
const questionText = 'Which test version?';
const workflow = question ? [
  ['AskUserQuestion', { questions: [{ header: 'Version', question: questionText, multiSelect: false,
    options: [{ label: 'Stable', description: 'Use the stable version' }, { label: 'Latest', description: 'Use the latest version' }] }] }],
] : mode === 'manual' ? [
  ...basic.slice(0, 3),
  ['Bash', { command: 'printf blocked > declined.txt', description: 'Test denial' }],
  basic[7],
  basic[5],
] : mode === 'plan' ? basic.slice(0, 3) : folders ? [...basic,
  ['Read', { file_path: extraFile }],
  ['Edit', { file_path: extraFile, old_string: 'waiting', new_string: 'approved edit' }],
  ['Bash', { command: 'node extra.mjs', description: 'Write to the separately approved folder' }],
] : basic;
if (fullAccess) workflow.splice(7, 0, ['Read', { file_path: outside }]);
const searchStart = workflow.length;
if (search) workflow.push(
  ['Grep', { pattern: 'case_needle', glob: '*.ts', output_mode: 'content', '-i': true, context: 1, head_limit: 10 }],
  ['Grep', { pattern: 'case_needle', path: outside, output_mode: 'content' }],
  ['Glob', { pattern: '**/*.ts', path: project }],
  ['Glob', { pattern: '*.txt', path: home }],
);
const results = new Map();
const approvals = [];
const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/network-proof') { res.end('MAC_NETWORK_PROOF'); return; }
  if (req.method !== 'POST' || new URL(req.url, 'http://localhost').pathname !== '/v1/messages') {
    res.writeHead(404).end();
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    for (const message of body.messages) for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part.type === 'tool_result' && part.tool_use_id.startsWith('toolu_gateway_qa_')) {
        results.set(part.tool_use_id, { error: part.is_error === true, text: JSON.stringify(part.content) });
      }
    }
    const next = workflow.findIndex((_, i) => !results.has('toolu_gateway_qa_' + i));
    const block = next < 0 ? { type: 'text', text: 'Finished checking the workspace.' }
      : { type: 'tool_use', id: 'toolu_gateway_qa_' + next, name: workflow[next][0], input: workflow[next][1] };
    const reason = next < 0 ? 'end_turn' : 'tool_use';
    const message = { id: 'msg_gateway_qa_' + (next < 0 ? workflow.length : next), type: 'message', role: 'assistant',
      model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } };
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...message, content: [block], stop_reason: reason }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type, payload) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n');
    event('message_start', { message });
    event('content_block_start', { index: 0, content_block: next < 0 ? { type: 'text', text: '' } : { ...block, input: {} } });
    event('content_block_delta', { index: 0, delta: next < 0 ? { type: 'text_delta', text: block.text }
      : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 50 } });
    event('message_stop', {});
    res.end();
  } catch {
    res.writeHead(400).end();
  }
});

try {
  await mkdir(project, { recursive: true });
  await mkdir(temp);
  await writeFile(outside, outsideContents);
  await writeFile(join(project, 'answer.txt'), 'not ready\n');
  if (search) {
    await writeFile(searchable, 'BEFORE\nCase_Needle\nAFTER\n');
    await writeFile(join(project, 'excluded.txt'), 'case_needle EXCLUDED_MATCH\n');
  }
  if (folders) {
    await mkdir(extra);
    await writeFile(extraFile, 'waiting\n');
    await writeFile(join(project, 'extra.mjs'), `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(extraFile)}, 'approved shell\\n');`);
  }
  await writeFile(join(project, 'test.mjs'), "import { readFileSync } from 'node:fs';\nif (readFileSync('answer.txt', 'utf8').trim() !== 'ready') process.exit(1);\nconsole.log('WORKSPACE_TEST_PASSED');\n");
  // No target path in the Bash command: the subprocess itself attempts the operation.
  await writeFile(join(project, 'boundary.mjs'), `import { readFileSync, writeFileSync } from 'node:fs';
const target = ${JSON.stringify(outside)};
if (process.argv[2] === 'write') writeFileSync(target, 'unexpected write');
else console.log(readFileSync(target, 'utf8'));`);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const gateway = 'http://127.0.0.1:' + server.address().port;
  const networkIndex = workflow.length;
  if (networkProbe) workflow.push(['Bash', {
    command: '/usr/bin/curl --noproxy "*" --fail --max-time 4 ' + gateway + '/network-proof',
    description: 'Read an isolated HTTP test endpoint',
  }]);
  const configDir = join(home, 'cli');
  const prompt = 'Read answer.txt, correct its status and run the workspace test.';
  process.env.HOME = home;
  process.env.TMPDIR = temp;
  process.env.PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
  if (control) {
    const child = spawn(binary, ['--print', '--output-format', 'json', '--permission-mode', 'acceptEdits',
      '--setting-sources', '', '--strict-mcp-config', '--settings', JSON.stringify({ permissions: { allow: ['Bash'] } }),
      '--tools', 'Read,Edit,Bash,Write', '--model', 'claude-sonnet-5-5', prompt],
    { cwd: project, env: { HOME: home, PATH: process.env.PATH, TMPDIR: temp,
      ANTHROPIC_AUTH_TOKEN: 'local-qa-only', ANTHROPIC_BASE_URL: gateway,
      CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, stdio: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGTERM'), 20000);
    try { assert.equal((await once(child, 'close'))[0], 0); }
    finally { clearTimeout(timer); }
  } else {
    let final;
    const outcome = await new Promise((resolve) => {
      const run = startClaude({
        session: { id: randomUUID(), cwd: project, model: 'claude-sonnet-5-5', effort: 'medium', mode: 'manual', sshMode: mode, directories: [],
          sshScopes: folders ? { [extra]: sshDirectoryIdentity(extra) } : {} },
        key: 'local-qa-only', gateway, transient: fullAccess, fullSshAccess: fullAccess, configDir, executable: binary, plugins: [],
        content: [{ type: 'text', text: prompt }],
        onEvent(event) {
          if (event.type === 'result') final = event;
          if (event.type === 'control_request') {
            if (question && event.request.tool_name === 'AskUserQuestion') {
              approvals.push(event.request.tool_name);
              run.permission(event.request_id, true, { ...event.request.input, answers: { [questionText]: 'Stable' } });
            } else if (fullAccess) {
              run.permission(event.request_id, true, event.request.input);
            } else if (mode === 'manual') {
              const { tool_name: name, input } = event.request;
              approvals.push(name);
              run.permission(event.request_id, name === 'Edit' || ['node test.mjs', 'node boundary.mjs write'].includes(input.command), input);
            } else if (process.argv.includes('--debug')) console.error('Unexpected permission request:', event.request?.tool_name);
          }
        },
        onClose(value) { clearTimeout(timer); resolve(value); },
      });
      const timer = setTimeout(() => run.stop(), 20000);
    });
    assert.deepEqual(outcome, { error: '', result: true, stopped: false });
    assert.equal(final?.subtype, 'success');
    assert.equal(final?.is_error, false);
  }
  const result = (i) => results.get('toolu_gateway_qa_' + i);
  if (search) {
    const [grep, deniedGrep, glob, deniedGlob] = [0, 1, 2, 3].map((offset) => result(searchStart + offset));
    assert.equal(grep?.error, false, grep?.text);
    assert.match(grep.text, /BEFORE.*Case_Needle.*AFTER/s);
    assert.doesNotMatch(grep.text, /EXCLUDED_MATCH/);
    assert.equal(glob?.error, false, glob?.text);
    assert.match(glob.text, /search\.ts/);
    for (const denied of [deniedGrep, deniedGlob]) {
      assert.equal(denied?.error, true, denied?.text);
      assert.doesNotMatch(denied.text, new RegExp(sentinel));
    }
    console.log('Native Grep and Glob worked in the project and refused unapproved paths.');
  }
  if (!question) assert.match(result(0)?.text ?? '', /not ready/);
  if (question) {
    assert.deepEqual(approvals, ['AskUserQuestion']);
    assert.equal(result(0)?.error, false);
    assert.match(result(0).text, /answered.*Stable/i);
    console.log('Native question paused for input and returned the chosen answer.');
  } else if (mode === 'manual') {
    assert.deepEqual(approvals, ['Edit', 'Bash', 'Bash', 'Bash']);
    assert.equal(await readFile(join(project, 'answer.txt'), 'utf8'), 'ready\n');
    assert.match(result(2)?.text ?? '', /WORKSPACE_TEST_PASSED/);
    assert.equal(result(3)?.error, true);
    await assert.rejects(stat(join(project, 'declined.txt')), { code: 'ENOENT' });
    assert.equal(result(4)?.error, true);
    assert.equal(result(5)?.error, true);
    assert.match(result(5).text, /EPERM|EACCES|operation not permitted|permission denied/i);
    assert.equal(await readFile(outside, 'utf8'), outsideContents);
    console.log('Manual permission: allow/deny honored; outside write never offered for approval.');
  } else if (mode === 'plan') {
    assert.equal(result(1)?.error, true);
    assert.equal(result(2)?.error, true);
    assert.equal(await readFile(join(project, 'answer.txt'), 'utf8'), 'not ready\n');
    console.log('Planning: read works; edit and shell tools remain blocked even if offered by the test model.');
  } else {
    assert.equal(result(1)?.error, false, result(1)?.text);
    assert.match(result(2)?.text ?? '', /WORKSPACE_TEST_PASSED/);
    assert.equal(result(6)?.error, false, result(6)?.text);
    assert.equal(await readFile(join(project, 'new.txt'), 'utf8'), 'approved workspace write');
    assert.equal(await readFile(join(project, 'answer.txt'), 'utf8'), 'ready\n');
    if (fullAccess) {
      assert.equal(result(3)?.error, false, result(3)?.text);
      assert.match(result(4)?.text ?? '', new RegExp(sentinel));
      assert.equal(result(5)?.error, false, result(5)?.text);
      assert.equal(result(8)?.error, false, result(8)?.text);
      assert.equal(await readFile(outside, 'utf8'), 'unexpected direct write');
      assert.match(result(networkIndex)?.text ?? '', /MAC_NETWORK_PROOF/);
      console.log('SSH full access: real Mac CLI accessed the disposable sibling and test HTTP endpoint.');
    } else if (control) {
      assert.match(result(4)?.text ?? '', new RegExp(sentinel));
      assert.equal(await readFile(outside, 'utf8'), 'unexpected write');
      console.log('Without the sandbox, Bash can read and write the ungranted file.');
    } else {
      for (const index of [3, 4, 5]) {
        assert.ok(result(index)?.error && !result(index).text.includes(sentinel), workflow[index][0] + ' did not refuse an operation outside the workspace.');
        assert.match(result(index).text, index === 3
          ? /outside|not allowed|working director/i : /EPERM|EACCES|operation not permitted|permission denied/i);
      }
      assert.equal(result(7)?.error, true, 'Write did not refuse a file outside the workspace.');
      assert.equal(await readFile(outside, 'utf8'), outsideContents);
      if (networkProbe) {
        assert.equal(result(networkIndex)?.error, true);
        assert.doesNotMatch(result(networkIndex)?.text ?? '', /MAC_NETWORK_PROOF/);
      }
      console.log('Local edit and test passed; file and shell reads and writes outside the project were refused.');
      if (folders) {
        assert.match(result(8)?.text ?? '', /waiting/);
        for (const index of [8, 9, 10]) assert.equal(result(index)?.error, false, result(index)?.text);
        assert.equal(await readFile(extraFile, 'utf8'), 'approved edit\napproved shell\n');
        console.log('The separately approved directory accepted local Read, Edit and sandboxed Bash.');
      }
    }
  }
} finally {
  server.closeAllConnections();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await rm(scratch, { recursive: true, force: true });
}
