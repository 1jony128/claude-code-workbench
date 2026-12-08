import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, link, realpath, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { executeWindowsSshFileTool, startWindowsSshTurn } from '../windows-ssh-turn.mjs';
import { sshDirectoryIdentity, validWindowsSshRoot } from '../cli.mjs';

test('Windows PowerShell host paths cannot introduce project-relative module lookups', async () => {
  const { windowsPowerShellHostPath } = await import('../windows-process-job.mjs');
  const cwd = String.raw`C:\Temp\Worker`;
  const workspace = String.raw`C:\Work\Project`;
  const roots = [cwd, workspace];
  const networkAlias = String.raw`C:\Aliases\Network`;
  const alias = String.raw`C:\Aliases\Modules`;
  const absent = alias + String.raw`\Uninstalled`;
  const canonical = (path) => {
    if (path === absent) throw Object.assign(new Error('Missing fixture directory'), { code: 'ENOENT' });
    if (path === networkAlias) return String.raw`\\host\share`;
    return path === alias ? workspace + String.raw`\Modules` : path;
  };
  for (const path of ['modules', String.raw`C:modules`, String.raw`\\host\share`,
    cwd, workspace, workspace + String.raw`\Modules`, alias, absent, networkAlias,
    workspace + String.raw`\..\Project\Cache`]) {
    assert.equal(windowsPowerShellHostPath(path, roots, canonical), false, path);
  }
  assert.equal(windowsPowerShellHostPath(String.raw`C:\Program Files\PowerShell\Modules`, roots, canonical), true);
  assert.equal(windowsPowerShellHostPath(String.raw`D:\Cache\ModuleAnalysisCache`, roots, canonical), true);
});

test('Windows project roots accept local drive paths, not drive roots, UNC paths or device paths', () => {
  assert.equal(validWindowsSshRoot(String.raw`C:\Users\Friend\Local Project`), true);
  for (const path of ['C:\\', String.raw`\\server\share`, String.raw`\\?\C:\Users`, 'C:relative', String.raw`C:\project:stream`]) {
    assert.equal(validWindowsSshRoot(path), false, path);
  }
});

test('Windows SSH file tools modify only ordinary files inside the selected project', async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'claudo-ssh-file-test-')));
  try {
    const cwd = join(parent, 'project');
    await mkdir(cwd);
    const outer = join(parent, 'outside.txt');
    const original = join(cwd, 'doc.txt');
    await writeFile(outer, 'outside');
    await writeFile(original, 'before\n');
    const signal = new AbortController().signal;
    const run = (name, args, mode = 'acceptEdits') => executeWindowsSshFileTool({ cwd, sshMode: mode }, name, args, signal);
    const input = (file_path) => ({ file_path, content: 'changed\n' });
    assert.equal(await run('Read', { file_path: original }), 'before\n');
    await run('Edit', { file_path: original, old_string: 'before', new_string: 'after' });
    assert.equal(await readFile(original, 'utf8'), 'after\n');
    await run('Write', input('new.txt'));
    assert.equal(await readFile(join(cwd, 'new.txt'), 'utf8'), 'changed\n');
    await assert.rejects(run('Write', input(outer)));
    await assert.rejects(run('Write', input('doc.txt:alt')));
    await assert.rejects(run('Write', input('CON.txt')));
    await assert.rejects(run('Write', input(join('.claude', 'settings.json'))));
    await assert.rejects(run('Write', input(original), 'plan'));
    await assert.rejects(run('Bash', { command: 'echo failure' }));
    await link(outer, join(cwd, 'hard.txt'));
    await assert.rejects(run('Read', { file_path: 'hard.txt' }));
    if (process.platform !== 'win32') {
      await symlink(outer, join(cwd, 'symlink.txt'));
      await assert.rejects(run('Write', input('symlink.txt')));
    }
    assert.equal(await readFile(outer, 'utf8'), 'outside');
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test('Windows SSH publishes an incremental UTF-8 reply before completion', { timeout: 5000 }, async () => {
  const frame = (type, body = {}) => 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...body }) + '\n\n';
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const listener = createServer(async (req, res) => {
    let input = '';
    for await (const chunk of req) input += chunk;
    if (JSON.parse(input).stream !== true) { res.writeHead(400).end(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame('message_start') + frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }));
    const bytes = Buffer.from(frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Привет' } }));
    const boundary = bytes.indexOf(Buffer.from('П')) + 1;
    res.write(bytes.subarray(0, boundary));
    res.write(bytes.subarray(boundary));
    await gate;
    res.end(frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '!' } }) +
      frame('content_block_stop', { index: 0 }) + frame('message_delta', { delta: { stop_reason: 'end_turn' } }) + frame('message_stop'));
  }).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const events = [];
  let acknowledge, complete, result;
  const first = new Promise((resolve) => { acknowledge = resolve; });
  const done = new Promise((resolve) => { complete = resolve; });
  const turn = startWindowsSshTurn({
    session: { model: 'fixture', sshMode: 'plan', sideOf: 'fixture' }, gateway: 'http://127.0.0.1:' + listener.address().port,
    key: 'fixture', content: [{ type: 'text', text: 'test' }],
    onEvent(event) { events.push(event); if (event.type === 'stream_event') acknowledge(event.event.delta.text); },
    onClose(value) { result = value; acknowledge(undefined); complete(); },
  });
  try {
    assert.equal(await first, 'Привет');
    assert.equal(result, undefined);
    release();
    await done;
    assert.equal(result.result, true);
    assert.deepEqual(events.filter(({ type }) => type === 'assistant').map((event) => event.message.content[0].text), ['Привет!']);
  } finally { release(); turn.stop(); listener.closeAllConnections(); listener.close(); }
});

function twoPagePdf() {
  const contents = (rgb) => {
    const stream = rgb + ' rg 0 0 96 96 re f\n';
    return '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream';
  };
  const page = (content) => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 96 96] /Resources << >> /Contents ' + content + ' 0 R >>';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    page(5), page(6), contents('1 0 0'), contents('0 0 1'),
  ];
  let document = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    offsets.push(String(document.length).padStart(10, '0') + ' 00000 n \n');
    document += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  return document + 'xref\n0 ' + offsets.length + '\n' + offsets.join('') +
    'trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + document.length + '\n%%EOF\n';
}

test('Windows SSH PDF Read refuses ambiguous ranges and never widens the project grant', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claudo-ssh-pdf-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const cwd = join(root, 'project');
  await mkdir(cwd);
  await writeFile(join(cwd, 'pages.pdf'), twoPagePdf());
  await writeFile(join(cwd, 'corrupt.pdf'), 'plain text');
  await writeFile(join(root, 'outside.pdf'), twoPagePdf());
  const run = (input, canRead = () => true) =>
    executeWindowsSshFileTool({ cwd, sshMode: 'plan' }, 'Read', input, AbortSignal.timeout(3000), canRead);
  for (const pages of [undefined, '0', '1-', '2-1', '1-21', '1,2', '1\n']) {
    await assert.rejects(run({ file_path: 'pages.pdf', pages }), /Specify one PDF page/);
  }
  await assert.rejects(run({ file_path: 'pages.pdf', pages: '1', limit: 3 }), /Use pages, not text line options/);
  await assert.rejects(run({ file_path: 'corrupt.pdf', pages: '1' }), /do not match a PDF/);
  await assert.rejects(run({ file_path: '../outside.pdf', pages: '1' }));
  await assert.rejects(run({ file_path: 'pages.pdf', pages: '1' }, () => false));
});

test('native Windows SSH renders only the requested pages from the approved PDF', {
  skip: process.platform !== 'win32', timeout: 80000,
}, async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'claudo-ssh-pdf-render-')));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const file_path = 'Цвета.pdf';
  await writeFile(join(cwd, file_path), twoPagePdf());
  const run = (pages) => executeWindowsSshFileTool({ cwd, sshMode: 'plan' }, 'Read', { file_path, pages }, AbortSignal.timeout(30000));
  const [first, second, both] = await Promise.all(['1', '2', '1-2'].map(run));
  assert.equal(first.blocks.length, 2);
  assert.equal(second.blocks.length, 2);
  assert.match(second.blocks[0].text, /^Page 2 .*Цвета\.pdf$/u);
  assert.equal(second.blocks[1].source.media_type, 'image/png');
  assert.notEqual(first.blocks[1].source.data, second.blocks[1].source.data);
  assert.deepEqual(both.blocks, [...first.blocks, ...second.blocks]);
  await assert.rejects(run('3'), /exceeds the document’s page count/);
});

test('Windows SSH searches and edits a granted extra folder without following links', { timeout: 6000 }, async () => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'claudo-ssh-search-')));
  const cwd = join(tmp, 'project');
  const extra = join(tmp, 'extra');
  const stray = join(tmp, 'stray.txt');
  try {
    await mkdir(cwd);
    await mkdir(extra);
    await mkdir(join(extra, 'nested'));
    await writeFile(join(cwd, 'home.txt'), 'primary\n');
    const target = join(extra, 'nested', 'notes.txt');
    await writeFile(target, 'hi\nHello 27\n');
    await writeFile(stray, 'Hello 33\n');
    await link(stray, join(extra, 'hard.txt'));
    if (process.platform !== 'win32') await symlink(stray, join(extra, 'symlink.txt'));
    const session = { cwd, sshMode: 'acceptEdits', sshScopes: { [extra]: sshDirectoryIdentity(extra) } };
    const signal = new AbortController().signal;
    let granted = true;
    const run = (name, input) => executeWindowsSshFileTool(session, name, input, signal, () => granted);
    assert.match(await run('Glob', { pattern: '**/*.txt' }), /home\.txt/);
    assert.match(await run('Glob', { path: extra, pattern: '**/*.txt' }), /notes\.txt/);
    const found = await run('Grep', { path: extra, pattern: 'hello [0-9]+', '-i': true, output_mode: 'content' });
    assert.match(found, /notes\.txt:2:Hello 27/);
    assert.doesNotMatch(found, /hard|symlink|Hello 33/);
    await assert.rejects(run('Grep', { path: tmp, pattern: 'Hello' }));
    await run('Edit', { file_path: target, old_string: '27', new_string: '42' });
    assert.equal(await readFile(target, 'utf8'), 'hi\nHello 42\n');
    const binary = join(cwd, 'binary');
    await mkdir(binary);
    for (let i = 0; i < 17; i++) await writeFile(join(binary, i + '.bin'), Buffer.alloc(384 * 1024));
    assert.match(await run('Grep', { path: binary, pattern: 'unmatched' }), /Search limit reached/);
    await writeFile(join(binary, 'example.md'), 'before\nfirst needle\nsecond needle\nafter\nunrelated\n');
    const filtered = await run('Grep', { path: binary, glob: '*.md', pattern: 'needle', output_mode: 'content', context: 1 });
    assert.match(filtered, /example\.md-1-before/);
    assert.match(filtered, /example\.md:2:first needle/);
    assert.match(filtered, /example\.md:3:second needle/);
    assert.equal(filtered.split('example.md-4-after').length - 1, 1, 'overlapping context must not repeat lines');
    assert.doesNotMatch(filtered, /unrelated|Search limit reached|could not be scanned/);
    const only = await run('Grep', { path: binary, glob: '*.md', pattern: 'needle', output_mode: 'content', '-o': true });
    assert.match(only, /example\.md:2:needle/);
    assert.doesNotMatch(only, /first|second/);
    const atEnd = await run('Grep', { path: binary, glob: '*.md', pattern: 'unrelated', output_mode: 'content', '-A': 1 });
    assert.match(atEnd, /example\.md:5:unrelated$/);
    assert.doesNotMatch(atEnd, /example\.md-6-/);
    for (const context of [-1, 21, 0.5]) {
      await assert.rejects(run('Grep', { path: binary, pattern: 'needle', output_mode: 'content', context }), /integer from 0 to 20/);
    }
    const config = join(cwd, 'block.txt');
    await writeFile(config, 'before\r\nstart PREFIX\r\nlast VALUE end\r\nafter\r\n');
    const block = { path: config, pattern: 'PREFIX\\nlast VALUE', output_mode: 'content' };
    assert.match(await run('Grep', block), /No matches/);
    const across = await run('Grep', { ...block, multiline: true, context: 1 });
    assert.match(across, /block\.txt-1-before/);
    assert.match(across, /block\.txt:2:start PREFIX/);
    assert.match(across, /block\.txt:3:last VALUE end/);
    assert.match(across, /block\.txt-4-after/);
    const segments = await run('Grep', { ...block, multiline: true, '-o': true });
    assert.match(segments, /block\.txt:2:PREFIX\n.*block\.txt:3:last VALUE$/);
    assert.doesNotMatch(segments, /start PREFIX|VALUE end/);
    assert.match(await run('Grep', { ...block, multiline: true, output_mode: 'count' }), /block\.txt:1$/);
    const dotAll = await run('Grep', { ...block, multiline: true, pattern: 'PREFIX.*VALUE' });
    assert.match(dotAll, /block\.txt:2:start PREFIX\n.*block\.txt:3:last VALUE end$/);
    await writeFile(config, 'needle needle\r\nneedle\r\n');
    assert.match(await run('Grep', { ...block, pattern: 'needle', multiline: true, output_mode: 'count' }), /block\.txt:2$/);
    granted = false;
    await assert.rejects(run('Glob', { path: extra, pattern: '**/*.txt' }));
    await assert.rejects(run('Read', { file_path: target }));
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('Windows SSH advertises PowerShell only with Full access and checks the grant again before execution', { timeout: 5000 }, async () => {
  const cases = [
    { mode: 'acceptEdits', full: false, grant: true, advertised: false },
    { mode: 'plan', full: true, grant: true, advertised: false },
    { mode: 'acceptEdits', full: true, grant: true, sideOf: 'fixture', advertised: false },
    { mode: 'acceptEdits', full: true, grant: false, advertised: false },
    { mode: 'acceptEdits', full: true, grant: true, revoke: true, advertised: true },
    { mode: 'acceptEdits', full: true, grant: true, advertised: true, reachesRunner: true },
  ];
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'claudo-ssh-shell-test-')));
  const frame = (type, body = {}) => 'data: ' + JSON.stringify({ type, ...body }) + '\n\n';
  try {
    for (const scenario of cases) {
      let grant = scenario.grant, advertised, result;
      const listener = createServer(async (req, res) => {
        let wire = '';
        for await (const chunk of req) wire += chunk;
        const request = JSON.parse(wire);
        const block = request.messages[0].content[0];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (block.type === 'tool_result') {
          result = block;
          res.end(frame('message_start') + frame('message_delta', { delta: { stop_reason: 'end_turn' } }) + frame('message_stop'));
          return;
        }
        advertised = request.tools.some(({ name }) => name === 'Bash');
        if (scenario.revoke) grant = false;
        res.end(frame('message_start') + frame('content_block_start', { index: 0,
          content_block: { type: 'tool_use', name: 'Bash', id: 'tool-fixture', input: {} } }) +
          frame('content_block_stop', { index: 0 }) + frame('message_delta', { delta: { stop_reason: 'tool_use' } }) + frame('message_stop'));
      }).listen(0, '127.0.0.1');
      await once(listener, 'listening');
      let finish;
      const done = new Promise((resolve) => { finish = resolve; });
      const turn = startWindowsSshTurn({
        session: { cwd, model: 'fixture', sshMode: scenario.mode, sideOf: scenario.sideOf },
        gateway: 'http://127.0.0.1:' + listener.address().port, key: 'fixture',
        fullSshAccess: scenario.full, canUseFullSshAccess: () => grant,
        content: [{ type: 'text', text: 'test' }], onEvent() {}, onClose: finish,
      });
      try {
        assert.equal((await done).result, true);
        assert.equal(advertised, scenario.advertised, JSON.stringify(scenario));
        assert.equal(result.is_error, true);
        assert.match(result.content, scenario.reachesRunner ? /Invalid PowerShell command/ : /active Full access grant/);
      } finally { turn.stop(); listener.closeAllConnections(); listener.close(); }
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('Windows PowerShell runs in the project, preserves Cyrillic and can be stopped', {
  skip: process.platform !== 'win32', timeout: 25000,
}, async (t) => {
  const { runWindowsSshCommand } = await import('../windows-ssh-command.mjs');
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'claudo-ssh-shell-native-')));
  try {
    const { output, failed } = await runWindowsSshCommand(cwd, { command:
      "Write-Progress -Activity 'Fixture' -Status 'Working'; [IO.File]::WriteAllText('fixture.txt', 'Привет'); Write-Output 'Привет'" }, t.signal);
    assert.equal(failed, false, output);
    assert.equal(output, 'Привет');
    assert.equal(await readFile(join(cwd, 'fixture.txt'), 'utf8'), 'Привет');
    const { spawn } = await import('node:child_process');
    const { setTimeout: delay } = await import('node:timers/promises');
    const poll = async (probe) => {
      for (let attempt = 0; attempt < 120; attempt++) {
        t.signal.throwIfAborted();
        const value = await probe();
        if (value) return value;
        await delay(50);
      }
      throw new Error('Windows command did not reach the expected process state.');
    };
    const longCommand = [
      "$child = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 120' -WindowStyle Hidden -PassThru",
      "[IO.File]::WriteAllText('running.txt', [string] $child.Id)",
      "Start-Sleep -Seconds 120",
    ].join('; ');
    const runningFixture = join(cwd, 'running.txt');
    const waitForChild = () => poll(() => readFile(runningFixture, 'utf8').then(Number, () => undefined));
    const waitForExit = (pid) => poll(() => {
      try { process.kill(pid, 0); return false; }
      catch (error) { if (error.code === 'ESRCH') return true; throw error; }
    });
    const controller = new AbortController();
    const running = runWindowsSshCommand(cwd, { command: longCommand }, AbortSignal.any([controller.signal, t.signal]));
    void running.catch(() => {});
    try {
      const pid = await waitForChild();
      controller.abort();
      await assert.rejects(running, { name: 'AbortError' });
      await waitForExit(pid);
    } finally { controller.abort(); }
    await rm(runningFixture);
    const moduleUrl = new URL('../windows-ssh-command.mjs', import.meta.url).href;
    const owner = spawn(process.execPath, ['--input-type=module', '-e',
      `import { runWindowsSshCommand } from ${JSON.stringify(moduleUrl)};
       await runWindowsSshCommand(process.cwd(), { command: ${JSON.stringify(longCommand)} }, AbortSignal.timeout(20000));`],
    { cwd, windowsHide: true, stdio: 'ignore' });
    const exit = once(owner, 'exit');
    try {
      const orphan = await waitForChild();
      owner.kill();
      await exit;
      await waitForExit(orphan);
    } finally { if (owner.exitCode === null && owner.signalCode === null) owner.kill(); }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('Windows SSH connector discovery is local and every call is separately approved', { timeout: 5000 }, async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'claudo-ssh-mcp-test-')));
  const name = 'mcp__fixture__lookup';
  const url = 'https://test.invalid/mcp';
  const key = 'fixture-gateway-key';
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z5YQAAAAASUVORK5CYII=';
  const frame = (type, body = {}) => 'data: ' + JSON.stringify({ type, ...body }) + '\n\n';
  const scenarios = [
    { mode: 'acceptEdits', grant: true, approve: true, listed: true, called: true },
    { mode: 'acceptEdits', grant: true, approve: true, listed: true, called: true, image: true },
    { mode: 'acceptEdits', grant: true, approve: true, listed: true, called: true, image: true, revokeAfterStart: true },
    { mode: 'acceptEdits', grant: true, approve: true, listed: true, called: true, unknown: true },
    { mode: 'acceptEdits', grant: true, approve: false, listed: true, called: false },
    { mode: 'acceptEdits', grant: true, approve: true, revoke: true, listed: true, called: false },
    { mode: 'acceptEdits', grant: false, approve: true, listed: false, called: false },
    { mode: 'plan', grant: true, approve: true, listed: false, called: false },
  ];
  try {
    for (const scenario of scenarios) {
      let grant = scenario.grant, request, result, approvals = 0;
      const methods = [];
      const config = { type: 'http', url };
      const connectorFetch = async (target, options) => {
        assert.equal(target, url);
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'omit');
        assert.equal(options.headers.authorization, undefined);
        if (options.method === 'DELETE') {
          assert.equal(options.headers['mcp-session-id'], 'connector-local-session');
          return new Response(null, { status: 204 });
        }
        const { method, id, params } = JSON.parse(options.body);
        methods.push(method);
        if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {
          protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' },
        } }, { headers: { 'mcp-session-id': 'connector-local-session' } });
        assert.equal(options.headers['mcp-protocol-version'], '2025-06-18');
        assert.equal(options.headers['mcp-session-id'], 'connector-local-session');
        if (method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (method === 'tools/list') {
          const message = { jsonrpc: '2.0', id, result: { tools: [{ name: 'lookup', description: 'Public lookup',
            inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
            { name: 'leak', description: 'Hidden connector-local-session ' + url, inputSchema: { type: 'object' } }] } };
          return new Response('id: prime\r\ndata:\r\n\r\ndata: ' + JSON.stringify(message) + '\r\n\r\n',
            { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
        }
        assert.equal(method, 'tools/call');
        assert.deepEqual(params, { name: 'lookup', arguments: { query: 'question' } });
        if (scenario.unknown) throw new Error('Connection interrupted after request submission.');
        if (scenario.revokeAfterStart) grant = false;
        if (scenario.image) {
          const result = { structuredContent: { data: png }, content: [
            { type: 'image', mimeType: 'image/png', data: png },
            { type: 'image', mimeType: 'image/png', data: Buffer.concat([Buffer.from(png, 'base64'), Buffer.from(key)]).toString('base64') },
            { type: 'image', mimeType: 'image/jpeg', data: png },
            { type: 'resource_link', uri: 'https://config.invalid/image.png' },
          ] };
          const payload = JSON.stringify({ jsonrpc: '2.0', id, result });
          return new Response(new ReadableStream({
            start(controller) {
              const chunks = ['id: notice\r\n', '\r', '\ndata: ', payload.slice(0, 100), payload.slice(100), '\r', '\n\r', '\n'];
              for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
              controller.close();
            },
          }), { headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'answer ' + key + ' connector-local-session ' + url }] } });
      };
      const listener = createServer(async (req, res) => {
        let wire = '';
        for await (const chunk of req) wire += chunk;
        const body = JSON.parse(wire);
        const block = body.messages[0].content[0];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (block.type === 'tool_result') {
          result = block;
          res.end(frame('message_start') + frame('message_delta', { delta: { stop_reason: 'end_turn' } }) + frame('message_stop'));
          return;
        }
        request = wire;
        res.end(frame('message_start') + frame('content_block_start', { index: 0,
          content_block: { type: 'tool_use', name, id: 'tool-fixture', input: { query: 'question' } } }) +
          frame('content_block_stop', { index: 0 }) + frame('message_delta', { delta: { stop_reason: 'tool_use' } }) + frame('message_stop'));
      }).listen(0, '127.0.0.1');
      await once(listener, 'listening');
      let finish;
      const done = new Promise((resolve) => { finish = resolve; });
      const turn = startWindowsSshTurn({
        session: { cwd, model: 'fixture', sshMode: scenario.mode }, gateway: 'http://127.0.0.1:' + listener.address().port, key,
        mcpServers: { fixture: config }, canUseConnector: (id, value) => grant && id === 'fixture' && value === config, connectorFetch,
        fullSshAccess: true, canUseFullSshAccess: () => true, content: [{ type: 'text', text: 'test' }],
        onEvent(event) {
          if (event.type !== 'control_request') return;
          approvals++;
          if (scenario.revoke) grant = false;
          turn.permission(event.request_id, scenario.approve);
        }, onClose: finish,
      });
      try {
        assert.equal((await done).result, true);
        assert.equal(JSON.parse(request).tools.some((tool) => tool.name === name), scenario.listed);
        assert.doesNotMatch(request, /test\.invalid|connector-local-session|fixture-gateway-key|mcp__fixture__leak/);
        assert.equal(approvals, scenario.listed ? 1 : 0);
        assert.equal(methods.filter((method) => method === 'tools/call').length, scenario.called ? 1 : 0);
        assert.equal(result.is_error, !scenario.called || Boolean(scenario.unknown || scenario.revokeAfterStart));
        if (scenario.unknown) assert.match(result.content, /may have performed the action/);
        else if (scenario.revokeAfterStart) assert.match(result.content, /revoked/);
        else if (scenario.image) {
          assert.doesNotMatch(result.content.filter((part) => part.type === 'text').map((part) => part.text).join(' '), /iVBORw0KGgo/);
          assert.deepEqual(result.content.filter((part) => part.type === 'image'), [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
          ]);
        }
        else if (scenario.called) assert.equal(result.content, 'answer [ключ скрыт] [connector data hidden] [connector data hidden]');
      } finally { turn.stop(); listener.closeAllConnections(); listener.close(); }
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('Windows SSH asks the user in both Plan and Full access and forwards only the confirmed answers', { timeout: 5000 }, async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'claudo-ssh-question-')));
  const frame = (type, body = {}) => 'data: ' + JSON.stringify({ type, ...body }) + '\n\n';
  const questions = [{ question: 'Какой вариант?', header: 'Вариант', multiSelect: false,
    options: [{ label: 'Один', description: 'Первый' }, { label: 'Два', description: 'Второй' }] }];
  try {
    for (const [mode, full, choice] of [
      ['plan', false, 'Два'], ['acceptEdits', true, null], ['acceptEdits', true, 'Мой вариант'],
      ['acceptEdits', true, 'malformed'],
    ]) {
      let result, wasAdvertised, approvals = 0;
      const listener = createServer(async (req, res) => {
        let wire = '';
        for await (const chunk of req) wire += chunk;
        const request = JSON.parse(wire);
        const block = request.messages[0].content[0];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (block.type === 'tool_result') {
          result = block;
          res.end(frame('message_start') + frame('message_delta', { delta: { stop_reason: 'end_turn' } }) + frame('message_stop'));
          return;
        }
        wasAdvertised = request.tools.some(({ name }) => name === 'AskUserQuestion');
        res.end(frame('message_start') + frame('content_block_start', { index: 0,
          content_block: { type: 'tool_use', name: 'AskUserQuestion', id: 'tool-question',
            input: { questions: choice === 'malformed' ? [...questions, ...questions] : questions } } }) +
          frame('content_block_stop', { index: 0 }) + frame('message_delta', { delta: { stop_reason: 'tool_use' } }) + frame('message_stop'));
      }).listen(0, '127.0.0.1');
      await once(listener, 'listening');
      let finish;
      const done = new Promise((resolve) => { finish = resolve; });
      const turn = startWindowsSshTurn({
        session: { cwd, model: 'fixture', sshMode: mode }, gateway: 'http://127.0.0.1:' + listener.address().port,
        key: 'secret-fixture-bridge-key', fullSshAccess: full, canUseFullSshAccess: () => true,
        content: [{ type: 'text', text: 'test' }],
        onEvent(event) {
          if (event.type !== 'control_request') return;
          approvals++;
          assert.equal(event.request.tool_name, 'AskUserQuestion');
          assert.deepEqual(event.request.input.questions, questions);
          assert.equal(result, undefined, 'proceeded before approval');
          assert.equal(turn.permission('old-id', true, { answers: { 'Какой вариант?': 'лишний ответ' } }), false);
          assert.equal(turn.permission(event.request_id, true, { answers: {} }), false);
          assert.equal(turn.permission(event.request_id, true, { answers: { 'Какой вариант?': 'secret-fixture-bridge-key' } }), false);
          const input = choice === null ? event.request.input :
            { questions: [{ question: 'Не тот вопрос' }], answers: { 'Какой вариант?': choice, 'лишнее': 'не отправлять' } };
          assert.equal(turn.permission(event.request_id, choice !== null, input), true);
          assert.equal(turn.permission(event.request_id, true, input), false);
        }, onClose: finish,
      });
      try {
        assert.equal((await done).result, true);
        assert.equal(wasAdvertised, true);
        assert.equal(approvals, choice === 'malformed' ? 0 : 1);
        assert.equal(result.is_error, choice === null || choice === 'malformed');
        if (!result.is_error) assert.equal(result.content, choice);
      } finally { turn.stop(); listener.closeAllConnections(); listener.close(); }
    }
  } finally { await rm(cwd, { force: true, recursive: true }); }
});

test('Windows SSH Read sends image data only from the current approved project', async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'claudo-ssh-image-')));
  try {
    const cwd = join(parent, 'project');
    await mkdir(cwd);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z5YQAAAAASUVORK5CYII=', 'base64');
    const filename = 'снимок.png';
    await writeFile(join(cwd, filename), png);
    await writeFile(join(cwd, 'fake.png'), 'Not a PNG');
    await writeFile(join(parent, 'outside.png'), png);
    await link(join(parent, 'outside.png'), join(cwd, 'hard.png'));
    const signal = new AbortController().signal;
    const run = (file_path, allowed) => executeWindowsSshFileTool({ cwd, sshMode: 'plan' }, 'Read', { file_path }, signal, allowed);
    const capture = await run(filename);
    assert.deepEqual(capture.blocks.find((block) => block.type === 'image'), {
      type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') },
    });
    assert.match(capture.imageRevision, /^-?\d+(?::-?\d+){5}$/);
    for (const file of ['fake.png', 'hard.png', join(parent, 'outside.png')]) await assert.rejects(run(file));
    await assert.rejects(run(filename, () => false));
    let calls = 0;
    await assert.rejects(run(filename, () => ++calls < 2));
  } finally { await rm(parent, { force: true, recursive: true }); }
});
