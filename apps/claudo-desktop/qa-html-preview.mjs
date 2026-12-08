import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, reservePort, wait } from '../../scripts/perf/cdp.mjs';

if (process.platform !== 'darwin') throw new Error('Run this check on macOS.');
const packaged = process.argv[2];
const binary = packaged || fileURLToPath(new URL('../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-file-preview-qa-')));
const cwd = join(root, 'project');
const outside = join(root, 'not-in-project');
const profile = join(root, 'profile');
const appModule = new URL('./main.mjs', import.meta.url).href;
let child, closed, cdp, guest;
const hits = [];
const udp = createSocket('udp4');
let udpHits = 0;
udp.on('message', () => { udpHits++; });
const outsideSite = createServer((request, reply) => {
  hits.push(request.url);
  reply.end('<title>Normal web fixture</title><p>Normal page</p>');
});

async function until(check, label, timeout = 10000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await wait(60);
  } while (Date.now() < end);
  throw new Error(label);
}

const readFrom = (client) => async (expression) => {
  const response = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
  return response.result?.value;
};

try {
  outsideSite.listen(0, '127.0.0.1');
  await once(outsideSite, 'listening');
  const webAddress = 'http://127.0.0.1:' + outsideSite.address().port;
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  await mkdir(join(cwd, 'assets'), { recursive: true });
  await mkdir(join(cwd, 'docs'));
  await mkdir(outside);
  await mkdir(join(profile, 'history'), { recursive: true });
  const html = join(cwd, 'docs', 'report.html');
  await writeFile(html, `<!doctype html><meta charset="utf-8"><title>Local HTML fixture</title>
    <link rel="stylesheet" href="../assets/report.css">
    <img id="local-image" src="../assets/report.svg">
    <img id="network-image" src="${webAddress}/embedded.png">
    <img id="outside-image" src="../assets/escaped.svg">
    <p id="proof">Local content</p><p id="external-script">Not running</p>
    <a id="offsite" href="${webAddress}/navigate">External destination</a>
    <script>
      document.querySelector('#proof').textContent = 'Inline script running';
      fetch(${JSON.stringify(webAddress + '/fetch')}).then(() => {}).catch(() => {
        document.documentElement.dataset.network = 'blocked';
      });
      const peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${udp.address().port}' }] });
      peer.createDataChannel('fixture');
      peer.createOffer().then((offer) => peer.setLocalDescription(offer)).then(() => {
        document.documentElement.dataset.peer = 'attempted';
      });
      setTimeout(() => peer.close(), 900);
    </script><script src="../assets/report.js"></script>`);
  await writeFile(join(cwd, 'assets', 'report.css'), '#proof { color: rgb(1, 180, 90); }');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"><path fill="blue" d="M0 0h12v8z"/></svg>';
  await writeFile(join(cwd, 'assets', 'report.svg'), svg);
  await writeFile(join(outside, 'escaped.svg'), svg);
  await symlink(join(outside, 'escaped.svg'), join(cwd, 'assets', 'escaped.svg'));
  await writeFile(join(cwd, 'assets', 'report.js'), 'document.querySelector("#external-script").textContent = "Local script running";');
  await writeFile(join(outside, 'outside.html'), '<title>Out-of-project HTML</title>');
  const chat = { id: randomUUID(), title: 'Disposable HTML preview chat', cwd, model: 'claude-sonnet-5-5',
    mode: 'manual', effort: 'medium', directories: [], resumable: false, updated: Date.now() };
  if (process.env.QA_PREVIEW_SSH === '1') Object.assign(chat, {
    provider: 'ssh', sshAlias: 'fixture-only', sshHostId: '4'.repeat(64), sshMode: 'plan',
  });
  const reply = { id: randomUUID(), type: 'assistant',
    text: 'Open [the report](docs/report.html), [its source](docs/report.html#L2), or [a file outside](' +
      join(outside, 'outside.html').replaceAll(' ', '%20') + ').' };
  await writeFile(join(profile, 'sessions.json'), JSON.stringify({ sessions: [chat], cwd }));
  await writeFile(join(profile, 'history', chat.id + '.json'), JSON.stringify([reply]));
  if (!packaged) {
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', main: 'entry.mjs' }));
    await writeFile(join(root, 'entry.mjs'), 'await import(' + JSON.stringify(appModule) + ');');
  }
  const debug = await reservePort();
  child = spawn(binary, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + debug, ...(packaged ? [] : [root])],
    { env: { ...process.env, CODE_WORKBENCH_PROFILE: profile, CLAUDO_API_KEY: '' }, stdio: 'ignore' });
  closed = once(child, 'close');
  void closed.catch(() => {});
  const targets = async () => {
    const reply = await fetch('http://127.0.0.1:' + debug + '/json/list', { signal: AbortSignal.timeout(1000) }).catch(() => null);
    return reply?.ok ? reply.json() : [];
  };
  const page = await until(async () => (await targets()).find((target) => target.url === 'claudo-desktop://app/'), 'Preview QA app did not open');
  cdp = new CdpClient(page.webSocketDebuggerUrl);
  await cdp.connect();
  const read = readFrom(cdp);
  const q = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const ref = (text) => `[...document.querySelectorAll('#records .record-reference')].find((item) => item.textContent===${JSON.stringify(text)})`;
  const button = (text) => `[...document.querySelectorAll('.workbench-content button')].find((item) => item.textContent.trim()===${JSON.stringify(text)} && !item.disabled && item.getClientRects().length)`;
  await until(() => read('!!' + q('.session-row')), 'Chat fixture did not appear');
  await read(q('.session-row') + '.click()');
  await until(() => read('!!(' + ref('the report') + ')'), 'Cited HTML link did not appear');
  await read(ref('the report') + '.click()');
  let preview = await until(async () => (await targets()).find((target) => target.title === 'Local HTML fixture'), 'HTML was not loaded in the Browser pane');
  assert.match(preview.url, /^claude-local-preview:/);
  guest = new CdpClient(preview.webSocketDebuggerUrl);
  await guest.connect();
  let readGuest = readFrom(guest);
  await until(() => readGuest('getComputedStyle(' + q('#proof') + ').color === "rgb(1, 180, 90)" && ' + q('#local-image') + '.naturalWidth === 12'),
    'Preview did not load same-project CSS and image assets');
  assert.equal(await readGuest(q('#proof') + '.textContent'), 'Local content');
  assert.equal(await readGuest(q('#external-script') + '.textContent'), 'Not running');
  assert.equal(await readGuest(q('#outside-image') + '.naturalWidth'), 0);
  assert.deepEqual(await readGuest('({ bridge: typeof window.claudo, node: typeof require })'), { bridge: 'undefined', node: 'undefined' });
  assert.equal(await read(q('.workbench-address') + '.value'), 'docs/report.html');
  await until(() => read('!!(' + button('Включить JavaScript') + ')'), 'Missing script opt-in');
  async function switchScripts(label) {
    const previous = preview;
    await read(button(label) + '.click()');
    await until(async () => !(await targets()).some((target) => target.id === previous.id),
      'Changing script mode must destroy the original document');
    preview = await until(async () => (await targets()).find((target) => target.title === 'Local HTML fixture' && target.id !== previous.id),
      'The preview did not reopen after changing script mode');
    assert.notEqual(new URL(preview.url).host, new URL(previous.url).host);
    guest.close();
    guest = new CdpClient(preview.webSocketDebuggerUrl);
    await guest.connect();
    readGuest = readFrom(guest);
  }
  await switchScripts('Включить JavaScript');
  await until(() => readGuest(q('#proof') + '?.textContent === "Inline script running" && ' +
    q('#external-script') + '?.textContent === "Local script running" && document.documentElement.dataset.network === "blocked"'),
  'Local scripts did not run in the isolated preview');
  await readGuest(q('#offsite') + '.click()');
  await until(() => readGuest('document.documentElement.dataset.peer === "attempted"'), 'The network-isolation check never attempted WebRTC');
  await wait(1000);
  assert.equal(udpHits, 0, 'The local preview attempted a UDP request');
  assert.equal(await readGuest('location.href'), preview.url);
  assert.deepEqual(hits, [], 'The local preview attempted a network request');
  await until(() => read('!!(' + button('Выключить JavaScript') + ')'), 'Missing script opt-out');
  await switchScripts('Выключить JavaScript');
  await until(() => readGuest(q('#proof') + '?.textContent === "Local content"'), 'Local scripts still ran after being disabled');

  await read(ref('its source') + '.click()');
  await until(() => read(q('.workbench-tools') + '?.textContent.includes("Строка 2")'), 'A cited source line should still open the Files pane');
  await read(ref('a file outside') + '.click()');
  await until(() => read(q('.workbench-error') + '?.textContent.includes("вне рабочей папки")'), 'An outside file was not rejected');
  assert.equal((await targets()).some((target) => target.title === 'Out-of-project HTML'), false);

  await read(q('[aria-label="Новая вкладка браузера"]') + '.click()');
  await read(q('.workbench-address') + '.value=' + JSON.stringify(webAddress + '/normal'));
  await read(q('.workbench-browser form') + '.requestSubmit()');
  await until(async () => (await targets()).some((target) => target.title === 'Normal web fixture'), 'The normal Browser partition lost access to a manually entered address');
  assert.deepEqual(hits.filter((hit) => hit !== '/favicon.ico'), ['/normal']);
  console.log('PASS: HTML opens with local CSS and images; scripts are opt-in; network, out-of-project paths, and host IPC stay blocked.');
} finally {
  guest?.close();
  cdp?.close();
  try { udp.close(); } catch { /* The socket was not bound. */ }
  outsideSite.close();
  outsideSite.closeAllConnections();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    if (!await Promise.race([closed.then(() => true), wait(3000).then(() => false)])) {
      child.kill('SIGKILL');
      await closed;
    }
  }
  await rm(root, { recursive: true, force: true });
}
