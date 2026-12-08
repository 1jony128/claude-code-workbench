import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, reservePort, wait } from '../../scripts/perf/cdp.mjs';

const electron = fileURLToPath(new URL('../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url));
const main = new URL('./main.mjs', import.meta.url);
const root = await realpath(await mkdtemp(join(tmpdir(), 'claudo-queue-qa-')));
const profile = join(root, 'profile');
const fixture = join(root, 'fixture.mjs');
const launcher = join(root, 'claude-queue-fixture');
const cwd = join(root, 'project');
const trace = join(root, 'trace');
const release = join(root, 'release');
const titleRequest = join(root, 'title-request');
const titleRelease = join(root, 'title-release');
const acknowledge = join(root, 'acknowledge');
const compactWaiting = join(root, 'compact-waiting');
const id = randomUUID();
const dropRecordEvent = process.argv.includes('--drop-record-event');
const unpersisted = process.argv.includes('--unpersisted');
const stopWithSaved = process.argv.includes('--stop-after-save');
const stopWithWriteError = process.argv.includes('--stop-after-write-error');
const stopBeforeSave = process.argv.includes('--stop-before-save');
const newerUsage = process.argv.includes('--auto-newer-usage');
const automatic = newerUsage || process.argv.includes('--auto');
const automaticWriteError = process.argv.includes('--auto-write-error');
const manualTitle = process.argv.includes('--manual-title');
const failedTitle = process.argv.includes('--title-error');
const autoTitle = manualTitle || failedTitle || process.argv.includes('--auto-title');
const expectedTitle = manualTitle ? 'Моё название' : failedTitle ? 'Queue fixture' : 'Название по теме';
let child, closed, cdp;
async function until(check, label) {
  const end = Date.now() + 10_000;
  do {
    const value = await check();
    if (value) return value;
    await wait(50);
  } while (Date.now() < end);
  throw new Error(label);
}

try {
  const transcripts = join(profile, 'claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  const transcript = join(transcripts, id + '.jsonl');
  await mkdir(transcripts, { recursive: true });
  await mkdir(cwd);
  await writeFile(transcript, '{}\n');
  await writeFile(join(profile, 'sessions.json'), JSON.stringify({ cwd, sessions: [
    { id, title: 'Queue fixture', provider: 'claudo', cwd, model: 'claude-sonnet-5-5',
      mode: 'manual', effort: 'medium', directories: [], resumable: true, updated: Date.now(),
      ...(autoTitle && { autoTitlePending: true }) },
  ] }));
  await writeFile(join(root, 'package.json'), '{"type":"module","main":"entry.mjs"}');
  const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(launcher, '#!/bin/sh\nexec ' + [process.execPath, fixture].map(shellQuote).join(' ') + '\n', { mode: 0o700 });
  await writeFile(join(root, 'entry.mjs'), `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { app } from 'electron';
    import { appendFile, access } from 'node:fs/promises';
    import { setTimeout as wait } from 'node:timers/promises';
    if (${autoTitle}) {
      const request = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url) !== 'https://claudo.ru/v1/messages') return request(url, init);
        await appendFile(${JSON.stringify(titleRequest)}, init.body + '\\n');
        while (!(await access(${JSON.stringify(titleRelease)}).then(() => true, () => false))) {
          await wait(25, null, ${manualTitle} ? {} : { signal: init.signal });
        }
        if (${failedTitle}) return new Response(null, { status: 429 });
        return Response.json({ content: [{ type: 'text', text: 'Название по теме' }], stop_reason: 'end_turn' });
      };
    }
    if (${dropRecordEvent}) app.on('web-contents-created', (_, contents) => {
      const send = contents.send.bind(contents);
      contents.send = (channel, event) => {
        if (channel === 'claudo:event' && event?.type === 'record' && event.record?.text === 'First request') {
          throw new Error('Renderer detached before notification.');
        }
        return send(channel, event);
      };
    });
    const spawn = cp.spawn;
    cp.spawn = (program, args, options) => {
      if (program === 'claude' && args[0] === '--print') return spawn(${JSON.stringify(launcher)}, args, options);
      if (program === process.execPath && args[0]?.endsWith('/ssh-gateway-server.mjs')) {
        return spawn(program, args, { ...options, env: { ...options.env, BRIDGE_QA_CLAUDE: ${JSON.stringify(launcher)} } });
      }
      return spawn(program, args, options);
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(main.href)});
  `);
  await writeFile(fixture, `
    import { appendFile, access, writeFile } from 'node:fs/promises';
    import { randomUUID } from 'node:crypto';
    import { createInterface } from 'node:readline';
    import { setTimeout } from 'node:timers/promises';
    const sessionId = ${JSON.stringify(id)};
    const send = (value) => console.log(JSON.stringify({ session_id: sessionId, ...value }));
    for await (const line of createInterface({ input: process.stdin })) {
      const input = JSON.parse(line);
      if (input.type !== 'user') continue;
      const text = input.message.content[0].text;
      await appendFile(${JSON.stringify(trace)}, JSON.stringify(text) + '\\n');
      if (text === 'First request') {
        while (!(await access(${JSON.stringify(acknowledge)}).then(() => true, () => false))) await setTimeout(30);
      }
      send({ type: 'system', subtype: 'init' });
      if (text === 'First request' || text === 'Blocked until interrupted') {
        const gate = text === 'First request' ? ${JSON.stringify(release)} : ${JSON.stringify(join(root, 'never-release'))};
        while (!(await access(gate).then(() => true, () => false))) await setTimeout(30);
      }
      if (text.startsWith('/compact')) {
        const uuid = randomUUID();
        const boundary = { type: 'system', subtype: 'compact_boundary', sessionId, uuid, parentUuid: null,
          compactMetadata: { trigger: 'manual', preTokens: 100, postTokens: 40 } };
        const summary = { type: 'user', sessionId, uuid: randomUUID(), parentUuid: uuid, isCompactSummary: true,
          message: { role: 'user', content: 'Keep the earlier decision.' } };
        if (!${unpersisted || stopWithWriteError || stopBeforeSave}) await appendFile(${JSON.stringify(transcript)}, [boundary, summary].map((row) => JSON.stringify(row) + '\\n').join(''));
        if (!${stopBeforeSave}) send({ type: 'system', subtype: 'compact_boundary', uuid, compact_metadata: { trigger: 'manual', pre_tokens: 100, post_tokens: 40 } });
        if (${stopBeforeSave}) {
          send({ type: 'assistant', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 90 }, content: [] } });
          send({ type: 'result', subtype: 'success', modelUsage: { 'claude-sonnet-5-5': { contextWindow: 100 } } });
        }
        if (${stopWithWriteError}) send({ type: 'system', subtype: 'session_writes_lost', lost: ['transcript'], error_code: 'ENOSPC' });
        if (${stopWithSaved || stopWithWriteError || stopBeforeSave}) {
          await setTimeout(100);
          await writeFile(${JSON.stringify(compactWaiting)}, '');
          await setTimeout(60_000);
        }
      } else {
        if (${automaticWriteError} && text === 'First request') {
          send({ type: 'system', subtype: 'session_writes_lost', lost: ['transcript'], error_code: 'ENOSPC' });
        }
        if (${automatic} && text === 'First request') {
          for (const persisted of [true, false]) {
            const uuid = randomUUID();
            if (persisted) {
              const rows = [
                { type: 'system', subtype: 'compact_boundary', uuid, sessionId, parentUuid: null, compactMetadata: { trigger: 'auto' } },
                { type: 'user', uuid: randomUUID(), sessionId, parentUuid: uuid, isCompactSummary: true,
                  message: { role: 'user', content: 'The saved automatic summary.' } },
              ];
              await appendFile(${JSON.stringify(transcript)}, rows.map((row) => JSON.stringify(row) + '\\n').join(''));
            }
            send({ type: 'system', subtype: 'compact_boundary', uuid, compact_metadata: { trigger: 'auto', pre_tokens: 80, post_tokens: 20 } });
            if (persisted && ${newerUsage}) send({ type: 'assistant', message: { usage: { input_tokens: 35 }, content: [] } });
          }
        }
        send({ type: 'assistant', message: { content: [{ type: 'text', text: 'Finished: ' + text }] } });
      }
      send({ type: 'result', subtype: 'success', is_error: false, ...(${automatic} && text === 'First request'
        ? { modelUsage: { 'claude-sonnet-5-5': { contextWindow: 100 } } } : {}) });
      break;
    }
  `);
  const port = await reservePort();
  child = spawn(electron, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port, root],
    { env: { ...process.env, CODE_WORKBENCH_PROFILE: profile, CLAUDO_API_KEY: 'queue-fixture' }, stdio: 'ignore' });
  closed = once(child, 'close');
  void closed.catch(() => {});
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
  async function send(text) {
    await evaluate(`(() => {
      const field = document.querySelector('#prompt');
      field.value = ${JSON.stringify(text)};
      field.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#send').click();
    })()`);
  }
  const click = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const commands = async () => (await readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const selected = '.session-row[data-session-id="' + id + '"]';
  await until(() => evaluate('Boolean(document.querySelector(' + JSON.stringify(selected) + '))'), 'Fixture chat did not appear');
  await evaluate('document.querySelector(' + JSON.stringify(selected) + ').click()');
  await until(() => evaluate('document.querySelector(' + JSON.stringify(selected) + ').getAttribute("aria-current") === "true"'), 'Fixture chat did not open');
  if (automatic) await evaluate('window.qaUsage = []; window.claudo.subscribe(event => { if (event.type === "usage") window.qaUsage.push(event); }); true');
  await send('First request');
  await until(() => commands().then((items) => items.length === 1, () => false), 'First request did not start');
  if (dropRecordEvent) {
    await until(() => evaluate('document.querySelector("#prompt").value === ""'),
      'A broken renderer event turned an accepted send into a failed send');
    const records = await evaluate(`window.claudo.history(${JSON.stringify(id)}).then(reply => reply.value.records)`);
    assert.equal(records.filter((record) => record.text === 'First request').length, 1);
  } else {
    await until(() => evaluate('document.querySelector("#records").textContent.includes("First request")'),
      'The user message is hidden until Claude acknowledges it');
  }
  await writeFile(acknowledge, '');
  const queued = () => evaluate('window.claudo.load().then(({value}) => value.queues[' + JSON.stringify(id) + '] ?? [])');
  await send('/compact queue-fixture');
  await until(() => evaluate('document.querySelector("#notice").textContent.includes("Уберите API-ключ")'),
    'The queued command did not reject the configured key');
  assert.deepEqual(await queued(), []);
  await evaluate(`const draft = document.querySelector('#prompt'); draft.value = '';
    draft.dispatchEvent(new Event('input', { bubbles: true }));`);
  await send('/compact Keep the decision');
  await until(async () => (await queued())[0]?.preview === '/compact Keep the decision', 'The composer did not queue /compact in a busy Claudo chat');
  await send('After compaction');
  await until(async () => (await queued())[1]?.preview === 'After compaction', 'The next message did not join the same queue');
  assert.deepEqual(await commands(), ['First request'], 'A queued action interrupted the active turn');
  const firstAnswerReleasedAt = Date.now();
  await writeFile(release, '');
  if (!automaticWriteError && (stopWithSaved || stopWithWriteError || stopBeforeSave)) {
    await until(() => readFile(compactWaiting).then(() => true, () => false), 'The compaction did not reach its stop fixture');
    await evaluate('document.querySelector("#stop").click()');
  }
  if (automaticWriteError) {
    await until(async () => (await queued())[0]?.error, 'The queue did not pause after an ordinary turn reported a lost transcript write');
    assert.deepEqual(await commands(), ['First request']);
    const saved = JSON.parse(await readFile(join(profile, 'history', id + '.json'), 'utf8'));
    assert.ok(saved.some((entry) => entry.type === 'error' && entry.text.includes('на Маке закончилось место')));
    console.log('PASS: a lost native transcript write pauses the tools and messages queued after an ordinary Claudo turn.');
  } else if (unpersisted || stopWithWriteError) {
    await until(async () => (await queued())[0]?.error, 'The queue did not pause after an unsaved compaction boundary');
    assert.deepEqual(await commands(), ['First request', '/compact Keep the decision']);
    const saved = JSON.parse(await readFile(join(profile, 'history', id + '.json'), 'utf8'));
    assert.ok(saved.some((entry) => entry.type === 'error' && (!stopWithWriteError || entry.text.includes('на Маке закончилось место'))));
    assert.ok(!saved.some((entry) => entry.type === 'status' && entry.text.includes('Контекст сжат')));
    console.log('PASS: an unsaved compaction is not marked successful, and the next message stays paused.');
  } else {
    await until(() => evaluate('document.querySelector("#records").textContent.includes("Finished: After compaction")'), 'Queued work did not finish');
    assert.deepEqual(await commands(), ['First request', '/compact Keep the decision', 'After compaction']);
    const history = await until(async () => {
      const saved = JSON.parse(await readFile(join(profile, 'history', id + '.json'), 'utf8'));
      return saved.some((entry) => entry.type === 'assistant' && entry.text === 'Finished: After compaction') && saved;
    }, 'The answer following compaction was not saved');
    const firstAnswer = history.find((entry) => entry.type === 'assistant' && entry.text === 'Finished: First request');
    assert.ok(firstAnswer?.receivedAt >= firstAnswerReleasedAt && firstAnswer.receivedAt <= Date.now(),
      'The first reply did not save its actual local receipt time');
    const answerActions = '#message-' + firstAnswer.id + ' .message-actions';
    const timestamp = await evaluate(`(() => {
      const actions = document.querySelector(${JSON.stringify(answerActions)});
      const time = actions?.querySelector('time');
      return { timestamp: time?.dateTime, visible: Boolean(time?.getClientRects().length),
        copy: Boolean(actions?.querySelector('button[aria-label="Скопировать ответ"]')) };
    })()`);
    assert.deepEqual(timestamp, { timestamp: new Date(firstAnswer.receivedAt).toISOString(), visible: true, copy: true });
    assert.equal(history.some((entry) => entry.type === 'status' && entry.text.includes('Контекст сжат') && entry.localCompactionBoundary), !stopBeforeSave);
    if (stopBeforeSave) {
      assert.equal(await evaluate('document.querySelector("#context-value").textContent'), '—', 'Stop published usage from an unsaved compaction');
    }
    assert.deepEqual(history.filter((entry) => entry.type === 'user').map((entry) => entry.text), ['First request', 'After compaction']);
    if (autoTitle) {
      const requests = await until(() => readFile(titleRequest, 'utf8').then((text) => text.trim().split('\n').map(JSON.parse), () => null),
        'The first successful answer did not schedule an automatic title');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].model, 'claude-haiku-5-5');
      assert.equal(requests[0].messages.length, 1);
      assert.match(requests[0].messages[0].content, /First request/);
      assert.doesNotMatch(requests[0].messages[0].content, /After compaction|Finished:/);
      assert.equal(requests[0].tools, undefined);
      assert.equal(await evaluate('Boolean(document.querySelector(' + JSON.stringify(selected) + ').textContent.includes("Название по теме"))'), false);
      if (manualTitle) {
        const reply = await evaluate(`window.claudo.renameChat({id: ${JSON.stringify(id)}, title: 'Моё название'})`);
        assert.equal(reply.error, undefined);
      }
      await writeFile(titleRelease, '');
      await until(() => evaluate('document.querySelector(' + JSON.stringify(selected) + ').textContent.includes(' + JSON.stringify(expectedTitle) + ')'),
        'The expected title never reached the sidebar');
      const index = JSON.parse(await readFile(join(profile, 'sessions.json'), 'utf8'));
      assert.equal(index.sessions.find((chat) => chat.id === id)?.title, expectedTitle);
    }
    if (automatic) {
      const auto = history.filter((entry) => entry.type === 'status' && entry.text.includes('Контекст сжат автоматически'));
      assert.equal(auto.length, 1, 'Only the automatic compaction saved to the native transcript should be marked');
      assert.ok(auto[0].localCompactionBoundary);
      assert.ok(history.indexOf(auto[0]) < history.findIndex((entry) => entry.text === 'Finished: First request'));
      const answer = history.find((entry) => entry.text === 'Finished: First request');
      assert.equal(await evaluate('Boolean(document.getElementById(' + JSON.stringify('message-' + auto[0].id) + ').compareDocumentPosition(document.getElementById(' +
        JSON.stringify('message-' + answer.id) + ')) & Node.DOCUMENT_POSITION_FOLLOWING)'), true, 'The open chat did not place the verified marker before its answer');
      const usage = await evaluate('window.qaUsage.filter(event => event.context !== null).at(-1)');
      assert.equal(usage?.context, newerUsage ? 35 : 20, 'The unverified boundary overrode the latest reliable context usage');
      assert.equal(usage?.estimate === true, !newerUsage);
      await click('#message-' + auto[0].id + ' button');
      await until(() => evaluate('document.querySelector(".compact-summary-text")?.textContent === "The saved automatic summary."'),
        'The verified automatic compaction did not open its saved summary');
      assert.equal((await commands()).length, 3, 'Opening the automatic summary started a model request');
      await click('#dialog-close');
    }
    console.log('PASS: a busy Claudo chat runs queued compaction before its next message without inserting a user record for /compact.');
    if (!stopWithSaved && !stopBeforeSave) {
      await send('Blocked until interrupted');
      await until(async () => (await commands()).at(-1) === 'Blocked until interrupted', 'The second held turn did not start');
      for (const [position, text] of ['Edit this', 'Discard this', 'Send first'].entries()) {
        await send(text);
        await until(async () => (await queued())[position]?.preview === text, 'The fixture message was not queued: ' + text);
      }
      const [editable, removed, priority] = await queued();
      const control = (messageId, action) => '[data-queue-control="' + messageId + ':' + action + '"]';
      await click(control(editable.id, 'beginQueueEdit'));
      await until(() => evaluate('Boolean(document.querySelector(".queue-edit-text"))'), 'The queue editor did not open');
      await evaluate('document.querySelector(".queue-edit-text").value = "Edited message"; document.querySelector("#dialog-body button[type=submit]").click()');
      await until(async () => (await queued())[0]?.preview === 'Edited message', 'The edit was not saved');
      await click(control(removed.id, 'removeQueued'));
      await until(async () => !(await queued()).some((entry) => entry.id === removed.id), 'The deleted message stayed queued');
      await click(control(priority.id, 'sendQueuedNow'));
      await until(async () => (await commands()).at(-1) === 'Edited message' && !(await queued()).length, 'Send now did not interrupt and drain the queue');
      assert.deepEqual((await commands()).slice(3), ['Blocked until interrupted', 'Send first', 'Edited message']);
      if (autoTitle) {
        const index = JSON.parse(await readFile(join(profile, 'sessions.json'), 'utf8'));
        assert.equal(index.sessions.find((chat) => chat.id === id)?.title, expectedTitle);
        assert.equal((await readFile(titleRequest, 'utf8')).trim().split('\n').length, 1, 'Later replies must not request another title');
      }
      console.log('PASS: queue controls edit and remove waiting messages; Send now interrupts the current answer and preserves the remaining order.');
    }
  }
} finally {
  cdp?.close();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    const exited = await Promise.race([closed.then(() => true), wait(3000).then(() => false)]);
    if (!exited) { child.kill('SIGKILL'); await closed; }
  }
  await rm(root, { recursive: true, force: true });
}
