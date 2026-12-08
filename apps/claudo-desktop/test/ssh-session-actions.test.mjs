import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseContextReport, parseSshUsageScreen, readSshReadyPort } from '../ssh-provider.mjs';

test('SSH usage reads plan windows, ignoring session cost and unrecognized rows', () => {
  const screen = [
    '  Current\x1b[1Csession', '  ████████\x1b[1C16% used', '  Resets 2:40pm (Europe/Moscow)',
    '  Current week (all models)', '  ██▌ 5% used', '  Resets Dec 8, 4am (Europe/Moscow)',
    '  Current week (Fable)', '  0% used',
    '  Current week (Opus)', '  101% used',
    '  Current week (other)', '  10% used',
    '  Session', '  Estimated cost: $0.0000', '  Usage: 0 input, 0 output', '',
  ].join('\r\n');
  assert.deepEqual(parseSshUsageScreen(screen), {
    five_hour: { utilization: 0.16, resetLabel: '2:40pm (Europe/Moscow)' },
    seven_day: { utilization: 0.05, resetLabel: 'Dec 8, 4am (Europe/Moscow)' },
    seven_day_fable: { utilization: 0, resetLabel: undefined },
  });
  assert.equal(parseSshUsageScreen(screen + '\x1b[2;12H20').five_hour.utilization, 0.2);
  assert.deepEqual(parseSshUsageScreen(screen + '\x1b[2J'), {});
  assert.deepEqual(parseSshUsageScreen(screen + '\x1b[H\x1b[J'), {});
  assert.deepEqual(parseSshUsageScreen('Total duration (API): 0s\nUsage: 0 input, 0 output\n'), {});
});

test('SSH waits for the whole READY line before accepting the port', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  const controller = new AbortController();
  let ready;
  const port = readSshReadyPort(child, controller.signal).then((value) => { ready = value; return value; });
  try {
    child.stdout.write('Remote shell banner\r\nRE');
    child.stdout.write('ADY 4');
    await Promise.resolve();
    assert.equal(ready, undefined);
    child.stdout.write('1723\r');
    await Promise.resolve();
    assert.equal(ready, undefined);
    child.stdout.write('\n');
    assert.equal(await port, 41723);
    assert.equal(child.stdout.listenerCount('data'), 0);
  } finally {
    controller.abort();
    await port.catch(() => {});
    child.stdout.destroy();
  }
});

const gateway = fileURLToPath(new URL('../ssh-gateway-server.mjs', import.meta.url));
const skip = process.platform === 'win32';
function assertCompactions(actual, expected) {
  if (!expected) { assert.equal(actual, undefined); return; }
  assert.deepEqual(actual.map(({ boundary, ...metadata }) => {
    assert.match(boundary, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    return metadata;
  }), expected);
}

const planTools = ['AskUserQuestion', 'Glob', 'Grep', 'Read', 'Write'].map((name) => {
  const key = name === 'Read' ? 'file_path' : 'pattern';
  return { name, input_schema: { type: 'object', properties: { [key]: { type: 'string' } }, required: [key] } };
});

async function fixture(t, { longPath = false, relativeConfig = false, replaceDuringRead = false, shortTitleWrite = false,
  initialTitle, occupyForkDestination = false, rewindFixture } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-session-actions-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = longPath ? join(root, 'a'.repeat(130), 'b'.repeat(130)) : root;
  const workspace = join(home, '.local', 'state', 'code-workbench-bridge');
  const config = relativeConfig ? join(workspace, '.fixture-config') : join(home, '.claude');
  const encoded = workspace.replace(/[^A-Za-z0-9]/g, '-');
  // Native Claude Code caps the prefix and appends a signed 32-bit path hash in base 36.
  const hash = () => Math.abs(workspace.split('').reduce((state, char) => (31 * state + char.charCodeAt(0)) | 0, 0)).toString(36);
  const sessions = join(config, 'projects', longPath ? encoded.slice(0, 200) + '-' + hash() : encoded);
  const sessionId = randomUUID();
  const sourcePath = join(sessions, sessionId + '.jsonl');
  const previousBoundary = randomUUID();
  const cli = join(home, 'claude.cjs');
  await mkdir(sessions, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'identity'), randomBytes(32).toString('hex'));
  await writeFile(sourcePath, 'original conversation\n');
  const replacementHook = join(home, 'transcript-replacement.cjs');
  const shortWriteHook = join(home, 'short-title-write.cjs');
  const occupyHook = join(home, 'occupy-fork-destination.cjs');
  const rewindClock = join(home, 'rewind-clock.cjs');
  if (rewindFixture === 'expired') await writeFile(rewindClock, `
    const { existsSync } = require('node:fs');
    const realNow = performance.now.bind(performance);
    Object.defineProperty(globalThis.performance, 'now', {
      value: () => realNow() + (existsSync(${JSON.stringify(join(home, 'rewind-expired'))}) ? 46_000 : 0),
    });
  `);
  if (occupyForkDestination) await writeFile(occupyHook, `
    const fs = require('node:fs');
    const { join } = require('node:path');
    const create = fs.createWriteStream;
    fs.createWriteStream = (path, opts) => {
      const stream = create(path, opts);
      if (opts?.flags === 'wx' && path.endsWith('.jsonl')) stream.once('finish', () => {
        const id = fs.readFileSync(${JSON.stringify(join(home, 'fork-destination'))}, 'utf8');
        fs.writeFileSync(join(${JSON.stringify(sessions)}, id + '.jsonl'), 'Other owner\\n');
      });
      return stream;
    };
    require('node:module').syncBuiltinESMExports();
  `);
  if (shortTitleWrite) await writeFile(shortWriteHook, `
    const fs = require('node:fs');
    const write = fs.writeSync;
    fs.writeSync = (fd, buffer, ...args) => {
      if (!Buffer.isBuffer(buffer) || !buffer.toString().startsWith('{"type":"custom-title"')) return write(fd, buffer, ...args);
      const count = write(fd, buffer.subarray(0, 9));
      if (${shortTitleWrite === 'another-append'}) write(fd, Buffer.from('another append\\n'));
      return count;
    };
    require('node:module').syncBuiltinESMExports();
  `);
  if (replaceDuringRead) await writeFile(replacementHook, `
    const fs = require('node:fs');
    const read = fs.readSync;
    const path = ${JSON.stringify(sourcePath)};
    let replaced = false;
    fs.readSync = (fd, buffer, offset, length, position) => {
      const count = read(fd, buffer, offset, length, position);
      if (!replaced && count > 1 && typeof position === 'number' &&
          fs.fstatSync(fd).ino === fs.statSync(path).ino) {
        replaced = true;
        fs.renameSync(path, path + '.old');
        fs.writeFileSync(path, 'replacement transcript\\n');
      }
      return count;
    };
    require('node:module').syncBuiltinESMExports();
  `);
  await writeFile(cli, '#!' + process.execPath + '\n' + `
    const { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } = require('node:fs');
    const { randomUUID } = require('node:crypto');
    const { basename, isAbsolute, join } = require('node:path');
    const args = process.argv.slice(2);
    const resume = args[args.indexOf('--resume') + 1];
    const fork = args.includes('--fork-session');
    const sourceId = args.includes('--resume') ? basename(resume, '.jsonl') : undefined;
    const id = args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : sourceId;
    const path = id => join(${JSON.stringify(sessions)}, id + '.jsonl');
    const sourceFile = sourceId ? isAbsolute(resume) ? resume : path(sourceId) : undefined;
    const emit = value => console.log(JSON.stringify({ session_id: id, ...value }));
    function automaticCompaction(mode) {
      const uuid = randomUUID();
      const attachment = randomUUID();
      const base = { sessionId: id };
      const metadata = { trigger: 'auto', pre_tokens: 220000, post_tokens: 20000 };
      if (mode !== 'stream-only') {
        const pad = (megabytes) => appendFileSync(path(id), JSON.stringify({ ...base, type: 'user',
          message: { role: 'user', content: 'x'.repeat(megabytes * 1024 ** 2) } }) + '\\n');
        if (mode === 'large-before') pad(8);
        if (mode === 'summary-first') pad(2);
        const records = [
          { ...base, type: 'system', subtype: 'compact_boundary', uuid, compactMetadata: { trigger: 'auto' } },
          { ...base, type: 'attachment', uuid: attachment, parentUuid: uuid },
        ];
        const summary = {
          ...base, type: 'user', parentUuid: mode === 'unlinked' ? randomUUID() : attachment, isCompactSummary: true,
          message: { role: 'user', content: 'PRIVATE_COMPACT_SUMMARY' },
        };
        if (mode === 'summary-first') records.unshift(summary);
        else if (mode !== 'boundary-only') records.push(summary);
        const lines = records.map(record => JSON.stringify(record) + '\\n');
        if (mode === 'across-windows') {
          const shell = JSON.stringify({ ...base, type: 'metadata', value: '' }) + '\\n';
          const filling = (bytes) => JSON.stringify({ ...base, type: 'metadata',
            value: 'x'.repeat(bytes - Buffer.byteLength(shell)) }) + '\\n';
          lines.unshift(filling(8 * 1024 ** 2 - Buffer.byteLength(lines[0])));
          lines.push(filling(8 * 1024 ** 2 - Buffer.byteLength(lines.slice(2).join(''))));
        }
        appendFileSync(path(id), lines.join(''));
        if (mode === 'summary-first') pad(7);
      }
      emit({ type: 'system', subtype: 'compact_boundary', uuid, compact_metadata: metadata });
    }
    require('node:readline').createInterface({ input: process.stdin }).once('line', async line => {
      const blocks = JSON.parse(line).message.content;
      const text = blocks[0].text;
      if (!fork && args.includes('--resume-session-at')) {
        const checkpoint = args[args.indexOf('--resume-session-at') + 1];
        const fixtureMode = ${JSON.stringify(rewindFixture)};
        const privateProfile = process.env.CLAUDE_CONFIG_DIR;
        if (text !== '/context' || process.env.ANTHROPIC_BASE_URL !== 'http://127.0.0.1:0' ||
            privateProfile === ${JSON.stringify(config)} || !resume.startsWith(privateProfile + '/projects/') ||
            args.includes('--mcp-config') || args.includes('--append-system-prompt-file')) process.exit(1);
        emit({ type: 'system', subtype: 'init' });
        if (fixtureMode !== 'output-only') {
          const anchor = randomUUID(), command = randomUUID(), report = randomUUID();
          const rows = [
            { type: 'user', uuid: anchor, parentUuid: checkpoint, rowSource: 'harness', isMeta: true },
            { type: 'user', uuid: command, parentUuid: anchor, rowSource: 'local',
              message: { content: '<command-name>/context</command-name>' } },
            { type: 'system', uuid: report, parentUuid: command, subtype: 'local_command',
              commandRun: { command: 'context', args: '' } },
            { type: 'last-prompt', leafUuid: report },
          ];
          appendFileSync(resume, rows.map(row => JSON.stringify({ ...row, sessionId: id }) + '\\n').join(''));
          if (fixtureMode === 'source-changed') {
            appendFileSync(path(id), JSON.stringify({ type: 'concurrent-write', sessionId: id }) + '\\n');
          }
        }
        emit({ type: 'result', subtype: 'success' });
        return;
      }
      if (process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== '1' || process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(config)}) process.exit(1);
      const failure = blocks.at(-1).text;
      if (failure === 'Save a checkpoint' || failure === 'Only emit a checkpoint') {
        const uuid = randomUUID();
        const message = { role: 'assistant', content: [{ type: 'text', text: 'Checkpoint answer' }] };
        if (failure === 'Save a checkpoint') appendFileSync(path(id), JSON.stringify({ type: 'assistant', sessionId: id, uuid, message }) + '\\n');
        emit({ type: 'assistant', uuid, message });
        emit({ type: 'result', subtype: 'success', result: 'Checkpoint answer' });
        return;
      }
      if (failure === 'Check a new session name') {
        const title = args.find(arg => arg.startsWith('--name='))?.slice(7);
        if (sourceId ? title !== undefined : title !== ${JSON.stringify(initialTitle)}) process.exit(1);
        if (!sourceId) writeFileSync(path(id), JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: title }) + '\\n');
        emit({ type: 'result', subtype: 'success', result: 'Session title check passed.' });
        return;
      }
      if (['Finish after losing a transcript write', 'Only the settings write was lost', 'Another transcript was affected'].includes(failure)) {
        const lost = failure.startsWith('Only') ? ['global_config'] : ['transcript'];
        emit({ type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC', lost,
          transcript_session_ids: [failure.startsWith('Another') ? 'someone-else' : id], detail: 'PRIVATE_FILESYSTEM_DETAILS' });
        emit({ type: 'result', subtype: 'success', result: 'Completed answer.' });
        return;
      }
      if (failure === 'Check project rules') {
        if (args[args.indexOf('--system-prompt-snapshot') + 1] !== 'off') process.exit(1);
        const filename = args[args.indexOf('--append-system-prompt-file') + 1];
        if (args.join(' ').includes('RULES_FIXTURE') || JSON.stringify(blocks).includes('RULES_FIXTURE') ||
            (statSync(filename).mode & 0o777) !== 0o600 ||
            !readFileSync(filename, 'utf8').includes('RULES_FIXTURE\\n@../do-not-follow.md')) process.exit(1);
        emit({ type: 'result', subtype: 'success', result: 'Project rules ready.' });
        return;
      }
      if (failure === 'Compaction in an unrelated chat') {
        emit({ type: 'system', subtype: 'status', status: 'compacting', session_id: 'unrelated-chat' });
        emit({ type: 'result', subtype: 'success', result: 'No compaction in this chat.' });
        return;
      }
      if (failure === 'Exercise live automatic compaction') {
        const stream = (event, session_id = id) => emit({ type: 'stream_event', event, session_id });
        stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
        stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'PRIVATE_REASONING_FIXTURE' } });
        stream({ type: 'content_block_stop', index: 1 });
        stream({ type: 'content_block_stop', index: 0 }, 'other-chat');
        stream({ type: 'content_block_stop', index: 0 });
        emit({ type: 'system', subtype: 'status', status: 'compacting' });
        stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'PRIVATE_REASONING_FIXTURE' } });
        emit({ type: 'assistant', message: { id: 'compaction-internal', content: [{ type: 'text', text: 'PRIVATE_COMPACTION_FIXTURE' }] } });
        setTimeout(() => {
          automaticCompaction('stream-only');
          emit({ type: 'result', subtype: 'success', result: 'Compaction finished.' });
        }, 200);
        return;
      }
      if (failure?.startsWith('Fixture automatic compaction: ')) {
        automaticCompaction(failure.slice('Fixture automatic compaction: '.length));
        emit({ type: 'result', subtype: 'success', result: 'The visible answer completed.' });
        return;
      }
      if (failure === 'Read selected PDF') {
        const file = blocks.find(block => block.type === 'document');
        if (file?.title !== 'fixture.pdf' || file.source.media_type !== 'application/pdf' ||
            Buffer.from(file.source.data, 'base64').toString() !== '%PDF-1.4\\nselected bytes' || file.source.url) process.exit(1);
        emit({ type: 'result', subtype: 'success', result: 'Selected PDF received.' });
        return;
      }
      if (failure?.startsWith('Fixture failure: ') || ['/compact fixture-rate', '/compact fixture-overflow'].includes(text)) {
        const failureKind = (text === '/compact fixture-rate' ? 'rate_limit' : text === '/compact fixture-overflow' ? 'overflow'
          : failure.slice('Fixture failure: '.length));
        const interrupted = failureKind === 'after_partial';
        const repeatedRefill = ['autocompact_assistant', 'autocompact_result'].includes(failureKind);
        const kind = failureKind === 'overflow' || repeatedRefill ? 'invalid_request' : interrupted ? 'server_error' : failureKind;
        const detail = failureKind === 'overflow' ? 'Prompt is too long · PRIVATE_FIXTURE_DIAGNOSTIC' : 'PRIVATE_FIXTURE_DIAGNOSTIC';
        if (interrupted) {
          emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'interrupted-native-reply' } } });
          emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
          emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0,
            delta: { type: 'text_delta', text: 'Unfinished visible reply.' } } });
        }
        if (repeatedRefill) automaticCompaction('linked');
        if (failureKind !== 'autocompact_result') emit({ type: 'assistant', error: kind,
          ...(repeatedRefill ? { api_error: 'autocompact_thrashing' } : {}),
          message: { content: [{ type: 'text', text: detail }] } });
        if (kind === 'rate_limit') {
          emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour',
            utilization: 0.75, resetsAt: 1893456000, private: 'PRIVATE_FIXTURE_DIAGNOSTIC' } });
          emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day_sonnet',
            utilization: -1, resetsAt: '1893456000' } });
          emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day',
            resetsAt: 1893542400, errorCode: 'credits_required', private: 'PRIVATE_FIXTURE_DIAGNOSTIC' } });
        }
        if (failureKind === 'overflow' || repeatedRefill) emit({ type: 'result', subtype: 'success', is_error: true, result: detail,
          ...(failureKind === 'autocompact_result' ? { api_error_code: 'autocompact_thrashing' } : {}) });
        else emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [detail] });
        return;
      }
      if (args.includes('--no-session-persistence')) {
        if (text !== '/context' || !args.includes('--mcp-config')) process.exit(1);
        emit({ type: 'result', subtype: 'success', result: '## Context Usage\\n\\n**Tokens:** 1.5k / 1m (0%)\\n\\n### Estimated usage by category\\n\\n| Category | Tokens | Percentage |\\n|----------|--------|------------|\\n| System prompt | 1.5k | 0.1% |\\n| Messages | 10 | 0.0% |\\n| Free space | 965.5k | 96.6% |\\n| Autocompact buffer | 33k | 3.3% |\\n\\n### MCP Tools\\n\\n| tool-name-not-for-the-client | 50 | 1% |\\n' });
        return;
      }
      if (args.includes('--mcp-config')) {
        const stream = event => emit({ type: 'stream_event', event });
        const delta = text => stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
        const reconcile = blocks.some(block => block.text === 'Send two chunks with a tool in between');
        const startText = id => {
          stream({ type: 'message_start', message: { id } });
          stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        };
        const assistant = (id, uuid, text) => emit({ type: 'assistant', uuid, message: { id, content: [{ type: 'text', text }] } });
        if (reconcile) startText('phase-one');
        delta('First chunk. ');
        if (reconcile) {
          assistant('phase-one', 'first-block', 'First chunk. Recovered suffix.');
          assistant('phase-one', 'first-block', 'First chunk. Recovered suffix.');
          stream({ type: 'content_block_stop', index: 0 });
          assistant('nonstreamed', 'direct-block', 'SDK-only text.');
        }
        const server = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.mac;
        const rpc = (method, params) => fetch(server.url, {
          method: 'POST', headers: { ...server.headers, 'content-type': 'application/json' },
          body: JSON.stringify({ id: 1, method, params }),
        }).then(res => res.json());
        const webFixture = blocks.find(block => block.text === 'Web search enabled' || block.text === 'Web search disabled');
        if (webFixture) {
          const native = args[args.indexOf('--tools') + 1];
          const allowed = args[args.indexOf('--allowedTools') + 1];
          if (webFixture.text === 'Web search enabled') {
            if (native !== 'WebSearch' || allowed !== 'mcp__mac__*,WebSearch') process.exit(1);
            const tool = { type: 'tool_use', name: 'WebSearch', input: { query: 'PRIVATE_WEB_QUERY_FIXTURE' } };
            stream({ type: 'content_block_start', index: 1, content_block: tool });
            stream({ type: 'content_block_stop', index: 1 });
            stream({ type: 'message_stop' });
            emit({ type: 'assistant', message: { content: [tool] } });
            stream({ type: 'content_block_start', index: 2, content_block: { type: 'web_search_tool_result', content: [] } });
            stream({ type: 'content_block_start', index: 3, content_block: { type: 'thinking' } });
            delta('Search finished.');
          } else {
            if (native !== '' || allowed !== 'mcp__mac__*') process.exit(1);
            delta('Search unavailable.');
          }
          emit({ type: 'result', subtype: 'success' });
          return;
        }
        if (blocks.some(block => block.text === 'Windows shell fixture')) {
          const list = (await rpc('tools/list')).result.tools;
          const shell = list.find(tool => tool.name === 'Bash');
          if (shell && !shell.description.includes('PowerShell')) process.exit(1);
          const called = await rpc('tools/call', { name: 'Bash', arguments: { command: 'Write-Output fixture' } });
          const text = called.result.isError ? 'PowerShell unavailable.' : called.result.content[0].text;
          delta(text);
          emit({ type: 'result', subtype: 'success', result: text });
          return;
        }
        if (blocks.some(block => block.text?.startsWith('Plan mode:'))) {
          const list = (await rpc('tools/list')).result.tools.map(tool => tool.name);
          if (list.sort().join(',') !== 'AskUserQuestion,Glob,Grep,Read') process.exit(1);
          const write = (await rpc('tools/call', { name: 'Write', arguments: { file_path: '/fixture', content: 'not allowed' } })).result;
          if (write.isError !== true) process.exit(1);
        }
        if (blocks.some(block => block.text === 'Ask then wait' || block.text === 'Answer after waiting')) {
          if (!args.includes('--resume')) writeFileSync(path(id), 'interrupted conversation\\n');
          const result = await rpc('tools/call', { name: 'AskUserQuestion', arguments: { questions: [{ question: 'Which version?', header: 'Version', multiSelect: false,
            options: [{ label: 'Stable', description: 'Stable' }, { label: 'Preview', description: 'Preview' }] }] } });
          if (blocks.some(block => block.text === 'Answer after waiting') && result.result.content[0].text === 'Stable')
            emit({ type: 'result', subtype: 'success', result: 'Answer received.' });
          return;
        }
        if (blocks.some(block => block.text === 'Wait for the renderer')) {
          if (process.env.MCP_TOOL_TIMEOUT !== '28800000' || process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT !== '0') process.exit(1);
          const tool = (await rpc('tools/list')).result.tools.find(tool => tool.name === 'Bash');
          if (!tool || tool.inputSchema.properties.timeout.minimum !== 1001 || tool.inputSchema.properties.timeout.maximum !== 28_799_999) process.exit(1);
          for (const timeout of [1000, 28_800_000]) {
            const invalid = await rpc('tools/call', { name: 'Bash', arguments: { command: 'printf render', timeout } });
            if (!invalid.result.isError) process.exit(1);
          }
          const result = await rpc('tools/call', { name: 'Bash', arguments: { command: 'printf render', timeout: 7_200_000 } });
          if (result.result.content[0].text === 'Rendered.') emit({ type: 'result', subtype: 'success', result: 'Rendering finished.' });
          return;
        }
        if (blocks.some(block => block.text === 'Search with native filters')) {
          const options = (await rpc('tools/list')).result.tools;
          const grep = options.find(tool => tool.name === 'Grep');
          const input = { pattern: 'fixture', glob: '*.ts', output_mode: 'content', '-i': true,
            context: 1, head_limit: 4, offset: 2, multiline: true };
          if (!grep || Object.keys(input).some(key => !Object.hasOwn(grep.inputSchema.properties, key))) process.exit(1);
          if (options.some(tool => tool.name === 'Glob') || grep.inputSchema.properties.unrelated ||
              grep.inputSchema.properties.path || grep.inputSchema.properties.output_mode.enum.join(',') !== 'content' ||
              grep.inputSchema.properties.offset.type !== 'integer') process.exit(1);
          const absent = await rpc('tools/call', { name: 'Glob', arguments: { pattern: '*' } });
          if (!absent.result.isError) process.exit(1);
          for (const extra of [{ output_mode: 'count' }, { unrelated: 'ignore' }, { offset: 1.5 }]) {
            const rejected = await rpc('tools/call', { name: 'Grep', arguments: { ...input, ...extra } });
            if (!rejected.result.isError) process.exit(1);
          }
          const result = await rpc('tools/call', { name: 'Grep', arguments: input });
          if (result.result.content[0].text !== 'filtered search result') process.exit(1);
          emit({ type: 'result', subtype: 'success', result: 'Filtered search finished.' });
          return;
        }
        if (['Read selected PDF pages', 'Older Mac Read', 'Windows PDF pages'].includes(failure)) {
          const read = (await rpc('tools/list')).result.tools.find(tool => tool.name === 'Read');
          if (!read || read.inputSchema.properties.unrelated) process.exit(1);
          const windows = failure === 'Windows PDF pages';
          const supported = failure !== 'Older Mac Read';
          if (Boolean(read.inputSchema.properties.pages) !== supported ||
              Boolean(read.inputSchema.properties.allow_large) !== (supported && !windows) ||
              read.inputSchema.properties.offset?.type !== 'integer') process.exit(1);
          if (supported && !windows && JSON.stringify(read.inputSchema.properties.allow_large.enum) !== '[false]') process.exit(1);
          for (const invalid of [{ pages: 2 }, { allow_large: 'yes' }, { allow_large: true }, { unrelated: true }, { offset: 1.5 }]) {
            const rejected = await rpc('tools/call', { name: 'Read', arguments: { file_path: '/fixture.pdf', ...invalid } });
            if (!rejected.result.isError) process.exit(1);
          }
          if (supported && !windows) {
            const whole = (await rpc('tools/call', { name: 'Read', arguments: { file_path: '/fixture.pdf' } })).result;
            if (!whole.isError || !whole.content.some(part => part.text?.includes('with a pages range')) ||
                JSON.stringify(whole).includes('JVBERi0xLjQ=')) process.exit(1);
          }
          const result = (await rpc('tools/call', { name: 'Read', arguments: {
            file_path: '/fixture.pdf', pages: '2-3',
          } })).result;
          if (supported ? result.isError || result.content[1]?.type !== 'image' ||
              result.content[1].mimeType !== (windows ? 'image/png' : 'image/jpeg') ||
              result.content[1].data !== (windows ? 'iVBORw0KGgo=' : '/9j/2Q==') : !result.isError) process.exit(1);
          delta('Read capability verified.');
          emit({ type: 'result', subtype: 'success', result: 'Read capability verified.' });
          return;
        }
        let name = 'Read';
        if (blocks.some(block => block.text === 'Use a connector fixture')) {
          const list = (await rpc('tools/list')).result.tools;
          const selected = list.filter(tool => tool.name.startsWith('connector_'));
          if (selected.length !== 1 || !selected[0].description.includes('mcp__fixture__lookup')) process.exit(1);
          const guessed = (await rpc('tools/call', { name: 'mcp__other__lookup', arguments: {} })).result;
          if (!guessed.isError) process.exit(1);
          name = selected[0].name;
        }
        const read = (await rpc('tools/call', { name, arguments: { file_path: '/fixture' } })).result;
        if (read.content[0].text !== 'Local tool returned this.') process.exit(1);
        if (reconcile) startText('phase-two');
        delta('Second chunk.');
        if (reconcile) assistant('phase-two', 'second-block', 'Second chunk.');
        emit({ type: 'result', subtype: 'success', result: 'First chunk. Second chunk.' });
        return;
      }
      if (args.includes('--mcp-config') || args[args.indexOf('--tools') + 1] !== '') process.exit(1);
      emit({ type: 'system', subtype: 'init' });
      if (text === '/compact wait-status' || text === '/rename wait-status') {
        const marker = join(${JSON.stringify(home)}, id + '.release');
        while (!existsSync(marker)) await new Promise(resolve => setTimeout(resolve, 10));
      }
      if (fork) {
        if (process.env.ANTHROPIC_BASE_URL !== 'http://127.0.0.1:0' || !text.startsWith('/rename ')) process.exit(1);
        let from = sourceFile;
        if (text === '/rename Source moved at startup') {
          const backup = join(${JSON.stringify(sessions)}, '..', 'moved');
          const moved = join(backup, sourceId + '.jsonl');
          mkdirSync(backup);
          renameSync(path(sourceId), moved);
          // The real CLI searches other projects for a UUID, but does not do so for a path.
          if (!isAbsolute(resume)) from = moved;
        }
        try {
          let bytes = readFileSync(from);
          if (args.includes('--resume-session-at')) {
            const point = args[args.indexOf('--resume-session-at') + 1];
            if (text === '/rename Ignored checkpoint') bytes = readFileSync(path(sourceId));
            const original = bytes.toString('utf8').trimEnd().split('\\n').map(JSON.parse);
            const index = original.findIndex(item => item.uuid === point);
            if (index < 0) process.exit(1);
            if (text !== '/rename Ignored checkpoint' && original.slice(index + 1).some(item => item.subtype === 'compact_boundary')) {
              process.exit(1);
            }
            const subset = text === '/rename Ignored checkpoint' ? original : original.slice(0, index + 1);
            bytes = subset.map(item => JSON.stringify({ ...item, sessionId: id })).join('\\n') + '\\n';
          }
          writeFileSync(path(id), bytes);
        }
        catch (error) { if (error.code !== 'ENOENT') throw error; process.exit(1); }
        if (text === '/rename Lost history fork') {
          emit({ type: 'system', subtype: 'session_writes_lost', error_code: 'EDQUOT',
            lost: ['transcript'], transcript_session_ids: [id] });
        } else if (text !== '/rename Missing title') {
          const title = text.slice('/rename '.length);
          const record = { type: 'custom-title', sessionId: title === 'Foreign title' ? sourceId : id, customTitle: title };
          const encoded = JSON.stringify(record) + '\\n';
          appendFileSync(path(id), title === 'Partial title' ? encoded.trimEnd() : encoded);
          if (title === 'Overwritten title') {
            appendFileSync(path(id), JSON.stringify({ ...record, customTitle: 'Different title' }) + '\\n');
          }
          if (title === 'Title at tail boundary') {
            const empty = JSON.stringify({ type: 'metadata', padding: '' }) + '\\n';
            const padding = 'a'.repeat(64 * 1024 - Buffer.byteLength(encoded + empty));
            appendFileSync(path(id), JSON.stringify({ type: 'metadata', padding }) + '\\n');
          }
        }
        emit({ type: 'result', subtype: 'success' });
      } else if (text === '/compact noop') {
        emit({ type: 'result', subtype: 'success', result: 'Not enough messages to compact' });
      } else if (text === '/compact wrong') {
        emit({ session_id: 'other-session', type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } });
        emit({ type: 'result', subtype: 'success' });
      } else {
        const uuid = text === '/compact stale-boundary' ? ${JSON.stringify(previousBoundary)} : randomUUID();
        if (text === '/compact lost-history') {
          emit({ type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC',
            lost: ['transcript'], transcript_session_ids: [id] });
        } else if (text !== '/compact stream-only' && text !== '/compact stale-boundary') {
          const base = { sessionId: id };
          appendFileSync(path(id), JSON.stringify({ ...base, type: 'system', subtype: 'compact_boundary', uuid,
            compactMetadata: { trigger: 'manual' } }) + '\\n');
          if (text !== '/compact boundary-only') {
            const parent = text === '/compact indirect-summary' ? randomUUID() : uuid;
            if (parent !== uuid) appendFileSync(path(id), JSON.stringify({ ...base, type: 'attachment', uuid: parent, parentUuid: uuid }) + '\\n');
            appendFileSync(path(id), JSON.stringify({ ...base, type: 'user', parentUuid: parent, isCompactSummary: true,
              message: { role: 'user', content: 'compacted conversation' } }) + '\\n');
          }
        }
        emit({ type: 'system', subtype: 'compact_boundary', uuid,
          compact_metadata: { trigger: 'manual', pre_tokens: 25, post_tokens: 10 } });
        if (text === '/compact late-disk-error') {
          emit({ type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC',
            lost: ['transcript'], transcript_session_ids: [id] });
        }
        if (['/compact saved-then-error', '/compact saved-then-exit', '/compact late-disk-error'].includes(text)) {
          if (text !== '/compact saved-then-exit') {
            emit({ type: 'assistant', error: 'server_error', message: { content: [{ type: 'text', text: 'PRIVATE_POST_SAVE_ERROR' }] } });
            emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['PRIVATE_POST_SAVE_ERROR'],
              modelUsage: { 'fixture-model': { contextWindow: 100 } } });
          }
          process.exitCode = 1;
          return;
        }
        const modelUsage = { 'fixture-model': { contextWindow: 100 } };
        if (text === '/compact ambiguous-window') modelUsage.fallback = { contextWindow: 200 };
        emit({ type: 'result', subtype: 'success', ...(text === '/compact missing-window' ? {} : { modelUsage }) });
      }
    });
  `, { mode: 0o700 });
  async function open(action, mode, expireQuestion = false, connectorIds, useInstructions = false, resumableTurn = false, clientTools = {}) {
    const key = randomBytes(32).toString('hex');
    const clock = join(home, 'question-clock.cjs');
    if (expireQuestion) await writeFile(clock, `
      const original = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => original(fn, [150_000, 360_000].includes(ms) ? 700 : ms, ...args);
    `);
    const child = spawn(process.execPath, [gateway], {
      env: { ...process.env, HOME: home, TMPDIR: home, CODE_WORKBENCH_REMOTE_CLAUDE_CONFIG_DIR: relativeConfig ? '.fixture-config' : config, ANTHROPIC_API_KEY: 'sk-ant-api03-' + 'fixture-only-not-a-real-credential', BRIDGE_QA_CLAUDE: cli,
        ...(expireQuestion ? { NODE_OPTIONS: '--require=' + clock } : {}),
        ...(rewindFixture === 'expired' ? { NODE_OPTIONS: '--require=' + rewindClock } : {}),
        ...(replaceDuringRead || shortTitleWrite || occupyForkDestination ? { NODE_OPTIONS: '--require=' +
          (replaceDuringRead ? replacementHook : shortTitleWrite ? shortWriteHook : occupyHook) } : {}),
        CLAUDE_DESKTOP_BRIDGE: JSON.stringify({ key, sessionId, action, mode, connectorIds, useInstructions, resumableTurn, ...clientTools, model: 'claude-sonnet-5-5', effort: 'medium' }) },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const done = once(child, 'close');
    t.after(async () => { child.kill('SIGTERM'); await done; });
    const lines = createInterface({ input: child.stdout });
    const line = await Promise.race([once(lines, 'line').then(([line]) => line), done.then(() => '')]);
    const ready = /^READY (\d+)$/.exec(line);
    assert.ok(ready, 'gateway did not start');
    async function request(path, input, token = key, method = 'POST', signal = AbortSignal.timeout(2500)) {
      return fetch('http://127.0.0.1:' + ready[1] + path, {
        method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
          ...(resumableTurn && path === '/v1/messages' && { 'x-bridge-exchange': randomUUID(), 'x-bridge-offset': '0' }) },
        body: JSON.stringify(input), signal,
      });
    }
    request.status = async () => (await request('/qa-status', undefined, key, 'GET')).json();
    request.closed = done;
    return request;
  }
  return { open, sourcePath, sessionId, sessions, previousBoundary, home };
}

test('SSH advertises only connector tools reported by the client and granted to the chat', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  const tools = [{ name: 'Read' }, ...['fixture', 'other'].map((server) => ({
    name: 'mcp__' + server + '__lookup', description: 'Look up a fixture.', input_schema: { type: 'object' },
  }))];
  for (const clientTools of [{}, { clientOS: 'windows' }]) {
    const request = await open(undefined, 'acceptEdits', false, ['fixture'], false, true, clientTools);
    const send = (content) => request('/v1/messages', { stream: true, model: 'claude-sonnet-5-5', tools, messages: [{ role: 'user', content }] });
    const first = await (await send('Use a connector fixture')).text();
    assert.doesNotMatch(first, /mcp__other__/);
    assert.match(first, /"name":"mcp__fixture__lookup"/);
    const id = first.match(/"id":"(toolu_[a-f0-9]+)"/)?.[1];
    assert.ok(id);
    const final = await (await send([{ type: 'tool_result', tool_use_id: id, content: 'Local tool returned this.' }])).text();
    assert.match(final, /Second chunk/);
  }
});

test('SSH gateway exposes Windows PowerShell only for a granted ordinary turn', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  const bash = { name: 'Bash', input_schema: { type: 'object', required: ['command'], properties: { command: { type: 'string' } } } };
  for (const [mode, fullWindowsAccess, expected] of [['acceptEdits', false, false], ['plan', true, false], ['acceptEdits', true, true]]) {
    const request = await open(undefined, mode, false, undefined, false, true, { clientOS: 'windows', fullWindowsAccess });
    const send = async (content) => (await request('/v1/messages', {
      stream: true, model: 'claude-sonnet-5-5', tools: [bash, ...planTools], messages: [{ role: 'user', content }],
    })).text();
    const first = await send('Windows shell fixture');
    assert.equal(first.includes('"name":"Bash"'), expected);
    if (!expected) { assert.match(first, /PowerShell unavailable/); continue; }
    assert.match(first, /Write-Output fixture/);
    const id = first.match(/"id":"(toolu_[a-f0-9]+)"/)?.[1];
    assert.ok(id);
    assert.match(await send([{ type: 'tool_result', tool_use_id: id, content: 'PowerShell returned fixture.' }]), /PowerShell returned fixture/);
  }
});

test('SSH native web search is server-side and requires a Full access turn', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  for (const [mode, config, expected] of [
    ['acceptEdits', { clientOS: 'windows', fullWindowsAccess: true }, true],
    ['acceptEdits', { fullMacAccess: true }, true],
    ['acceptEdits', { clientOS: 'windows' }, false],
    ['plan', { clientOS: 'windows', fullWindowsAccess: true }, false],
    ['acceptEdits', { fullWindowsAccess: true }, false],
  ]) {
    const request = await open(undefined, mode, false, undefined, false, true, config);
    const activity = await request('/turn-activity', undefined, undefined, 'GET');
    assert.equal(activity.status, 200);
    const phases = activity.text();
    const response = await request('/v1/messages', { model: 'claude-sonnet-5-5', stream: true, tools: planTools,
      messages: [{ role: 'user', content: expected ? 'Web search enabled' : 'Web search disabled' }] });
    const output = await response.text();
    assert.match(output, expected ? /Search finished/ : /Search unavailable/);
    assert.doesNotMatch(output, /PRIVATE_WEB_QUERY_FIXTURE|tool_use/);
    assert.equal(await phases, expected ? '03020' : '0');
  }
});

test('an expired question closes the SSH gateway even without a local tool result', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  const request = await open(undefined, 'plan', true);
  const response = await request('/v1/messages', { stream: true, model: 'claude-sonnet-5-5', tools: planTools,
    messages: [{ role: 'user', content: 'Ask then wait' }] });
  const output = await response.text();
  assert.match(output, /"name":"AskUserQuestion"/);
  assert.match(output, /message_stop/);
  const terminated = await Promise.race([
    request.closed.then(() => true),
    new Promise((resolve) => { setTimeout(() => resolve(false), 4000).unref(); }),
  ]);
  assert.equal(terminated, true, 'The gateway remains open after the question expired');
});

test('a live SSH turn waits beyond the old deadlines for a long Bash call and for the user', { skip, timeout: 9000 }, async (t) => {
  const { open } = await fixture(t);
  const bash = { name: 'Bash', input_schema: { type: 'object', required: ['command'],
    properties: { command: { type: 'string' }, timeout: { type: 'number', exclusiveMinimum: 1000, exclusiveMaximum: 28_800_000 } } } };
  for (const [mode, tools, task, name, reply, expected, clientTools] of [
    ['acceptEdits', [bash], 'Wait for the renderer', 'Bash', 'Rendered.', 'Rendering finished.'],
    ['plan', planTools, 'Answer after waiting', 'AskUserQuestion', 'Stable', 'Answer received.'],
    ['plan', planTools, 'Answer after waiting', 'AskUserQuestion', 'Stable', 'Answer received.', { clientOS: 'windows' }],
  ]) {
    const request = await open(undefined, mode, true, undefined, false, true, clientTools);
    const send = async (content) => (await request('/v1/messages', {
      stream: true, model: 'claude-sonnet-5-5', tools, messages: [{ role: 'user', content }],
    })).text();
    const initial = await send(task);
    assert.ok(initial.includes('"name":"' + name + '"'));
    if (name === 'Bash') assert.match(initial, /7200000/);
    const toolId = initial.match(/"id":"(toolu_[a-f0-9]+)"/)?.[1];
    assert.ok(toolId);
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal((await request.status()).finished, false);
    assert.ok((await send([{ type: 'tool_result', tool_use_id: toolId, content: reply }])).includes(expected));
  }
});

test('stopping SSH keeps a saved first turn resumable but does not start a late request', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath } = await fixture(t);
  await rm(sourcePath);
  const message = { stream: true, model: 'claude-sonnet-5-5', tools: planTools,
    messages: [{ role: 'user', content: 'Ask then wait' }] };
  const retired = await open(undefined, 'plan');
  assert.equal((await retired.status()).resumeAvailable, false);
  await (await retired('/qa-stop')).json();
  const late = await retired('/v1/messages', message);
  assert.equal(late.status, 409);
  await late.body.cancel();
  assert.equal((await retired.status()).started, false);

  const request = await open(undefined, 'plan');
  assert.equal((await request.status()).resumeAvailable, false);
  assert.match(await (await request('/v1/messages', message)).text(), /"name":"AskUserQuestion"/);
  await (await request('/qa-stop')).json();
  let status;
  for (let attempt = 0; attempt < 50; attempt++) {
    status = await request.status();
    if (status.finished) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.equal(status.finished, true);
  assert.equal(status.cancelled, true);
  assert.notEqual(status.succeeded, true);
  assert.equal(status.resumeAvailable, true);
  assert.equal(await readFile(sourcePath, 'utf8'), 'interrupted conversation\n');
});

test('SSH confirms only an authenticated admission of a valid prompt, not an init probe or a stopped turn', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  const request = await open();
  const unauthorized = await request('/turn-admission', undefined, randomBytes(32).toString('hex'), 'GET');
  assert.equal(unauthorized.status, 401);
  await unauthorized.body.cancel();
  const admission = request('/turn-admission', undefined, undefined, 'GET').then((reply) => reply.json());
  const probe = await request('/v1/messages', { model: 'claude-sonnet-5-5', messages: [] });
  assert.equal(probe.status, 200);
  await probe.body.cancel();
  const invalid = await request('/v1/messages', { messages: [{ role: 'user', content: 'No tool list' }] });
  assert.equal(invalid.status, 400);
  await invalid.body.cancel();
  assert.equal(await Promise.race([admission.then(() => 'admitted'), new Promise((resolve) => setTimeout(resolve, 100, 'waiting'))]), 'waiting');
  const response = await request('/v1/messages', { model: 'claude-sonnet-5-5', tools: [{ name: 'Read' }],
    messages: [{ role: 'user', content: 'Fixture failure: rate_limit' }] });
  assert.equal(response.status, 422);
  await response.body.cancel();
  assert.deepEqual(await admission, { accepted: true });
  assert.deepEqual(await (await request('/turn-admission', undefined, undefined, 'GET')).json(), { accepted: true });

  const retired = await open();
  const awaiting = retired('/turn-admission', undefined, undefined, 'GET').then((reply) => reply.json());
  await (await retired('/qa-stop')).json();
  assert.deepEqual(await awaiting, { accepted: false });
});

test('SSH streams only the live activity of this chat and closes it with the turn', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  const request = await open();
  const unauthenticated = await request('/turn-activity', undefined, randomBytes(32).toString('hex'), 'GET');
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.body.cancel();
  const activity = await request('/turn-activity', undefined, undefined, 'GET');
  assert.equal(activity.status, 200);
  const phases = activity.text();
  const result = request('/v1/messages', { model: 'claude-sonnet-5-5', tools: [{ name: 'Read' }],
    messages: [{ role: 'user', content: 'Exercise live automatic compaction' }] });
  const answer = await (await result).text();
  assert.match(answer, /Compaction finished/);
  assert.doesNotMatch(answer, /PRIVATE_(REASONING|COMPACTION)_FIXTURE/);
  assert.equal(await phases, '02010');
  const foreign = await open();
  const other = await foreign('/turn-activity', undefined, undefined, 'GET');
  const reply = await foreign('/v1/messages', { model: 'claude-sonnet-5-5', tools: [{ name: 'Read' }],
    messages: [{ role: 'user', content: 'Compaction in an unrelated chat' }] });
  assert.match(await reply.text(), /No compaction in this chat/);
  assert.equal(await other.text(), '0');
});

test('SSH planning streams text, rejects remote writes and still allows local reads', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  const request = await open(undefined, 'plan');
  const send = (content) => request('/v1/messages', { stream: true, model: 'claude-sonnet-5-5',
    tools: planTools, messages: [{ role: 'user', content }] });
  const response = await send('Send two chunks with a tool in between');
  assert.equal(response.status, 200);
  const first = await response.text();
  const blocks = first.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  const delta = blocks.find((item) => item.delta?.text === 'First chunk. ');
  const tool = blocks.find((item) => item.content_block?.name === 'Read');
  assert.equal(delta?.index, 0);
  assert.equal(tool?.index, 1);
  assert.ok(blocks.indexOf(delta) < blocks.indexOf(tool));
  assert.deepEqual(blocks.filter((item) => item.delta?.type === 'text_delta').map((item) => item.delta.text),
    ['First chunk. ', 'Recovered suffix.', '\n\nSDK-only text.']);
  assert.doesNotMatch(first, /Second chunk/);
  const final = await send([{ type: 'tool_result', tool_use_id: tool.content_block.id, content: 'Local tool returned this.' }]);
  assert.equal(final.status, 200);
  const output = await final.text();
  assert.match(output, /message_stop/);
  assert.doesNotMatch(output, /First chunk/);
  assert.equal(output.match(/Second chunk\./g)?.length, 1);
});

test('SSH keeps the reconciled text when a tool reply is requested as JSON', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  const request = await open(undefined, 'plan');
  const send = (content) => request('/v1/messages', { model: 'claude-sonnet-5-5',
    tools: planTools, messages: [{ role: 'user', content }] });
  const first = await (await send('Send two chunks with a tool in between')).json();
  assert.deepEqual(first.content[0], { type: 'text', text: 'First chunk. Recovered suffix.\n\nSDK-only text.' });
  const tool = first.content[1];
  assert.equal(tool.type, 'tool_use');
  assert.equal(tool.name, 'Read');
  const final = await (await send([{ type: 'tool_result', tool_use_id: tool.id, content: 'Local tool returned this.' }])).json();
  assert.deepEqual(final.content, [{ type: 'text', text: 'Second chunk.' }]);
});

test('SSH exposes native search options only for available Mac tools', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  const request = await open();
  const types = { pattern: 'string', glob: 'string', output_mode: 'string', '-i': 'boolean',
    context: 'number', head_limit: 'number', offset: 'integer', multiline: 'boolean', unrelated: 'string' };
  const tools = [{ name: 'Grep', input_schema: { type: 'object',
    properties: Object.fromEntries(Object.entries(types).map(([name, type]) => [name, { type,
      ...(name === 'output_mode' ? { enum: ['content'] } : {}),
    }])),
    required: ['pattern'], additionalProperties: false,
  } }];
  const send = (content) => request('/v1/messages', { stream: true, model: 'claude-sonnet-5-5',
    tools, messages: [{ role: 'user', content }] });
  const first = await (await send('Search with native filters')).text();
  const events = first.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  const call = events.find((event) => event.content_block?.name === 'Grep');
  assert.ok(call, 'the remote CLI rejected the advertised search tools/schema');
  const argumentsEvent = events.find((event) => event.index === call.index && event.delta?.type === 'input_json_delta');
  assert.deepEqual(JSON.parse(argumentsEvent.delta.partial_json), { pattern: 'fixture', glob: '*.ts',
    output_mode: 'content', '-i': true, context: 1, head_limit: 4, offset: 2, multiline: true });
  const last = await send([{ type: 'tool_result', tool_use_id: call.content_block.id, content: 'filtered search result' }]);
  assert.match(await last.text(), /Filtered search finished/);
});

test('SSH reads PDF pages only when the local tool supports page selection', { skip, timeout: 10000 }, async (t) => {
  const { open } = await fixture(t);
  for (const [supported, windows] of [[true, false], [false, false], [true, true]]) {
    const request = await open(undefined, undefined, false, undefined, false, false, windows ? { clientOS: 'windows' } : {});
    const tools = [{ name: 'Read', input_schema: { type: 'object',
      properties: { file_path: { type: 'string' }, unrelated: { type: 'boolean' },
        offset: { type: 'number' },
        ...(supported ? { pages: { type: 'string' }, allow_large: { type: 'boolean', enum: [false] } } : {}) },
      required: ['file_path'],
    } }];
    const send = (content) => request('/v1/messages', { stream: true, model: 'claude-sonnet-5-5',
      tools, messages: [{ role: 'user', content }] });
    const first = await (await send(windows ? 'Windows PDF pages' : supported ? 'Read selected PDF pages' : 'Older Mac Read')).text();
    if (!supported) {
      assert.match(first, /Read capability verified/);
      assert.doesNotMatch(first, /tool_use/);
      continue;
    }
    const readCall = (sse, expected) => {
      const events = sse.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
      const call = events.find((event) => event.content_block?.name === 'Read');
      assert.ok(call, 'the remote CLI did not receive a Read tool with page selection');
      const args = events.find((event) => event.index === call.index && event.delta?.type === 'input_json_delta');
      assert.deepEqual(JSON.parse(args.delta.partial_json), expected);
      return call.content_block.id;
    };
    let response = first;
    if (!windows) {
      const whole = readCall(first, { file_path: '/fixture.pdf' });
      response = await (await send([{ type: 'tool_result', tool_use_id: whole, content: [
        { type: 'text', text: 'Read a PDF.' },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQ=' } },
      ] }])).text();
    }
    const pages = readCall(response, { file_path: '/fixture.pdf', pages: '2-3' });
    const last = await send([{ type: 'tool_result', tool_use_id: pages, content: [
      { type: 'text', text: 'Extracted PDF pages.' },
      { type: 'image', source: { type: 'base64', media_type: windows ? 'image/png' : 'image/jpeg', data: windows ? 'iVBORw0KGgo=' : '/9j/2Q==' } },
    ] }]);
    assert.match(await last.text(), /Read capability verified/);
  }
});

test('SSH identifies native failures without forwarding private upstream details', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  for (const [kind, expected] of [['rate_limit', 'credits_required'], ['authentication_failed', 'authentication_failed'],
    ['model_not_found', 'model_not_found'], ['overflow', 'prompt_too_long'],
    ['autocompact_assistant', 'autocompact_thrashing'], ['autocompact_result', 'autocompact_thrashing'],
    ['invalid_request', 'unknown'], ['PRIVATE_FIXTURE_DIAGNOSTIC', 'unknown']]) {
    const request = await open();
    const payload = { stream: true, model: 'claude-sonnet-5-5', tools: [{ name: 'Read' }],
      messages: [{ role: 'user', content: 'Fixture failure: ' + kind }] };
    const response = await request('/v1/messages', payload);
    assert.equal(response.status, 422);
    assert.equal(response.headers.get('x-should-retry'), 'false');
    assert.doesNotMatch(await response.text(), /PRIVATE_FIXTURE_DIAGNOSTIC/);
    const status = await request.status();
    assert.notEqual(status.succeeded, true);
    assert.equal(status.upstreamError, expected);
    if (kind === 'rate_limit') {
      assert.deepEqual(Object.keys(status.subscriptionLimits).sort(), ['five_hour', 'seven_day']);
      const { observedAt, ...fiveHour } = status.subscriptionLimits.five_hour;
      assert.ok(Number.isSafeInteger(observedAt));
      assert.deepEqual(fiveHour, { utilization: 0.75, resetsAt: 1893456000, status: 'allowed_warning' });
      assert.equal(status.subscriptionLimits.seven_day.utilization, null);
      assert.equal(status.subscriptionLimits.seven_day.resetsAt, 1893542400);
    } else assert.equal(status.subscriptionLimits, undefined);
    if (expected === 'autocompact_thrashing') {
      assertCompactions(status.compactions, [{ trigger: 'auto', pre_tokens: 220000, post_tokens: 20000 }]);
    }
    assert.doesNotMatch(JSON.stringify(status), /PRIVATE_FIXTURE_DIAGNOSTIC/);
    const duplicate = await request('/v1/messages', payload);
    assert.equal(duplicate.status, 422);
    await duplicate.body.cancel();
    assert.equal((await request.status()).replays, 1);
  }
  const compact = await open('compact');
  const result = await (await compact('/session-action', { focus: 'fixture-rate' })).json();
  assert.equal(result.succeeded, false);
  assert.equal(result.upstreamError, 'credits_required');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FIXTURE_DIAGNOSTIC/);
  const overflow = await open('compact');
  const rejected = await (await overflow('/session-action', { focus: 'fixture-overflow' })).json();
  assert.equal(rejected.succeeded, false);
  assert.equal(rejected.upstreamError, 'prompt_too_long');
  assert.doesNotMatch(JSON.stringify(rejected), /PRIVATE_FIXTURE_DIAGNOSTIC/);
  for (const stream of [true, false]) {
    const request = await open();
    const payload = { stream, model: 'claude-sonnet-5-5', tools: [{ name: 'Read' }],
      messages: [{ role: 'user', content: 'Fixture failure: after_partial' }] };
    const reply = await request('/v1/messages', payload);
    assert.equal(reply.status, stream ? 200 : 422);
    assert.equal(reply.headers.get('x-should-retry'), 'false');
    const body = await reply.text();
    assert.doesNotMatch(body, /PRIVATE_FIXTURE_DIAGNOSTIC/);
    if (stream) {
      const events = body.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
      assert.equal(events.at(-1)?.type, 'error');
      assert.equal(events.filter((event) => event.type === 'error').length, 1);
      assert.ok(!events.some((event) => event.type === 'message_stop'));
      const text = events.filter((event) => event.type === 'content_block_delta' && event.delta?.type === 'text_delta')
        .map((event) => event.delta.text).join('');
      assert.equal(text, 'Unfinished visible reply.');
    } else {
      const error = JSON.parse(body);
      assert.equal(error.type, 'error');
      assert.equal(error.error?.type, 'invalid_request_error');
      assert.doesNotMatch(body, /Unfinished visible reply/);
    }
    const status = await request.status();
    assert.equal(status.upstreamError, 'server_error');
    assert.notEqual(status.succeeded, true);
    const duplicate = await request('/v1/messages', payload);
    assert.equal(duplicate.status, 422);
    await duplicate.body.cancel();
    assert.equal((await request.status()).replays, 1);
  }
});

test('SSH distinguishes an answered turn from lost history and does not publish an unsaved fork or compaction', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessions } = await fixture(t);
  for (const [text, error] of [['Finish after losing a transcript write', 'ENOSPC'], ['Only the settings write was lost', undefined],
    ['Another transcript was affected', undefined]]) {
    const request = await open();
    const response = await request('/v1/messages', { stream: true, model: 'claude-sonnet-5-5', tools: [{ name: 'Read' }],
      messages: [{ role: 'user', content: text }] });
    assert.match(await response.text(), /Completed answer/);
    const status = await request.status();
    assert.equal(status.historyWriteError, error);
    assert.doesNotMatch(JSON.stringify(status), /PRIVATE_FILESYSTEM_DETAILS/);
  }
  const original = await readFile(sourcePath);
  const compact = await open('compact');
  const compaction = await (await compact('/session-action', { focus: 'lost-history' })).json();
  assert.equal(compaction.historyWriteError, 'ENOSPC');
  assert.equal(compaction.succeeded, false);
  assert.equal(compaction.compactions, undefined);
  const destination = randomUUID();
  const fork = await open('fork');
  const branch = await (await fork('/session-action', { destination, title: 'Lost history fork' })).json();
  assert.equal(branch.historyWriteError, 'EDQUOT');
  assert.equal(branch.succeeded, false);
  assert.equal(branch.forkCleanupUnconfirmed, true);
  assert.deepEqual(await readFile(join(sessions, destination + '.jsonl')), original);
  assert.deepEqual(await readFile(sourcePath), original);
});

test('SSH passes an attached PDF as native document data, never as a fetched URL', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  const request = await open();
  const document = { type: 'document', title: 'fixture.pdf',
    source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from('%PDF-1.4\nselected bytes').toString('base64') } };
  const send = (block) => request('/v1/messages', { stream: true, model: 'claude-sonnet-5-5', tools: [{ name: 'Read' }],
    messages: [{ role: 'user', content: [block, { type: 'text', text: 'Read selected PDF' }] }] });
  for (const source of [{ type: 'url', url: 'https://example.invalid/file.pdf' }, { ...document.source, data: 'AA==' }]) {
    const response = await send({ ...document, source });
    assert.equal(response.status, 400);
    await response.body.cancel();
    assert.equal((await request.status()).started, false);
  }
  assert.match(await (await send(document)).text(), /Selected PDF received/);
});

test('SSH installs exactly one authenticated, bounded project prompt for a turn and omits it from forks', { skip, timeout: 8000 }, async (t) => {
  const { open } = await fixture(t);
  const request = await open(undefined, undefined, false, undefined, true);
  const input = { text: 'RULES_FIXTURE\n@../do-not-follow.md' };
  const unauthorized = await request('/project-instructions', input, randomBytes(32).toString('hex'));
  assert.equal(unauthorized.status, 401);
  await unauthorized.body.cancel();
  const invalid = await request('/project-instructions', { text: 'x'.repeat(65537) });
  assert.equal(invalid.status, 400);
  await invalid.body.cancel();
  assert.deepEqual(await (await request('/project-instructions', input)).json(), { installed: true });
  const replay = await request('/project-instructions', { text: 'changed without approval' });
  assert.equal(replay.status, 409);
  await replay.body.cancel();
  const response = await request('/v1/messages', { messages: [{ role: 'user', content: 'Check project rules' }], tools: [{ name: 'Read' }] });
  assert.match(await response.text(), /Project rules ready/);
  assert.doesNotMatch(JSON.stringify(await request.status()), /RULES_FIXTURE/);
  const fork = await open('fork', undefined, false, undefined, true);
  const rejected = await fork('/project-instructions', input);
  assert.equal(rejected.status, 409);
  await rejected.body.cancel();
});

test('SSH context inspection uses the resumed report, does not expose tool names, and leaves history unchanged', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath } = await fixture(t);
  const before = await readFile(sourcePath);
  const request = await open('context');
  const unavailable = await request('/v1/messages', { messages: [{ role: 'user', content: 'Not allowed here' }] });
  assert.equal(unavailable.status, 409);
  await unavailable.body.cancel();
  const response = await request('/session-action', { focus: 'Not sent to the CLI' });
  const status = await response.json();
  assert.equal(status.succeeded, true);
  assert.deepEqual(parseContextReport(status.report), {
    used: '1.5k', limit: '1m', percent: 0, categories: [
      { label: 'System prompt', tokens: '1.5k', percent: '0.1' },
      { label: 'Messages', tokens: '10', percent: '0.0' },
      { label: 'Free space', tokens: '965.5k', percent: '96.6' },
      { label: 'Autocompact buffer', tokens: '33k', percent: '3.3' },
    ],
  });
  assert.equal(parseContextReport('report currently unavailable'), null);
  assert.deepEqual(await readFile(sourcePath), before);
});

test('SSH renames the exact transcript by appending only one native title record', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessionId } = await fixture(t);
  const original = JSON.stringify({ type: 'user', sessionId, message: { role: 'user', content: 'Keep this conversation' } }) + '\n';
  await writeFile(sourcePath, original);
  const request = await open('rename', 'acceptEdits', false, [], true);
  const title = 'Review «точное имя»';
  for (const [invalidTitle, expected, token] of [[title, 401, 'f'.repeat(64)], ['Line\nBreak', 400], ['\u200B', 400]]) {
    const refusal = await request('/session-action', { title: invalidTitle }, token);
    assert.equal(refusal.status, expected);
    await refusal.body.cancel();
  }
  const instructions = await request('/project-instructions', { text: 'Not needed for a rename' });
  assert.notEqual(instructions.status, 200);
  await instructions.body.cancel();
  assert.equal(await readFile(sourcePath, 'utf8'), original);
  const rename = await request('/session-action', { title });
  assert.deepEqual(await rename.json(), { succeeded: true });
  const status = await request.status();
  assert.equal(status.succeeded, true);
  assert.equal(status.finished, true);
  assert.equal(status.started, false);
  const replay = await request('/session-action', { title: 'Do not replace' });
  assert.equal(replay.status, 409);
  await replay.body.cancel();
  const result = await readFile(sourcePath, 'utf8');
  assert.ok(result.startsWith(original));
  assert.deepEqual(result.slice(original.length).trimEnd().split('\n').map(JSON.parse),
    [{ type: 'custom-title', customTitle: title, sessionId }]);
});

test('SSH applies a custom title to a new session and leaves it alone on resume', { skip, timeout: 8000 }, async (t) => {
  const initialTitle = '--debug is a title, not a flag';
  const { open, sourcePath, sessionId } = await fixture(t, { initialTitle });
  await rm(sourcePath);
  const message = { model: 'claude-sonnet-5-5', tools: [{ name: 'Read' }],
    messages: [{ role: 'user', content: 'Check a new session name' }] };
  const start = await open();
  const unauthenticated = await start('/session-title', { title: initialTitle }, randomBytes(32).toString('hex'));
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.body.cancel();
  const installed = await start('/session-title', { title: initialTitle });
  assert.deepEqual(await installed.json(), { installed: true });
  const first = await start('/v1/messages', message);
  assert.equal(first.status, 200);
  await first.json();
  const transcript = await readFile(sourcePath, 'utf8');
  assert.deepEqual(JSON.parse(transcript), { type: 'custom-title', sessionId, customTitle: initialTitle });
  const resume = await open();
  const existing = await resume('/session-title', { title: 'Do not change existing title' });
  assert.equal(existing.status, 409);
  await existing.body.cancel();
  const second = await resume('/v1/messages', message);
  assert.equal(second.status, 200);
  await second.json();
  assert.equal(await readFile(sourcePath, 'utf8'), transcript);
});

test('SSH rename refuses a changed or incomplete transcript without creating or replacing it', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessionId, sessions } = await fixture(t);
  const request = await open('rename');
  const partial = '{"partial":';
  await writeFile(sourcePath, partial);
  const incomplete = await request('/session-action', { title: 'Do not write here' });
  assert.deepEqual(await incomplete.json(), { succeeded: false });
  assert.equal(await readFile(sourcePath, 'utf8'), partial);
  const next = await open('rename');
  const duplicateFolder = join(sessions, '..', 'duplicate');
  await mkdir(duplicateFolder);
  const duplicate = join(duplicateFolder, sessionId + '.jsonl');
  await writeFile(duplicate, 'different conversation\n');
  const conflict = await next('/session-action', { title: 'Do not write here' });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).reason, 'history_conflict');
  assert.equal(await readFile(duplicate, 'utf8'), 'different conversation\n');
  assert.equal(await readFile(sourcePath, 'utf8'), partial);
});

test('SSH rename never truncates an unverified tail after a short title write', { skip, timeout: 8000 }, async (t) => {
  for (const shortTitleWrite of [true, 'another-append']) {
    const { open, sourcePath } = await fixture(t, { shortTitleWrite });
    const before = await readFile(sourcePath, 'utf8');
    const request = await open('rename');
    const response = await request('/session-action', { title: 'Unconfirmed name' });
    assert.deepEqual(await response.json(), { succeeded: false, reason: 'title_tail_unverified' });
    assert.equal((await request.status()).reason, 'title_tail_unverified');
    assert.equal(await readFile(sourcePath, 'utf8'), before + '{"type":"' +
      (shortTitleWrite === 'another-append' ? 'another append\n' : ''));
  }
});

test('SSH context reports retain native over-limit totals and categories', () => {
  const overflow = [
    '## Context Usage',
    '**Tokens:** 751.7k / 200k (376%)',
    '**Over limit:** Context exceeds the 200k-token limit by 551.7k tokens — run /compact.',
    '### Estimated usage by category',
    '| Messages | 198.3k | 99.2% |',
  ].join('\n');
  assert.deepEqual(parseContextReport(overflow), {
    used: '751.7k', limit: '200k', percent: 376, overLimit: true, overBy: '551.7k',
    categories: [{ label: 'Messages', tokens: '198.3k', percent: '99.2' }],
  });
  const rounded = overflow.replace('751.7k', '200.1k').replace('376%', '100%').replace('551.7k', '100');
  assert.equal(parseContextReport(rounded).overLimit, true);
  assert.equal(parseContextReport(rounded).overBy, '100');
  assert.equal(parseContextReport(rounded.replace('by 100 tokens', 'by 1 token')).overBy, '1');
  assert.equal(parseContextReport(rounded.replace('200k-token', '500k-token')).overBy, undefined);
  assert.equal(parseContextReport(rounded.replace('by 100 tokens', 'by 0 tokens')).overLimit, undefined);
  assert.equal(parseContextReport(overflow.replace('by 551.7k tokens', 'by 0 tokens')).overLimit, true);
  assert.equal(parseContextReport(rounded.replace(/^\*\*Over limit:.*$/m, '**Over limit:** ')).overLimit, undefined);
});

test('SSH shows only automatic compactions with a durable, linked summary', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath } = await fixture(t);
  for (const [mode, confirmed] of [
    ['stream-only', false], ['boundary-only', false], ['unlinked', false], ['summary-first', false],
    ['linked', true], ['large-before', true], ['across-windows', true],
  ]) {
    const request = await open();
    const response = await request('/v1/messages', { model: 'claude-sonnet-5-5', tools: planTools,
      messages: [{ role: 'user', content: 'Fixture automatic compaction: ' + mode }] });
    const answer = await response.text();
    assert.match(answer, /The visible answer completed/);
    const status = await request.status();
    assertCompactions(status.compactions, confirmed ? [{ trigger: 'auto', pre_tokens: 220000, post_tokens: 20000 }] : undefined);
    assert.doesNotMatch(answer + JSON.stringify(status), /PRIVATE_COMPACT_SUMMARY/);
    if (confirmed) await rm(sourcePath); // Also exercise a new transcript created during a turn.
  }
});

test('SSH shows only the linked saved summary for the requested native compaction', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessionId } = await fixture(t);
  const boundary = randomUUID();
  const linkId = randomUUID();
  const another = randomUUID();
  const row = (value) => JSON.stringify({ sessionId, ...value }) + '\n';
  const original = [
    { type: 'system', subtype: 'compact_boundary', uuid: boundary, compactMetadata: { trigger: 'auto' } },
    { type: 'user', isCompactSummary: true, parentUuid: another,
      message: { role: 'user', content: 'Unlinked summary must not be used.' } },
    { type: 'attachment', uuid: linkId, parentUuid: boundary },
    { type: 'user', isCompactSummary: true, parentUuid: linkId,
      message: { role: 'user', content: '<analysis>Private analysis</analysis>\n<analysis>More private analysis</analysis>\n<summary>Verified summary</summary>' } },
  ].map(row).join('');
  await writeFile(sourcePath, original);
  const request = await open('compact-summary', 'plan', false, undefined, true);
  const denied = await request('/session-action', { boundary }, 'wrong-token');
  assert.equal(denied.status, 401);
  await denied.body.cancel();
  const response = await request('/session-action', { boundary });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { summary: 'Verified summary', truncated: false });
  assert.equal((await request.status()).started, false);
  assert.equal(await readFile(sourcePath, 'utf8'), original);
  const missing = await open('compact-summary');
  assert.deepEqual(await (await missing('/session-action', { boundary: another })).json(), { unavailable: true });

  const manual = original.replace('"trigger":"auto"', '"trigger":"manual"') +
    row({ type: 'user', isCompactSummary: true, parentUuid: boundary, message: { role: 'user', content: 'Direct summary' } });
  await writeFile(sourcePath, manual);
  const direct = await open('compact-summary');
  assert.deepEqual(await (await direct('/session-action', { boundary })).json(), { summary: 'Direct summary', truncated: false });

  for (const invalid of ['<summary>S1</summary><summary>S2</summary>', '<analysis><summary>Private</summary>']) {
    await writeFile(sourcePath, manual.replace('Direct summary', invalid));
    const refused = await open('compact-summary');
    assert.deepEqual(await (await refused('/session-action', { boundary })).json(), { unavailable: true });
  }
});

test('SSH plans compaction only before the next saved prompt on the active chain', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessionId } = await fixture(t);
  const user = (parentUuid, text) => ({ type: 'user', uuid: randomUUID(), parentUuid,
    message: { role: 'user', content: [{ type: 'text', text }] } });
  const reply = (parentUuid, text) => ({ type: 'assistant', uuid: randomUUID(), parentUuid,
    message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const tip = (leafUuid) => ({ type: 'last-prompt', leafUuid });
  const encode = (rows) => rows.map((row) => JSON.stringify({ ...row, sessionId }) + '\n').join('');
  const question = user(null, 'Первый запрос 🌱');
  const checkpoint = reply(question.uuid, 'Earlier reply');
  const abandoned = user(checkpoint.uuid, 'Do not preserve this branch');
  const abandonedReply = reply(abandoned.uuid, 'Abandoned reply');
  const restored = { type: 'system', subtype: 'local_command', uuid: randomUUID(), parentUuid: checkpoint.uuid };
  const later = user(restored.uuid, 'Keep this later request');
  const answer = reply(later.uuid, 'Keep this reply');
  const before = encode([question, checkpoint, tip(checkpoint.uuid), abandoned, abandonedReply, tip(abandonedReply.uuid),
    restored, tip(restored.uuid)]);
  const history = before + encode([later, answer, tip(answer.uuid)]);
  await writeFile(sourcePath, history);
  const plan = async (target) => {
    const request = await open('compact-prefix-plan');
    const response = await request('/session-action', { checkpoint: target });
    assert.equal(response.status, 200);
    assert.equal((await request.status()).started, false);
    return response.json();
  };
  assert.deepEqual(await plan(checkpoint.uuid), {
    prefixEnd: Buffer.byteLength(before), kept: [later.uuid, answer.uuid], visible: [later.uuid, answer.uuid],
  });
  assert.deepEqual(await plan(abandonedReply.uuid), { unavailable: true });
  assert.equal(await readFile(sourcePath, 'utf8'), history);
  const mid = reply(question.uuid, 'Not the final answer in this turn');
  const final = { ...checkpoint, parentUuid: mid.uuid };
  const cleanLater = { ...later, parentUuid: final.uuid };
  await writeFile(sourcePath, encode([question, mid, final, tip(final.uuid), cleanLater, answer, tip(answer.uuid)]));
  assert.deepEqual(await plan(mid.uuid), { unavailable: true });
  assert.ok((await plan(final.uuid)).prefixEnd);
  await writeFile(sourcePath, history + encode([user(answer.uuid, 'Unfinished native turn')]));
  assert.deepEqual(await plan(checkpoint.uuid), { unavailable: true });
});

test('SSH compaction requires a new native boundary and summary saved for that chat', { skip, timeout: 20_000 }, async (t) => {
  const { open, sourcePath, sessionId, previousBoundary } = await fixture(t);
  const past = [
    { type: 'system', subtype: 'compact_boundary', uuid: previousBoundary, sessionId, compactMetadata: { trigger: 'manual' } },
    { type: 'user', parentUuid: previousBoundary, sessionId, isCompactSummary: true, message: { role: 'user', content: 'old review' } },
  ];
  await writeFile(sourcePath, past.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  for (const focus of ['noop', 'wrong', 'stream-only', 'boundary-only', 'indirect-summary', 'stale-boundary',
    'ambiguous-window', 'missing-window', 'saved-then-error', 'saved-then-exit', 'late-disk-error', 'review']) {
    const request = await open('compact');
    const response = await request('/session-action', { focus });
    assert.equal(response.status, 200);
    const result = await response.json();
    const { succeeded, compactions, reason, historyWriteError, context, contextEstimate } = result;
    const confirmed = ['ambiguous-window', 'missing-window', 'saved-then-error', 'saved-then-exit', 'review'].includes(focus);
    if (confirmed) assertCompactions(compactions, [{ trigger: 'manual', pre_tokens: 25, post_tokens: 10 }]);
    else assert.equal(compactions, undefined);
    assert.equal(succeeded, confirmed);
    const hasEstimate = ['review', 'saved-then-error'].includes(focus);
    assert.equal(contextEstimate, hasEstimate ? true : undefined);
    if (hasEstimate) assert.equal(context, 10);
    if (['ambiguous-window', 'missing-window'].includes(focus)) assert.equal(context, null);
    assert.equal(reason, focus === 'noop' ? 'too_short' : undefined);
    assert.equal(historyWriteError, focus === 'late-disk-error' ? 'ENOSPC'
      : ['stream-only', 'boundary-only', 'indirect-summary', 'stale-boundary'].includes(focus) ? 'unverified_compaction' : undefined);
    if (confirmed) assert.equal(result.upstreamError, undefined);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_POST_SAVE_ERROR/);
    const terminal = await request.status();
    assert.equal(terminal.finished, true);
    assert.equal(terminal.succeeded, succeeded);
    assert.equal(terminal.reason, reason);
    assert.equal(terminal.historyWriteError, historyWriteError);
    assert.deepEqual(terminal.compactions, compactions);
    const replay = await request('/session-action', { focus });
    assert.equal(replay.status, 409);
    await replay.body.cancel();
  }
  assert.match(await readFile(sourcePath, 'utf8'), /compacted conversation/);
});

test('SSH keeps admitted history actions on the live tunnel if their POST response disconnects', { skip, timeout: 8000 }, async (t) => {
  const { open, home, sessionId, sourcePath, sessions } = await fixture(t);
  const waitPath = '/qa-status?wait=session-action';
  for (const action of ['compact', 'fork', 'stop']) {
    const fork = action === 'fork';
    const request = await open(fork ? 'fork' : 'compact');
    const before = await readFile(sourcePath, 'utf8');
    const destination = randomUUID();
    const input = fork ? { destination, title: 'wait-status' } : { focus: 'wait-status' };
    assert.equal((await request(waitPath, undefined, undefined, 'GET').then((response) => response.json())).finished, false);
    const unauthorized = await request(waitPath, undefined, randomBytes(32).toString('hex'), 'GET');
    assert.equal(unauthorized.status, 401);
    await unauthorized.body.cancel();

    const controller = new AbortController();
    const dropped = assert.rejects(request('/session-action', input, undefined, 'POST', controller.signal), { name: 'AbortError' });
    try {
      const deadline = Date.now() + 1200;
      while (!(await request.status()).started) {
        assert.ok(Date.now() < deadline, 'Native worker did not start');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally { controller.abort(); }
    await dropped;
    const waiting = await request(waitPath, undefined, undefined, 'GET');
    assert.equal(waiting.status, 200);
    assert.equal((await request.status()).finished, false, 'Headers are sent while the native worker is still running');
    const duplicateWait = await request(waitPath, undefined, undefined, 'GET');
    assert.equal(duplicateWait.status, 409);
    await duplicateWait.body.cancel();
    if (action === 'stop') {
      const stop = await request('/qa-stop');
      assert.equal(stop.status, 200);
      await stop.body.cancel();
    } else await writeFile(join(home, (fork ? destination : sessionId) + '.release'), '');
    const status = await waiting.json();
    assert.equal(status.finished, true);
    assert.equal(status.succeeded, action !== 'stop');
    if (fork) {
      const copy = await readFile(join(sessions, destination + '.jsonl'), 'utf8');
      assert.equal(copy, before + JSON.stringify({ type: 'custom-title', sessionId: destination, customTitle: 'wait-status' }) + '\n');
    }
    if (action === 'compact') {
      assert.equal(status.compactions.length, 1);
      assert.match(await readFile(sourcePath, 'utf8'), /compacted conversation/);
      await rm(join(home, sessionId + '.release'));
    } else assert.equal(await readFile(sourcePath, 'utf8'), before);
    const replay = await request('/session-action', input);
    assert.equal(replay.status, 409);
    await replay.body.cancel();
  }
});

test('SSH resumes hashed history using the CLI working directory for a relative config', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath } = await fixture(t, { longPath: true, relativeConfig: true });
  const request = await open('compact');
  assert.equal((await request.status()).resumeAvailable, true);
  const response = await request('/session-action', { focus: 'review' });
  assert.equal((await response.json()).succeeded, true);
  assert.match(await readFile(sourcePath, 'utf8'), /compacted conversation/);
});

test('SSH does not confirm a compaction if the transcript was replaced during persistence verification', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath } = await fixture(t, { replaceDuringRead: true });
  const request = await open('compact');
  const response = await request('/session-action', { focus: 'review' });
  const result = await response.json();
  assert.equal(result.succeeded, false);
  assert.equal(result.historyWriteError, 'unverified_compaction');
  assert.equal(result.compactions, undefined);
  assert.equal(await readFile(sourcePath, 'utf8'), 'replacement transcript\n');
  assert.match(await readFile(sourcePath + '.old', 'utf8'), /compacted conversation/);
});

test('SSH fork refuses unauthorized, invalid and existing destinations, then makes an independent copy', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessionId, sessions } = await fixture(t);
  const request = await open('fork');
  const destination = randomUUID();
  const existing = randomUUID();
  const linked = randomUUID();
  const target = join(sessions, 'unowned-target');
  await writeFile(join(sessions, existing + '.jsonl'), 'other conversation\n');
  await symlink(target, join(sessions, linked + '.jsonl'));
  const source = await readFile(sourcePath);
  for (const [input, status, token] of [
    [{ title: 'Fork', destination }, 401, 'invalid'],
    [{ title: 'Fork', destination: sessionId }, 400],
    [{ title: 'Fork', destination: existing }, 400],
    [{ title: 'Fork', destination: linked }, 400],
    [{ title: 'Fork\n/compact', destination }, 400],
  ]) {
    const response = await request('/session-action', input, token);
    assert.equal(response.status, status);
    await response.body.cancel();
  }
  const response = await request('/session-action', { title: 'Fork', destination });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).succeeded, true);
  const branch = join(sessions, destination + '.jsonl');
  assert.equal(await readFile(branch, 'utf8'), source.toString() +
    JSON.stringify({ type: 'custom-title', sessionId: destination, customTitle: 'Fork' }) + '\n');
  const terminal = await request.status();
  assert.equal(terminal.finished, true);
  assert.equal(terminal.succeeded, true);
  assert.deepEqual(await readFile(sourcePath), source);
  assert.equal(await readFile(join(sessions, existing + '.jsonl'), 'utf8'), 'other conversation\n');
  const rolledBack = await request('/session-rollback', { destination: sessionId });
  assert.equal(rolledBack.status, 200);
  assert.equal((await rolledBack.json()).rolledBack, true);
  await assert.rejects(readFile(branch), { code: 'ENOENT' });
  assert.deepEqual(await readFile(sourcePath), source);
  assert.equal(await readFile(join(sessions, existing + '.jsonl'), 'utf8'), 'other conversation\n');
  await assert.rejects(readFile(target), { code: 'ENOENT' });
});

test('SSH reports a fork point only for a saved assistant message', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath } = await fixture(t);
  for (const [content, saved] of [['Save a checkpoint', true], ['Only emit a checkpoint', false]]) {
    const request = await open();
    const response = await request('/v1/messages', { model: 'claude-sonnet-5-5', tools: [{ name: 'Read' }],
      messages: [{ role: 'user', content }] });
    assert.equal(response.status, 200);
    await response.json();
    const status = await request.status();
    if (saved) {
      const row = JSON.parse((await readFile(sourcePath, 'utf8')).trimEnd().split('\n').at(-1));
      assert.equal(status.forkPoint, row.uuid);
    } else assert.equal(status.forkPoint, undefined);
  }
});

test('SSH forks an exact checkpoint before a later compaction without changing the source', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessionId, sessions } = await fixture(t);
  const point = randomUUID();
  const after = randomUUID();
  const anchor = JSON.stringify({ type: 'assistant', sessionId, uuid: point,
    message: { content: [{ type: 'text', text: 'Keep this answer' }] } }) + '\n';
  const padding = JSON.stringify({ type: 'metadata', padding: '' }) + '\n';
  const offset = (64 * 1024) - Buffer.byteLength(padding) - anchor.indexOf(point) - 6;
  const original = JSON.stringify({ type: 'metadata', padding: 'x'.repeat(offset) }) + '\n' + anchor +
    JSON.stringify({ type: 'user', sessionId, uuid: after, message: { role: 'user', content: 'Do not copy this later user message' } }) + '\n';
  await writeFile(sourcePath, original);
  const compact = await open('compact');
  const compressed = await compact('/session-action', { focus: 'keep later conversation' });
  assert.equal((await compressed.json()).succeeded, true);
  const compacted = await readFile(sourcePath, 'utf8');
  assert.ok(compacted.startsWith(original));
  assert.match(compacted, /"subtype":"compact_boundary"/);
  assert.match(compacted, /compacted conversation/);
  const first = await open('fork');
  const destination = randomUUID();
  const invalid = await first('/session-action', { title: 'Exact checkpoint', destination, checkpoint: '--not-a-uuid' });
  assert.equal(invalid.status, 400);
  await invalid.body.cancel();
  const saved = await first('/session-action', { title: 'Exact checkpoint', destination, checkpoint: point });
  assert.equal((await saved.json()).succeeded, true);
  const bytes = await readFile(join(sessions, destination + '.jsonl'), 'utf8');
  assert.match(bytes, /Keep this answer/);
  assert.doesNotMatch(bytes, /Do not copy|compact_boundary|compacted conversation/);
  const ignored = await open('fork');
  const wrong = await ignored('/session-action', { title: 'Ignored checkpoint', destination: randomUUID(), checkpoint: point });
  assert.equal((await wrong.json()).succeeded, false);
  assert.equal((await ignored.status()).succeeded, false);
  const missing = await open('fork');
  const missed = await missing('/session-action', { title: 'Missing checkpoint', destination: randomUUID(), checkpoint: randomUUID() });
  assert.deepEqual(await missed.json(), { succeeded: false, reason: 'checkpoint_unavailable' });
  assert.equal((await missing.status()).started, false);
  assert.equal(await readFile(sourcePath, 'utf8'), compacted);
});

test('SSH refuses to publish a rewind if its native continuation is missing, stale or expired', { skip, timeout: 8000 }, async (t) => {
  for (const rewindFixture of ['output-only', 'source-changed', 'expired']) {
    const { open, sourcePath, sessionId, home } = await fixture(t, { rewindFixture });
    const checkpoint = randomUUID();
    const before = [
      { type: 'assistant', uuid: checkpoint, parentUuid: null },
      { type: 'last-prompt', leafUuid: checkpoint },
    ].map((row) => JSON.stringify({ ...row, sessionId }) + '\n').join('');
    await writeFile(sourcePath, before);
    const request = await open('rewind', 'plan', false, undefined, true);
    const response = await request('/session-action', { checkpoint });
    assert.equal(response.status, 200);
    const prepared = await response.json();
    if (rewindFixture === 'output-only') {
      assert.equal(prepared.succeeded, false);
      assert.equal(prepared.reason, 'unverified_rewind');
    } else {
      assert.equal(prepared.preparedRewind.checkpoint, checkpoint);
      if (rewindFixture === 'expired') await writeFile(join(home, 'rewind-expired'), '');
      const commit = await request('/session-rewind-commit', { id: prepared.preparedRewind.id });
      assert.equal(commit.status, 200);
      const reason = rewindFixture === 'expired' ? 'rewind_expired' : 'history_changed';
      assert.deepEqual(await commit.json(), { succeeded: false, reason });
      assert.equal((await request.status()).reason, reason);
    }
    assert.equal((await request.status()).finished, true);
    assert.equal(await readFile(sourcePath, 'utf8'), before + (rewindFixture === 'source-changed'
      ? JSON.stringify({ type: 'concurrent-write', sessionId }) + '\n' : ''));
  }
});

test('SSH does not launch a point fork when another writer claims its destination during preparation', { skip, timeout: 8000 }, async (t) => {
  const { open, home, sourcePath, sessionId, sessions } = await fixture(t, { occupyForkDestination: true });
  const checkpoint = randomUUID();
  const destination = randomUUID();
  const original = JSON.stringify({ type: 'assistant', sessionId, uuid: checkpoint, message: { content: [] } }) + '\n';
  await writeFile(sourcePath, original);
  await writeFile(join(home, 'fork-destination'), destination);
  const request = await open('fork');
  const action = await request('/session-action', { title: 'Source stays independent', destination, checkpoint });
  assert.deepEqual(await action.json(), { succeeded: false, reason: 'destination_conflict' });
  assert.equal((await request.status()).started, false);
  assert.equal(await readFile(sourcePath, 'utf8'), original);
  assert.equal(await readFile(join(sessions, destination + '.jsonl'), 'utf8'), 'Other owner\n');
});

test('SSH does not publish or roll back a fork without its complete, current title', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessions } = await fixture(t);
  const source = await readFile(sourcePath, 'utf8');
  for (const title of ['Missing title', 'Partial title', 'Foreign title', 'Overwritten title']) {
    const request = await open('fork');
    const destination = randomUUID();
    const response = await request('/session-action', { title, destination });
    const result = await response.json();
    assert.equal(result.succeeded, false, title);
    assert.equal(result.forkCleanupUnconfirmed, true, title);
    const status = await request.status();
    assert.equal(status.finished, true);
    assert.equal(status.succeeded, false);
    const rollback = await request('/session-rollback', {});
    assert.equal(rollback.status, 409);
    await rollback.body.cancel();
    assert.ok((await readFile(join(sessions, destination + '.jsonl'), 'utf8')).startsWith(source));
    assert.equal(await readFile(sourcePath, 'utf8'), source);
  }
});

test('SSH confirms a fork title at the end of a long destination transcript', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath } = await fixture(t);
  const history = JSON.stringify({ type: 'user', message: 'a'.repeat(128 * 1024) }) + '\n';
  await writeFile(sourcePath, history);
  for (const title of ['Large fork', 'Title at tail boundary']) {
    const request = await open('fork');
    const response = await request('/session-action', { title, destination: randomUUID() });
    assert.equal((await response.json()).succeeded, true, title);
  }
  assert.equal(await readFile(sourcePath, 'utf8'), history);
});

test('SSH rejects conflicting source history instead of resuming a different copy', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessionId, sessions } = await fixture(t);
  const duplicateFolder = join(sessions, '..', 'duplicate');
  const duplicate = join(duplicateFolder, sessionId + '.jsonl');
  const source = await readFile(sourcePath);
  // Probe while the source is unique; also check again when admitting the action.
  const first = await open('compact');
  assert.equal((await first.status()).resumeAvailable, true);
  await mkdir(duplicateFolder);
  await writeFile(duplicate, 'different conversation\n');
  const late = await first('/session-action', { focus: 'review' });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).reason, 'history_conflict');
  const request = await open('fork');
  const status = await request.status();
  assert.equal(status.resumeAvailable, false);
  assert.equal(status.historyConflict, true);
  const response = await request('/session-action', { title: 'Fork', destination: randomUUID() });
  assert.equal(response.status, 409);
  await response.body.cancel();
  assert.equal((await request.status()).started, false);
  assert.deepEqual(await readFile(sourcePath), source);
  assert.equal(await readFile(duplicate, 'utf8'), 'different conversation\n');
  await rename(sourcePath, sourcePath + '.bak');
  const wrongProject = await open('context');
  assert.equal((await wrongProject.status()).historyConflict, true);
  assert.equal((await wrongProject.status()).resumeAvailable, false);
  assert.equal(await readFile(duplicate, 'utf8'), 'different conversation\n');
  await rename(duplicate, duplicate + '.bak');
  const missing = await wrongProject('/session-action', {});
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).reason, 'history_missing');
});

test('SSH neither reconfirms nor rolls back a fork transcript that was replaced or changed', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessions } = await fixture(t);
  const source = await readFile(sourcePath);
  for (const replace of [true, false]) {
    const request = await open('fork');
    const destination = randomUUID();
    const response = await request('/session-action', { title: 'Fork', destination });
    assert.equal((await response.json()).succeeded, true);
    const branch = join(sessions, destination + '.jsonl');
    if (replace) await rename(branch, branch + '.old');
    await writeFile(branch, 'changed after the fork was made\n');
    const terminal = await request.status();
    assert.equal(terminal.finished, true);
    assert.equal(terminal.succeeded, false);
    assert.equal(terminal.forkCleanupUnconfirmed, true);
    const rollback = await request('/session-rollback', {});
    assert.equal(rollback.status, 409);
    await rollback.body.cancel();
    assert.equal(await readFile(branch, 'utf8'), 'changed after the fork was made\n');
  }
  assert.deepEqual(await readFile(sourcePath), source);
});

test('SSH does not fork a transcript moved to another project after the preflight check', { skip, timeout: 8000 }, async (t) => {
  const { open, sourcePath, sessionId, sessions } = await fixture(t);
  const original = await readFile(sourcePath);
  const request = await open('fork');
  assert.equal((await request.status()).resumeAvailable, true);
  const destination = randomUUID();
  const response = await request('/session-action', { title: 'Source moved at startup', destination });
  assert.equal((await response.json()).succeeded, false);
  assert.equal((await request.status()).started, true);
  await assert.rejects(readFile(join(sessions, destination + '.jsonl')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(join(sessions, '..', 'moved', sessionId + '.jsonl')), original);
});
