import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, reservePort, wait } from '../../scripts/perf/cdp.mjs';

if (process.platform !== 'darwin') throw new Error('Run this check on macOS.');
const platformFolder = process.arch === 'arm64' ? 'mac-arm64' : 'mac';
const binary = process.argv[2] ?? fileURLToPath(new URL(
  './dist/' + platformFolder + '/Code Workbench.app/Contents/MacOS/Code Workbench', import.meta.url));
await access(binary);

async function eventually(check, timeout, message) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await wait(100);
  } while (Date.now() < deadline);
  throw new Error(message);
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-ssh-packaged-qa-')));
const profile = join(root, 'profile');
const cwd = join(root, 'project');
// Deliberately rejected by the app before it can read SSH config or spawn SSH.
const alias = 'invalid alias fixture';
const hostId = '4'.repeat(64);
const chat = { id: randomUUID(), title: 'Disposable SSH chat', cwd, model: 'claude-sonnet-5-5',
  mode: 'manual', effort: 'medium', directories: [], resumable: true, sshMode: 'manual',
  updated: Date.now(), provider: 'ssh', sshAlias: alias, sshHostId: hostId };
const messages = [{ id: randomUUID(), type: 'user', text: 'Question in a disposable chat.' },
  { id: randomUUID(), type: 'assistant', text: 'Saved answer.', sshForkPoint: randomUUID() }];
const local = { ...chat, id: randomUUID(), title: 'Disposable Claudo chat', provider: 'claudo',
  sshAlias: undefined, sshHostId: undefined, sshMode: undefined };
const localMessages = ['Earlier question.', 'Earlier local answer.', 'Later question.', 'Later local answer.']
  .map((text, index) => ({ id: randomUUID(), type: index % 2 ? 'assistant' : 'user', text,
    ...(index % 2 ? { nativeForkPoint: randomUUID() } : {}) }));
const indexPath = join(profile, 'sessions.json');
const historyPath = join(profile, 'history', chat.id + '.json');
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
let child;
let closed;
let cdp;

try {
  await mkdir(join(profile, 'history'), { recursive: true });
  await mkdir(cwd);
  await writeFile(indexPath, JSON.stringify({ sessions: [chat, local], cwd, connection: { provider: 'ssh', alias, hostId } }));
  await writeFile(historyPath, JSON.stringify(messages));
  await writeFile(join(profile, 'history', local.id + '.json'), JSON.stringify(localMessages));
  const project = join(profile, 'claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  let parentUuid = null;
  const rows = localMessages.map(({ type, text, nativeForkPoint }) => {
    const uuid = nativeForkPoint ?? randomUUID();
    const row = { uuid, parentUuid, sessionId: local.id, type, message: { role: type, content: [{ type: 'text', text }] } };
    parentUuid = uuid;
    return row;
  });
  rows.push({ type: 'last-prompt', sessionId: local.id, leafUuid: parentUuid });
  await writeFile(join(project, local.id + '.jsonl'), rows.map((row) => JSON.stringify(row) + '\n').join(''));

  const port = await reservePort();
  child = spawn(binary, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port], {
    env: { ...process.env, CODE_WORKBENCH_PROFILE: profile, CLAUDO_API_KEY: '' },
    stdio: 'ignore',
  });
  closed = once(child, 'close');
  // Also report a spawn failure through the startup check.
  void closed.catch(() => {});
  const navigate = async () => eventually(async () => {
    const reply = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (!reply?.ok) return;
    return (await reply.json()).find((target) => target.url === 'claudo-desktop://app/')?.webSocketDebuggerUrl;
  }, 15_000, 'Packaged app did not open.');
  cdp = new CdpClient(await Promise.race([navigate(), closed.then(() => { throw new Error('Packaged app exited early.'); })]));
  await cdp.connect();
  async function evaluate(expression) {
    const response = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, { timeoutMs: 15_000 });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result?.value;
  }
  const sidebar = 'document.querySelector(\'[data-session-id="' + chat.id + '"]\')';
  await eventually(() => evaluate('Boolean(' + sidebar + ')'), 8000, 'Saved chat did not appear.');
  await evaluate(sidebar + '.click()');
  await eventually(() => evaluate(sidebar + '?.getAttribute("aria-current")==="true"'), 7000, 'Saved chat did not open.');
  await evaluate('document.querySelector("#model").click()');
  await eventually(() => evaluate('document.querySelector("#popover").textContent.includes("Fable 5.2")'),
    7000, 'Fable 5.2 is missing from the model menu.');
  await evaluate('document.querySelector("#prompt").focus()');
  await cdp.send('Input.insertText', { text: '/delegate fable 5.2: A disposable task.' });
  await evaluate('document.querySelector("#send").click()');
  await eventually(() => evaluate('document.querySelector("#notice").textContent.includes("настроенный SSH-сервер")'),
    7000, 'Delegation did not reject the invalid SSH connection.');
  assert.deepEqual((await readJson(indexPath)).sessions.map((entry) => entry.id), [chat.id, local.id]);
  assert.deepEqual(await readJson(historyPath), messages);
  await evaluate('document.querySelector("#prompt").select()');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  for (const menu of ['account', 'more']) {
    await evaluate(`document.querySelector("#${menu}").click()`);
    await evaluate('[...document.querySelectorAll("#popover button")].find(button=>button.textContent.trim()==="Использование").click()');
    await eventually(() => evaluate('document.querySelector("dialog").open && document.querySelector("#dialog-body").textContent.includes("Claude Code ещё не сообщил остаток лимитов")'),
      7000, `Usage in ${menu} did not show an honest empty state for the SSH connection.`);
    assert.ok(await evaluate('[...document.querySelectorAll("#dialog-body button")].some(button=>button.textContent==="Обновить" && !button.disabled)'));
    assert.deepEqual(await evaluate('[...document.querySelectorAll("#dialog-body button")].map(button=>button.textContent)'), ['Обновить']);
    await evaluate('document.querySelector("#dialog-close").click()');
  }
  await evaluate('document.querySelector("#account").click()');
  await evaluate('[...document.querySelectorAll("#popover button")].find(button=>button.textContent.trim().startsWith("Настройки")).click()');
  assert.ok(await evaluate('document.querySelector("#connection-full-access").checked === false'));
  await evaluate('document.querySelector("#dialog-close").click()');
  await evaluate('document.querySelector("#meter").click()');
  await eventually(() => evaluate('!document.querySelector("#compact-context").disabled'), 7000, 'Compaction was unavailable.');
  function clickAndWaitForSshError(button) {
    return evaluate(`new Promise((resolve) => {
      const notice = document.querySelector('#notice');
      const finish = (text) => { observer.disconnect(); clearTimeout(timer); resolve(text); };
      const observer = new MutationObserver(() => {
        if (!notice.hidden && notice.textContent.includes('SSH')) finish(notice.textContent);
      });
      const timer = setTimeout(() => finish(null), 12000);
      observer.observe(notice, { childList: true, characterData: true, subtree: true });
      (${button}).click();
    })`);
  }
  const historyFiles = (await readdir(join(profile, 'history'))).sort();
  assert.match(await clickAndWaitForSshError('document.querySelector("#compact-context")'), /SSH/);
  assert.deepEqual(await readJson(historyPath), messages);

  if (!await evaluate('document.querySelector("#context-panel").hidden')) await evaluate('document.querySelector("#meter").click()');
  await evaluate(sidebar + '.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))');
  const fork = '[...document.querySelectorAll("button")].find(button=>button.textContent.trim()==="Создать форк")';
  await eventually(() => evaluate('Boolean(' + fork + ') && !(' + fork + ').disabled'), 7000, 'Fork was unavailable.');
  assert.match(await clickAndWaitForSshError(fork), /SSH/);
  const index = await readJson(indexPath);
  assert.deepEqual(index.sessions.map((session) => session.id), [chat.id, local.id]);
  assert.ok(!index.sessions[0].forkOrigin);
  assert.deepEqual(await readJson(historyPath), messages);
  assert.deepEqual((await readdir(join(profile, 'history'))).sort(), historyFiles);
  console.log('PASS: packaged app preserves an existing chat and creates no fork when the saved SSH alias is invalid.');
  const localRow = 'document.querySelector(\'[data-session-id="' + local.id + '"]\')';
  await evaluate(localRow + '.click()');
  await eventually(() => evaluate(localRow + '?.getAttribute("aria-current")==="true"'), 7000, 'Saved Claudo chat did not open.');
  await evaluate('document.querySelector("#prompt").focus()');
  await cdp.send('Input.insertText', { text: '/rewind' });
  await evaluate('document.querySelector("#send").click()');
  await eventually(() => evaluate('[...document.querySelectorAll("button[data-fork-point]")].some(button=>button.textContent.includes("Earlier local answer."))'),
    7000, 'The packaged local history worker did not read an eligible rewind checkpoint.');
  await evaluate('document.querySelector("#dialog-close").click()');
  await evaluate('document.querySelector("#prompt").focus()');
  await cdp.send('Input.insertText', { text: '/rename Renamed locally' });
  await evaluate('document.querySelector("#send").click()');
  await eventually(async () => (await readJson(indexPath)).sessions.some((entry) => entry.id === local.id && entry.title === 'Renamed locally'),
    7000, 'The packaged local history worker did not rename the Claudo conversation.');
  const updatedTranscript = await readFile(join(project, local.id + '.jsonl'), 'utf8');
  assert.ok(updatedTranscript.trimEnd().split('\n').map(JSON.parse).some((entry) => entry.type === 'custom-title' && entry.customTitle === 'Renamed locally'));
  console.log('PASS: the packaged app reads a Claudo checkpoint and renames a local chat without the provider.');
} finally {
  cdp?.close();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    const exit = await Promise.race([closed.then(() => true), wait(3000).then(() => false)]);
    if (!exit) {
      child.kill('SIGKILL');
      await closed;
    }
  }
  await rm(root, { recursive: true, force: true });
}
