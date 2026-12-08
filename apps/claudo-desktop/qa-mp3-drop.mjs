import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, reservePort, wait } from '../../scripts/perf/cdp.mjs';

const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-mp3-drop-')));
const cwd = join(root, 'project');
const profile = join(root, 'profile');
const audio = join(root, 'recording.mp3');
const untouched = join(cwd, 'recording.mp3');
const inProject = join(cwd, 'original.mp3');
const declined = join(root, 'declined.mp3');
const packaged = process.argv[2];
const binary = packaged || fileURLToPath(new URL('../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url));
const appModule = new URL('./main.mjs', import.meta.url).href;
let child, closed, cdp;
async function until(check, label, timeout = 7000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await wait(60);
  } while (Date.now() < end);
  throw new Error(label);
}

try {
  await mkdir(cwd);
  await mkdir(profile);
  const bytes = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64]);
  await Promise.all([audio, inProject, declined].map((path) => writeFile(path, bytes)));
  await writeFile(untouched, 'must not be overwritten');
  const chat = { id: randomUUID(), title: 'Disposable SSH chat', cwd, model: 'claude-sonnet-5-5',
    mode: 'manual', effort: 'medium', directories: [], resumable: false, updated: Date.now(),
    provider: 'ssh', sshAlias: 'fixture-only', sshHostId: '4'.repeat(64), sshMode: 'plan' };
  const localChat = { ...chat, id: randomUUID(), title: 'Disposable Claudo chat', provider: 'claudo' };
  await writeFile(join(profile, 'sessions.json'), JSON.stringify({ sessions: [chat, localChat], cwd }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', main: 'entry.mjs' }));
  await writeFile(join(root, 'entry.mjs'), `
    import {dialog} from 'electron';
    dialog.showMessageBox = async (_window, options) => {
      if (!options.buttons.includes('Скопировать')) throw new Error('Unexpected native dialog');
      return {response: options.detail.includes('declined.mp3') ? 0 : 1};
    };
    await import(${JSON.stringify(appModule)});
  `);
  const port = await reservePort();
  child = spawn(binary, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port, ...(packaged ? [] : [root])],
    { env: { ...process.env, CODE_WORKBENCH_PROFILE: profile, CLAUDO_API_KEY: 'offline-fixture' }, stdio: 'ignore' });
  closed = once(child, 'close');
  void closed.catch(() => {});
  const page = await until(async () => {
    const reply = await fetch('http://127.0.0.1:' + port + '/json/list').catch(() => null);
    return reply?.ok && (await reply.json()).find((target) => target.url === 'claudo-desktop://app/');
  }, 'MP3 test app did not open');
  cdp = new CdpClient(page.webSocketDebuggerUrl);
  await cdp.connect();
  const read = async (expression) => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const select = async (title) => {
    await until(() => read(`[...document.querySelectorAll('.session-row')].some(row=>row.textContent.includes(${JSON.stringify(title)}))`), 'No fixture chats');
    await read(`[...document.querySelectorAll('.session-row')].find(row=>row.textContent.includes(${JSON.stringify(title)})).click()`);
    await until(() => read(`document.querySelector('#session-title').textContent.includes(${JSON.stringify(title)})`), 'Chat did not open');
  };
  const drop = async (path, target = '#scroll') => {
    const { x, y } = await read(`(() => {const r=document.querySelector('${target}').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    const data = { items: [], files: Array.isArray(path) ? path : [path], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x, y, data });
  };
  const attachment = (name) => read(`document.querySelector('#attachments').textContent.includes(${JSON.stringify(name)})`);
  await select('Disposable SSH chat');
  await drop(inProject);
  await until(() => attachment('original.mp3'), 'Dropping MP3 on the conversation did not add it');
  let copies = [];
  if (!packaged) {
    await drop(audio, '#composer');
    await until(() => attachment('recording'), 'Approved external MP3 did not enter the SSH draft');
    copies = (await readdir(cwd)).filter((name) => name.startsWith('recording') && name !== 'recording.mp3');
    assert.equal(copies.length, 1, 'Import should keep the existing file');
    assert.deepEqual(await readFile(join(cwd, copies[0])), bytes, 'Imported bytes must match the selected file');
    assert.equal(await readFile(untouched, 'utf8'), 'must not be overwritten');
    await drop(declined);
    await wait(300);
    assert.equal(await attachment('declined.mp3'), false, 'Declining an import should not attach the file');
    assert.equal((await readdir(cwd)).includes('declined.mp3'), false);
    const fillers = Array.from({ length: 10 }, (_, i) => join(cwd, 'file-' + i + '.txt'));
    await Promise.all(fillers.map((file) => writeFile(file, 'fixture')));
    await drop(fillers);
    await until(() => read("document.querySelectorAll('#attachments .attachment').length === 12"), 'Failed to fill the draft');
    await drop(audio);
    await until(() => read("document.querySelector('#notice').textContent.includes('уже 12 вложений')"), 'Full draft did not reject the drop');
    assert.deepEqual((await readdir(cwd)).filter((name) => name.startsWith('recording')), ['recording.mp3', ...copies].sort(),
      'A full draft must not copy an external MP3');
  }
  await select('Disposable Claudo chat');
  await drop(audio);
  await until(() => attachment('recording.mp3'), 'Claudo failed to attach original MP3 by path');
  assert.deepEqual((await readdir(cwd)).filter((name) => name.startsWith('recording')), ['recording.mp3', ...copies].sort());
  console.log(packaged ? 'PASS: native MP3 drop works in packaged SSH and Claudo chat surfaces.'
    : 'PASS: native file drop reaches both chat surfaces; SSH imports approved external MP3 without overwriting; cancellation is inert and Claudo keeps the original path.');
} finally {
  cdp?.close();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    if (!await Promise.race([closed.then(() => true), wait(3000).then(() => false)])) {
      child.kill('SIGKILL');
      await closed;
    }
  }
  await rm(root,{ recursive: true, force: true });
}
