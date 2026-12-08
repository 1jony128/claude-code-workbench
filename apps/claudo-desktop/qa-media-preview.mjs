import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, reservePort, wait } from '../../scripts/perf/cdp.mjs';

if (process.platform !== 'darwin') throw new Error('Run this check on macOS.');
const packaged = process.argv[2];
const binary = packaged || fileURLToPath(new URL('../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-media-preview-qa-')));
const cwd = join(root, 'project');
const outside = join(root, 'not-in-project');
const profile = join(root, 'profile');
const appModule = new URL('./main.mjs', import.meta.url).href;
let child, closed, cdp, guest;
const hits = [];
const outsideSite = createServer((request, reply) => {
  hits.push(request.url);
  reply.end('<title>Normal web fixture</title><p>Normal page</p>');
});

async function until(check, label, timeout = 10000) {
  const end = Date.now() + timeout;
  do {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      // DevTools can list a newly navigated target before V8 has its document context.
      if (!/Cannot find default execution context|Execution context was destroyed/.test(error.message)) throw error;
    }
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
  await mkdir(cwd);
  await mkdir(outside);
  await mkdir(join(cwd, 'Готовые видео'));
  await mkdir(join(profile, 'history'), { recursive: true });
  const commands = (color) => color + ' rg 0 0 300 200 re f';
  const pdfStream = (color) => '<< /Length ' + commands(color).length + ' >>\nstream\n' + commands(color) + '\nendstream';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Annots [7 0 R] >>',
    pdfStream('0 0 1'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 6 0 R >>',
    pdfStream('0 1 0'),
    '<< /Type /Annot /Subtype /Link /Rect [20 20 280 180] /A << /S /URI /URI (' + webAddress + '/document-link) >> >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (const [index, item] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += (index + 1) + ' 0 obj\n' + item + '\nendobj\n';
  }
  const xref = pdf.length;
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' +
    offsets.map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  await writeFile(join(cwd, 'report.pdf'), pdf);
  await writeFile(join(outside, 'outside.pdf'), pdf);
  await copyFile(fileURLToPath(new URL('./test/fixtures/preview-video.mp4', import.meta.url)), join(cwd, 'clip.mp4'));
  await copyFile(join(cwd, 'clip.mp4'), join(cwd, 'Готовые видео', 'episode-old_draft.mp4'));
  await writeFile(join(cwd, 'frame.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGxoAAAAASUVORK5CYII=', 'base64'));
  await copyFile(join(cwd, 'frame.png'), join(outside, 'outside.png'));
  const chat = { id: randomUUID(), title: 'Disposable media preview chat', cwd, model: 'claude-sonnet-5-5',
    mode: 'manual', effort: 'medium', directories: [], resumable: false, updated: Date.now() };
  if (process.env.QA_PREVIEW_SSH === '1') Object.assign(chat, {
    provider: 'ssh', sshAlias: 'fixture-only', sshHostId: '4'.repeat(64), sshMode: 'plan',
  });
  const reply = { id: randomUUID(), type: 'assistant',
    text: '![Frame](frame.png)\n\nOpen [the report](report.pdf), [the video](clip.mp4), or [a file outside](' +
      join(outside, 'outside.pdf').replaceAll(' ', '%20') + ').\n\n' +
      '![Outside](' + join(outside, 'outside.png').replaceAll(' ', '%20') + ') ' +
      '![Remote](http://127.0.0.1:' + outsideSite.address().port + '/remote.png)' };
  if (process.env.QA_MOVED_MEDIA === '1') reply.text = 'Черновик: [видео](renders/old_draft.mp4).';
  const sent = { id: randomUUID(), type: 'user', text: 'My clip',
    attachments: [{ id: randomUUID(), name: 'clip.mp4', previewPath: 'clip.mp4' }] };
  const second = { ...chat, id: randomUUID(), title: 'Another chat' };
  await writeFile(join(profile, 'sessions.json'), JSON.stringify({ sessions: [chat, second], cwd }));
  await writeFile(join(profile, 'history', chat.id + '.json'), JSON.stringify([reply]));
  await writeFile(join(profile, 'history', second.id + '.json'), JSON.stringify([sent]));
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
  const page = await until(async () => (await targets()).find((target) => target.url === 'claudo-desktop://app/'), 'Preview QA app did not open', 30_000);
  cdp = new CdpClient(page.webSocketDebuggerUrl);
  await cdp.connect();
  const read = readFrom(cdp);
  const q = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const ref = (text) => `[...document.querySelectorAll('#records .record-reference')].find((item) => item.textContent===${JSON.stringify(text)})`;
  const button = (text) => `[...document.querySelectorAll('.workbench-content button')].find((item) => item.textContent.trim()===${JSON.stringify(text)} && !item.disabled && item.getClientRects().length)`;
  await until(() => read('!!' + q('.session-row')), 'Chat fixture did not appear');
  await read('[...document.querySelectorAll(".session-row")].find((row) => row.textContent.includes("Disposable media")).click()');
  if (process.env.QA_MOVED_MEDIA === '1') {
    await until(() => read('document.querySelector("#records").textContent.includes("renders/old_draft.mp4") || !!document.querySelector("#records video")'), 'Missing citation was not rendered');
    const before = await until(() => read('document.querySelector("#records .chat-media")?.textContent.includes("Повторить")'), 'Missing citation did not show a failure');
    assert.ok(before);
    const find = `[...document.querySelectorAll('#records .chat-media button')].find((item) => item.textContent === 'Найти в проекте')`;
    assert.equal(await read('Boolean(' + find + ')'), true, 'A moved clip cannot be found from its failed preview');
    await read(find + '.click()');
    const candidate = `[...document.querySelectorAll('#records .chat-media button')].find((item) => item.textContent.includes('episode-old_draft.mp4'))`;
    await until(() => read('Boolean(' + candidate + ')'), 'Renamed clip was not offered');
    await read(candidate + '.click()');
    await until(() => read(q('#records .chat-media video') + '?.duration === 4'), 'Recovered in-chat video did not load');
    await read(ref('Готовые видео/episode-old_draft.mp4') + '.click()');
    await until(async () => (await targets()).find((target) => decodeURI(target.url).endsWith('/Готовые видео/episode-old_draft.mp4')), 'Recovered reference did not open the preview tab');
    console.log('PASS moved media recovery');
  } else {
    await until(() => read('!!(' + ref('the report') + ')'), 'Cited PDF link did not appear');
    await until(() => read(q('#records .chat-media img') + '?.naturalWidth === 1'), 'No inline image loaded');
    const inlineVideo = q('#records .chat-media video');
    await until(() => read(inlineVideo + '?.duration === 4'), 'No inline video loaded');
    if (process.env.QA_CHAT_MEDIA_SCREENSHOT) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(process.env.QA_CHAT_MEDIA_SCREENSHOT, Buffer.from(shot.data, 'base64'));
    }
    assert.equal(await read(inlineVideo + '.paused'), true, 'Inline video must not autoplay');
    const inlinePlaying = await cdp.send('Runtime.evaluate', { userGesture: true, awaitPromise: true, returnByValue: true,
      expression: inlineVideo + '.play().then(() => !' + inlineVideo + '.paused)' });
    assert.equal(inlinePlaying.result.value, true);
    await read(inlineVideo + '.pause(); ' + inlineVideo + '.currentTime = 3');
    await until(() => read('!' + inlineVideo + '.seeking && ' + inlineVideo + '.currentTime > 2.9'), 'Inline video failed to seek');
    await read('document.querySelector("#records .chat-media:last-of-type")?.scrollIntoView()');
    await until(() => read('document.querySelector("#records").textContent.includes("Не удалось открыть предпросмотр: Outside")'), 'Out-of-project inline image was not refused');
    assert.equal(await read('document.querySelectorAll("#records .chat-media").length'), 3, 'Remote images must not get a preview');
    assert.equal((await targets()).length, 1, 'Inline media must not open a browser tab');
    await read('globalThis.playingVideo = ' + inlineVideo + '; [...document.querySelectorAll(".session-row")].find((row) => row.textContent.includes("Another chat")).click()');
    await until(() => read('!globalThis.playingVideo.isConnected && globalThis.playingVideo.paused && !globalThis.playingVideo.hasAttribute("src")'), 'Switching chats did not release the inline video');
    await until(() => read(q('#records .record.user .chat-media video') + '?.duration === 4'), 'Sent project video did not get a player');
    await read('[...document.querySelectorAll(".session-row")].find((row) => row.textContent.includes("Disposable media")).click()');
    await until(() => read('!!(' + ref('the report') + ')'), 'Cited PDF link did not reappear');
    await read(ref('the report') + '.click()');
    const document = await until(async () => (await targets()).find((target) => target.url.endsWith('/report.pdf')), 'PDF did not open');
    assert.match(document.url, /^claude-local-preview:/);
    guest = new CdpClient(document.webSocketDebuggerUrl);
    await guest.connect();
    const pdfFrame = await until(async () => {
      const { targetInfos } = await guest.send('Target.getTargets');
      return targetInfos.find((target) => target.url.startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'));
    }, 'Chromium did not mount the PDF viewer');
    assert.ok(pdfFrame.targetId);
    const readPdf = readFrom(guest);
    // Click inside the first page's visible link annotation; preview must not leave the project.
    await wait(600);
    const point = await readPdf('({ x: Math.round(innerWidth * 0.77), y: Math.round(innerHeight * 0.22) })');
    for (const type of ['mousePressed', 'mouseReleased']) {
      await guest.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    }
    await wait(150);
    assert.equal(await readPdf('location.href'), document.url);
    const proofMode = process.env.QA_MEDIA_PDF_SCREENSHOT;
    if (proofMode) {
      await wait(600);
      const shot = await guest.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(proofMode, Buffer.from(shot.data, 'base64'));
    }
    assert.equal(await read(q('.workbench-address') + '.value'), 'report.pdf');
    assert.equal(await read('!!(' + button('Включить JavaScript') + ')'), false, 'PDF must not expose the HTML script toggle');
    guest.close();
    guest = undefined;

    await read(ref('the video') + '.click()');
    const video = await until(async () => (await targets()).find((target) => target.url.endsWith('/clip.mp4')), 'Video did not open');
    guest = new CdpClient(video.webSocketDebuggerUrl);
    await guest.connect();
    const readGuest = readFrom(guest);
    await until(() => readGuest("document.querySelector('video')?.duration === 4 && document.querySelector('video').videoWidth === 64"),
      'The video player did not load metadata from the file');
    const playing = await guest.send('Runtime.evaluate', { userGesture: true, awaitPromise: true, returnByValue: true,
      expression: 'document.querySelector("video").play().then(() => !document.querySelector("video").paused)' });
    assert.equal(playing.result.value, true, 'Video should play when the user requests it');
    await readGuest("document.querySelector('video').pause(); document.querySelector('video').currentTime = 3");
    await until(() => readGuest("!document.querySelector('video').seeking && document.querySelector('video').currentTime > 2.9"),
      'The video failed to seek using byte ranges');
    assert.equal(await read(q('.workbench-address') + '.value'), 'clip.mp4');

    await read(ref('a file outside') + '.click()');
    await until(() => read(q('.workbench-error') + '?.textContent.includes("вне рабочей папки")'), 'Out-of-project media was not refused');
    assert.equal((await targets()).some((target) => target.url.endsWith('/outside.pdf')), false);
    assert.deepEqual(hits, [], 'Preview reached a file or URI outside the approved project');
    console.log('PASS: Chat shows images and plays/seeks inline video without opening a tab; switching chats releases playback. Browser PDF and video still work. External media was not fetched.');
  }
} finally {
  guest?.close();
  cdp?.close();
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
