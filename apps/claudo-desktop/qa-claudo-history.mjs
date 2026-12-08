import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, reservePort, wait } from '../../scripts/perf/cdp.mjs';

const electron = fileURLToPath(new URL('../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url));
const main = new URL('./main.mjs', import.meta.url);
const cli = process.env.QA_CLAUDE_BINARY || join(homedir(), '.local', 'bin', 'claude');
const root = await realpath(await mkdtemp(join(tmpdir(), 'claudo-history-qa-')));
const profile = join(root, 'profile');
const config = join(profile, 'claude');
const cwd = join(root, 'project');
const dropResponse = join(root, 'drop-response');
const closingWorker = join(root, 'closing-worker');
const lateStop = process.argv.includes('--late-stop');
const id = randomUUID();
const title = 'Local history fixture';
const focus = 'Remember lavender instead of violet';
const interruptedFocus = 'Hold the compaction open until cancellation';
const fullFocus = 'Keep the paper sizes and page plan';
const fullSummary = 'Keep the paper sizes.';
const summary = 'Lavender is the original decision.';
const commands = [];
const first = 'First question about lavender';
const second = 'Second question about papers';
const third = 'Third question about printing';
const onward = 'Continue after rewind';
const heldTurn = 'Hold the source response for the queued fork';
const branchFollowUp = 'Send this only inside the fork';
const followingSource = 'Send this after the fork on the source';
let child, closed, cdp;
let interrupted = false;
let releaseTurn;

const model = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages')) { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    if (req.url.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":100}');
      return;
    }
    const history = JSON.stringify(input.messages);
    const last = JSON.stringify(input.messages.findLast(({ role }) => role === 'user')?.content);
    commands.push({ history, last });
    if (history.includes(interruptedFocus)) {
      interrupted = true;
      return;
    }
    if (last.includes(heldTurn)) await new Promise((resolve) => { releaseTurn = resolve; });
    const text = history.includes(fullFocus) ? fullSummary : history.includes(focus) ? summary : last.includes(onward) ? 'After rewind reply.'
      : last.includes(third) ? 'Third reply.' : last.includes(second) ? 'Second reply.' : 'First reply.';
    const content = [{ type: 'text', text }];
    const usage = { input_tokens: 100, output_tokens: 10 };
    const message = { id: 'msg_qa_' + randomUUID().replaceAll('-', ''), type: 'message', role: 'assistant',
      model: input.model, content, stop_reason: 'end_turn', stop_sequence: null, usage };
    if (!input.stream) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message)); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, payload) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n');
    send('message_start', { message: { ...message, content: [], stop_reason: null } });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
    send('message_stop', {});
    res.end();
  } catch { if (!res.headersSent) res.writeHead(400); res.end(); }
});

async function until(check, label, timeout = 15_000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await wait(60);
  } while (Date.now() < end);
  throw new Error(label);
}

const historyPath = join(profile, 'history', id + '.json');
const savedHistory = () => readFile(historyPath, 'utf8').then(JSON.parse).catch(() => []);

try {
  await mkdir(profile);
  await mkdir(cwd);
  await writeFile(join(profile, 'sessions.json'), JSON.stringify({ cwd, connection: { provider: 'ssh', alias: 'unavailable-fixture', hostId: '4'.repeat(64) }, sessions: [
    { id, title, provider: 'claudo', cwd, model: 'claude-sonnet-5-5',
      mode: 'manual', effort: 'medium', directories: [], resumable: false, updated: Date.now() },
  ] }));
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const endpoint = 'http://127.0.0.1:' + model.address().port;
  const wrapper = join(root, 'claude-fixture');
  await writeFile(wrapper, [
    '#!/bin/sh',
    'if [ "$ANTHROPIC_BASE_URL" != "http://127.0.0.1:0" ]; then export ANTHROPIC_BASE_URL=' + endpoint + '; fi',
    'exec ' + "'" + cli.replaceAll("'", "'\\''") + "'" + ' "$@"',
  ].join('\n') + '\n', { mode: 0o700 });
  await writeFile(join(root, 'package.json'), '{"type":"module","main":"entry.mjs"}');
  await writeFile(join(root, 'entry.mjs'), `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    import { dialog } from 'electron';
    const original = dialog.showMessageBox.bind(dialog);
    dialog.showMessageBox = (...args) => args.at(-1)?.message === 'Вернуться к выбранному ответу?'
      ? Promise.resolve({ response: 1 }) : original(...args);
    const spawn = cp.spawn;
    let prefixWorker;
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const current = prefixWorker;
      const base = current?.port && 'http://127.0.0.1:' + current.port;
      const dropped = ${lateStop} && existsSync(${JSON.stringify(dropResponse)});
      if (base && dropped && url === base + '/qa-status') {
        throw new Error('Fixture lost the compaction status.');
      }
      if (base && url === base + '/qa-stop') {
        if (dropped) {
          writeFileSync(${JSON.stringify(closingWorker)}, '');
          await delay(800);
        }
        process.kill(-current.child.pid, 'SIGKILL');
        throw new Error('Fixture lost the compaction worker before stop confirmation.');
      }
      if (base && ${lateStop} && url === base + '/session-action') {
        const abort = new AbortController();
        const check = setInterval(() => {
          if (existsSync(${JSON.stringify(dropResponse)})) abort.abort();
        }, 25);
        try { return await fetch(url, { ...options, signal: AbortSignal.any([options.signal, abort.signal]) }); }
        finally { clearInterval(check); }
      }
      return fetch(url, options);
    };
    cp.spawn = (program, args, options) => {
      if (program === 'claude' && args[0] === '--print') return spawn(${JSON.stringify(wrapper)}, args, options);
      if (program === process.execPath && args[0]?.endsWith('/ssh-gateway-server.mjs')) {
        const prefix = JSON.parse(options.env.CLAUDE_DESKTOP_BRIDGE).action === 'compact-prefix';
        const worker = spawn(program, args, { ...options, detached: prefix, env: { ...options.env, BRIDGE_QA_CLAUDE: ${JSON.stringify(wrapper)} } });
        if (prefix) {
          const tracked = { child: worker, port: undefined };
          prefixWorker = tracked;
          let output = '';
          worker.stdout.on('data', (data) => {
            output = (output + data).slice(-256);
            tracked.port ??= /(?:^|\\n)READY (\\d+)\\r?\\n/.exec(output)?.[1];
          });
          worker.once('close', () => { if (prefixWorker === tracked) prefixWorker = undefined; });
        }
        return worker;
      }
      return spawn(program, args, options);
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(main.href)});
  `);
  const port = await reservePort();
  child = spawn(electron, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port, root],
    { env: { ...process.env, CODE_WORKBENCH_PROFILE: profile, CLAUDO_API_KEY: 'history-fixture' }, stdio: 'ignore' });
  closed = once(child, 'close'); void closed.catch(() => {});
  const address = await until(async () => {
    const reply = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(700) }).catch(() => null);
    if (reply?.ok) return (await reply.json()).find((target) => target.url === 'claudo-desktop://app/')?.webSocketDebuggerUrl;
  }, 'Desktop window did not mount');
  cdp = new CdpClient(address);
  await cdp.connect();
  async function evaluate(expression) {
    const reply = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  }
  const dom = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const click = (selector) => evaluate(dom(selector) + '.click()');
  async function send(text) {
    await evaluate(`(() => {
      const input = ${dom('#prompt')};
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      ${dom('#send')}.click();
    })()`);
  }
  const load = () => evaluate('window.claudo.load().then(x=>x.value)');
  const idle = async () => !(await load()).active.includes(id);
  const selected = '.session-row[data-session-id="' + id + '"]';
  await until(() => evaluate('Boolean(' + dom(selected) + ')'), 'Fixture chat did not appear');
  await click(selected);
  for (const [question, answer] of [[first, 'First reply.'], [second, 'Second reply.'], [third, 'Third reply.']]) {
    await send(question);
    await until(async () => await idle() && (await savedHistory()).some((row) => row.type === 'assistant' && row.text === answer), answer + ' not saved');
  }

  const before = commands.length;
  await click('#meter');
  await until(() => evaluate(dom('#context-details-status') + '.textContent.includes("токенов")'),
    'The local context report did not load');
  assert.equal(commands.length, before, 'Inspecting context contacted the model');
  assert.equal(await evaluate(dom('#compact-context-prefix') + '.hidden'), false);
  await click('#compact-context-prefix');
  const choice = (description) => '[...document.querySelectorAll("button[data-fork-point]")].find(button=>button.textContent.includes(' + JSON.stringify(description) + '))';
  await until(() => evaluate('Boolean(' + choice('First reply.') + ')'), 'First reply is not offered for prefix compaction');
  assert.equal(commands.length, before, 'Listing the prefix points contacted the model');
  await evaluate(dom('#compact-prefix-focus') + '.value = ' + JSON.stringify(focus));
  await evaluate(choice('First reply.') + '.click()');
  const readRows = () => savedHistory();
  const marker = await until(async () => (await readRows()).find((row) => row.localCompactionBoundary && row.text.includes('до выбранного ответа')),
    'Prefix compaction did not produce a saved marker', 30_000);
  assert.deepEqual((await readRows()).filter(({ type }) => type === 'user').map(({ text }) => text), [first, second, third]);
  const compact = commands.find(({ history }) => history.includes(focus));
  assert.ok(compact?.history.includes(first));
  assert.ok(!compact.history.includes(second) && !compact.history.includes(third));
  const beforeSummary = commands.length;
  await evaluate('[...document.getElementById(' + JSON.stringify('message-' + marker.id) + ').querySelectorAll("button")].find(b=>b.textContent.includes("Показать резюме")).click()');
  await until(() => evaluate(dom('.compact-summary-text') + '?.textContent.includes(' + JSON.stringify(summary) + ')'),
    'The linked summary did not open');
  assert.equal(commands.length, beforeSummary, 'Opening the saved summary contacted the model');
  await click('#dialog-close');

  const nativePath = join(config, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), id + '.jsonl');
  const original = await readFile(historyPath, 'utf8');
  const originalNative = await readFile(nativePath, 'utf8');
  const chooseFork = '[...document.querySelectorAll("button")].find(button=>button.textContent.trim()==="Форк с выбранного ответа…")';
  await evaluate(dom(selected) + '.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))');
  assert.ok(await evaluate('Boolean(' + chooseFork + ')'), 'Claudo did not offer a fork from a selected answer');
  await evaluate(chooseFork + '.click()');
  await until(() => evaluate('Boolean(' + choice('Second reply.') + ')'), 'The fork picker did not list the second answer');
  await evaluate(choice('Second reply.') + '.click()');
  const fork = await until(async () => (await load()).sessions.find((entry) => entry.forkOrigin?.sessionId === id), 'The point fork was not created');
  const forkHistory = JSON.parse(await readFile(join(profile, 'history', fork.id + '.json'), 'utf8'));
  assert.deepEqual(forkHistory.filter(({ type }) => type === 'user').map(({ text }) => text), [first, second]);
  assert.ok(forkHistory.some((row) => row.localCompactionBoundary === marker.localCompactionBoundary));
  assert.equal(await readFile(historyPath, 'utf8'), original);
  assert.equal(await readFile(nativePath, 'utf8'), originalNative);
  assert.equal(commands.length, beforeSummary, 'Creating a fork contacted the model');
  await click(selected);
  await until(() => evaluate(dom(selected) + '.getAttribute("aria-current")==="true"'), 'The source chat did not reopen');

  const firstAnswer = (await readRows()).find((row) => row.type === 'assistant' && row.text === 'First reply.');
  assert.ok(firstAnswer?.nativeForkPoint);
  const changedNative = originalNative.replaceAll(firstAnswer.nativeForkPoint, randomUUID());
  assert.notEqual(changedNative, originalNative);
  try {
    await writeFile(nativePath, changedNative);
    const forkAction = '#message-' + firstAnswer.id + ' button[aria-label="Создать форк после этого ответа"]';
    await until(() => evaluate('Boolean(' + dom(forkAction) + ' && !' + dom(forkAction) + '.disabled)'), 'The fork icon did not appear under the first answer');
    await click(forkAction);
    await until(() => evaluate(dom('#notice') + '.textContent.includes("выбранный ответ в локальной истории")'),
      'A stale checkpoint was not reported as a local history problem');
    assert.equal((await load()).sessions.filter((entry) => entry.forkOrigin?.sessionId === id).length, 1);
    assert.equal(await readFile(nativePath, 'utf8'), changedNative);
  } finally { await writeFile(nativePath, originalNative); }

  await send('/rewind');
  await until(() => evaluate('Boolean(' + choice('Second reply.') + ')'), '/rewind did not list the preserved second answer');
  assert.equal(await evaluate('Boolean(' + choice('First reply.') + ')'), false, 'A summarized answer was offered for rewind');
  await evaluate(choice('Second reply.') + '.click()');
  await until(async () => (await load()).sessions.find((entry) => entry.id === id)?.rewindRevision &&
    !(await readRows()).some((row) => row.text === 'Third reply.'), 'The rewind did not trim the visible chat');
  assert.ok((await readdir(join(profile, 'history'))).some((file) => file.startsWith(id + '.rewind-')));
  assert.equal(commands.length, beforeSummary, 'Rewinding contacted the model');
  await send(onward);
  await until(async () => (await readRows()).some((row) => row.text === 'After rewind reply.'), 'The rewound session did not continue');
  const resumed = commands.find(({ last }) => last.includes(onward));
  assert.ok(resumed?.history.includes(second) && resumed.history.includes(summary));
  assert.ok(!resumed.history.includes(third));
  assert.deepEqual(await readdir(cwd), [], 'History actions changed project files');
  assert.ok((await readdir(join(config, 'projects'))).length);

  await evaluate(`if (${dom('#context-panel')}.hidden) ${dom('#meter')}.click()`);
  await click('#compact-context-prefix');
  await until(() => evaluate('Boolean(' + choice('Second reply.') + ')'), 'Second reply was not offered for another compaction');
  await evaluate(dom('#compact-prefix-focus') + '.value = ' + JSON.stringify(interruptedFocus));
  await evaluate(choice('Second reply.') + '.click()');
  await until(() => interrupted, 'The fixture compaction did not start');
  const pending = 'Do not send this if compaction is unconfirmed';
  await send(pending);
  await until(async () => (await load()).queues[id]?.[0]?.preview === pending, 'The message did not wait for compaction');
  if (lateStop) {
    await writeFile(dropResponse, '');
    await until(() => readFile(closingWorker).then(() => true, () => false), 'The provider was not yet cleaning up after the lost response');
  }
  await click('#stop');
  await until(async () => (await load()).queues[id]?.[0]?.error, 'The unconfirmed stop did not pause the queue');
  assert.ok((await savedHistory()).some((row) => row.type === 'error' && row.text.includes('Не удалось подтвердить состояние истории')));
  assert.ok(!commands.some(({ last }) => last.includes(pending)), 'The queued message reached the model after an unconfirmed stop');
  await send('/compact ' + fullFocus);
  const normalMarker = await until(async () => (await savedHistory()).find((row) =>
    row.localCompactionBoundary && row.localCompactionBoundary !== marker.localCompactionBoundary && row.text.startsWith('Контекст сжат')),
  'Full compaction did not link its native summary');
  await evaluate('[...document.getElementById(' + JSON.stringify('message-' + normalMarker.id) + ').querySelectorAll("button")].find(b=>b.textContent.includes("Показать резюме")).click()');
  await until(() => evaluate(dom('.compact-summary-text') + '?.textContent.includes(' + JSON.stringify(fullSummary) + ')'),
    'The summary from full compaction did not open');
  assert.ok((await load()).queues[id]?.[0]?.error, 'Inspecting and compacting a paused chat must not release its queue');
  await click('#dialog-close');

  const forkRow = '.session-row[data-session-id="' + fork.id + '"]';
  const branchHistory = (sessionId) => readFile(join(profile, 'history', sessionId + '.json'), 'utf8').then(JSON.parse).catch(() => []);
  await click(forkRow);
  await until(() => evaluate(dom(forkRow) + '.getAttribute("aria-current")==="true"'), 'The fork did not open for the queue check');
  await send(heldTurn);
  await until(() => Boolean(releaseTurn), 'The source reply for the fork was not held');
  const forkContext = commands.find(({ last }) => last.includes(heldTurn))?.history;
  assert.ok(forkContext?.includes(summary) && forkContext.includes(second) && !forkContext.includes(third),
    'The point fork did not actually continue with the retained summary and chosen prefix');
  await send('/branch Release check');
  await until(async () => (await load()).queues[fork.id]?.[0]?.preview === '/branch Release check', 'The named branch did not join the queue');
  await send('/fork ' + branchFollowUp);
  await until(async () => (await load()).queues[fork.id]?.[1]?.preview === '/fork', 'The background fork did not join the same queue');
  await send(followingSource);
  await until(async () => (await load()).queues[fork.id]?.[2]?.preview === followingSource, 'The next source message did not join the queue');
  assert.ok(!(await load()).sessions.some((entry) => entry.forkOrigin?.sessionId === fork.id), 'A queued fork ran before the held response');
  releaseTurn();
  const branches = await until(async () => {
    const result = (await load()).sessions.filter((entry) => entry.forkOrigin?.sessionId === fork.id);
    return result.length === 2 && result;
  }, 'Both queued forks were not saved');
  const named = branches.find((entry) => entry.title === 'Release check');
  const background = branches.find((entry) => entry.id !== named?.id);
  assert.ok(named && background);
  await until(async () => (await branchHistory(background.id)).some((row) => row.type === 'user' && row.text === branchFollowUp) &&
    (await branchHistory(fork.id)).some((row) => row.type === 'user' && row.text === followingSource),
    'Branch follow-up and next source message did not reach their own chats');
  assert.ok((await branchHistory(named.id)).some((row) => row.type === 'user' && row.text === heldTurn));
  assert.ok(!(await branchHistory(named.id)).some((row) => row.text === branchFollowUp || row.text === followingSource));
  assert.ok(!(await branchHistory(background.id)).some((row) => row.text === followingSource));
  assert.ok(!(await branchHistory(fork.id)).some((row) => row.text === branchFollowUp));
  await until(async () => !(await load()).active.includes(fork.id), 'The source did not return to idle');
  await click(forkRow);
  await until(() => evaluate(dom(forkRow) + '.getAttribute("aria-current")==="true"'), 'The source did not open for command parity');
  const rename = 'Kept Claudo conversation';
  const beforeCommands = commands.length;
  await send('/rename ' + rename);
  await until(async () => (await load()).sessions.some((entry) => entry.id === fork.id && entry.title === rename), '/rename did not update the local chat');
  const forkNative = join(config, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), fork.id + '.jsonl');
  assert.ok((await readFile(forkNative, 'utf8')).split('\n').filter(Boolean).map(JSON.parse).some((row) =>
    row.type === 'custom-title' && row.customTitle === rename), 'The rename did not reach the native transcript');
  await send('/clear');
  const empty = await until(async () => (await load()).sessions.find((entry) => entry.id !== fork.id && entry.title === rename && entry.resumable === false),
    '/clear did not create an empty chat in the same provider');
  assert.equal(empty.provider, 'claudo');
  const emptyRow = '.session-row[data-session-id="' + empty.id + '"]';
  await until(() => evaluate(dom(emptyRow) + '?.getAttribute("aria-current")==="true"'), '/clear did not open the empty Claudo chat');
  const emptyState = async () => (await load()).sessions.find((entry) => entry.id === empty.id);
  await evaluate(`(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 2;
    canvas.getContext('2d').fillRect(0, 0, 2, 2);
    const bytes = Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]), (c) => c.charCodeAt(0));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([bytes], 'draft.png', { type: 'image/png' }));
    ${dom('#prompt')}.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }));
  })()`);
  await until(() => evaluate('Boolean(' + dom('#attachments button') + ')'), 'The fixture attachment did not appear');
  for (const command of ['/plan', '/model', '/effort']) {
    await evaluate(dom('#notice') + '.textContent = ""');
    await send(command);
    await until(() => evaluate(dom('#notice') + '.textContent.includes("Уберите вложения")'), command + ' did not refuse the attachment');
    assert.equal(await evaluate(dom('#prompt') + '.value'), command);
    assert.ok(await evaluate('Boolean(' + dom('#attachments button') + ')'));
    assert.equal(commands.length, beforeCommands, 'A settings command sent the attachment to the model');
  }
  assert.equal((await emptyState()).mode, 'manual');
  await click('#attachments button');
  await send('/model haiku');
  await until(async () => (await emptyState()).model === 'claude-haiku-5-5', 'The model command did not update the chat');
  await send('/effort high');
  await until(async () => (await emptyState()).effort === 'high', 'The effort command did not update the chat');
  await send('/plan');
  await until(async () => (await emptyState()).mode === 'plan', 'The plan command did not update the chat');
  await send('/resume ' + fork.id);
  await until(() => evaluate(dom(forkRow) + '.getAttribute("aria-current")==="true"'), '/resume did not reopen the saved Claudo chat');
  assert.equal(commands.length, beforeCommands, 'History-only commands contacted the model');
  await click(emptyRow);
  await until(() => evaluate(dom(emptyRow) + '.getAttribute("aria-current")==="true"'), 'The new chat did not reopen');
  await send('Start the custom-title chat');
  const emptyNative = join(config, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), empty.id + '.jsonl');
  await until(async () => await readFile(emptyNative, 'utf8').then((text) => text.split('\n').filter(Boolean).map(JSON.parse).some((row) =>
    row.type === 'custom-title' && row.customTitle === rename), () => false), 'The custom title was not saved on the first native turn');
  console.log('PASS: Claudo rename, reset, resume, model, effort and plan commands preserve the selected provider and do not call the model.');
  console.log('PASS: Claudo point fork retains the verified summary; queued forks run at their position and isolate their follow-up.');
  console.log('PASS: Claudo prefix compaction, saved summary, offline rewind, native continuation, and a paused queue after an unconfirmed stop.');
} catch (error) {
  if (cdp) {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.body.innerText.slice(-2500)', returnByValue: true });
    console.error(result.value);
  }
  throw error;
} finally {
  releaseTurn?.();
  cdp?.close();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    const exited = await Promise.race([closed.then(() => true), wait(3000).then(() => false)]);
    if (!exited) { child.kill('SIGKILL'); await closed; }
  }
  model.close(); model.closeAllConnections();
  await rm(root, { recursive: true, force: true });
}
