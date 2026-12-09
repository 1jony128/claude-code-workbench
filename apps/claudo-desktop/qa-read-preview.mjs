import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { CdpClient, reservePort, wait } from '../../scripts/perf/cdp.mjs';

const electron = fileURLToPath(new URL('../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'workbench-read-preview-')));
const cwd = join(root, 'project');
const profile = join(root, 'profile');
const pathOnly = join(root, 'path-only.png');
const resultPath = join(root, 'already-removed.png');
const release = join(root, 'finish');
const png = (() => {
  const width = 300, height = 150;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const chunk = (type, data) => {
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)]);
    bytes.writeUInt32BE(data.length, 0);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const stride = 1 + width * 3;
  const pixels = Buffer.alloc(height * stride);
  const stripes = [[28, 61, 93], [58, 114, 147], [129, 199, 186], [244, 194, 110]];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    pixels.set(stripes[Math.floor(x / 75)], y * stride + 1 + x * 3);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
})();
let child, closed, cdp;
const until = async (probe, message) => {
  for (let i = 0; i < 160; i++) {
    const value = await probe();
    if (value) return value;
    await wait(50);
  }
  throw new Error(message);
};

try {
  await mkdir(cwd);
  await mkdir(profile);
  await writeFile(pathOnly, Buffer.from(png, 'base64'));
  const entry = { id: randomUUID(), cwd, title: 'Preview fixture', provider: 'claudo', model: 'claude-sonnet-5-5',
    mode: 'manual', effort: 'medium', directories: [], resumable: false, updated: Date.now() };
  const sibling = { ...entry, id: randomUUID(), title: 'Other fixture' };
  await writeFile(join(profile, 'sessions.json'), JSON.stringify({ cwd, sessions: [entry, sibling] }));
  await writeFile(join(root, 'package.json'), '{"type":"module","main":"entry.mjs"}');
  const blocks = [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
    { type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: png } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
    { type: 'text', text: 'Path only' },
  ];
  const frames = [resultPath, 'svg.svg', 'failed.png', pathOnly].flatMap((file_path, i) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', id: 'tool-' + i, input: { file_path } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-' + i, is_error: i === 2, content: [blocks[i]] }] } },
  ]);
  const laterReads = process.env.QA_READ_PREVIEW_EVICTION === '1' ? Array.from({ length: 32 }, (_, i) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', id: 'later-' + i, input: { file_path: 'later.png' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'later-' + i, content: [blocks[0]] }] } },
  ]).flat() : [];
  const fixture = join(root, 'cli.mjs');
  await writeFile(fixture, `
    import { access } from 'node:fs/promises';
    import { createInterface } from 'node:readline';
    import { setTimeout as wait } from 'node:timers/promises';
    const send = (value) => console.log(JSON.stringify({ session_id: ${JSON.stringify(entry.id)}, ...value }));
    for await (const line of createInterface({ input: process.stdin })) {
      if (JSON.parse(line).type !== 'user') continue;
      send({ type: 'system', subtype: 'init' });
      for (const event of ${JSON.stringify(frames)}) send(event);
      while (!await access(${JSON.stringify(release)}).then(() => true, () => false)) await wait(50);
      for (const event of ${JSON.stringify(laterReads)}) send(event);
      send({ type: 'assistant', message: { content: [{ type: 'text', text: 'Final fixture response' }] } });
      send({ type: 'result', subtype: 'success', is_error: false });
      break;
    }
  `);
  await writeFile(join(root, 'entry.mjs'), `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = cp.spawn;
    cp.spawn = (program, args, options) => args[0] === '--print'
      ? spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(fixture)}], options)
      : spawn(program, args, options);
    syncBuiltinESMExports();
    await import(${JSON.stringify(new URL('./main.mjs', import.meta.url).href)});
  `);
  const port = await reservePort();
  child = spawn(electron, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port, root],
    { env: { ...process.env, CODE_WORKBENCH_PROFILE: profile, CLAUDO_API_KEY: 'offline-read-fixture' }, stdio: 'ignore' });
  closed = once(child, 'close');
  const address = await until(async () => {
    const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(700) }).catch(() => null);
    return response?.ok && (await response.json()).find((page) => page.url === 'claudo-desktop://app/')?.webSocketDebuggerUrl;
  }, 'Preview fixture app did not launch');
  cdp = new CdpClient(address);
  await cdp.connect();
  const read = async (expression) => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const select = async (id) => {
    const query = 'document.querySelector(' + JSON.stringify('.session-row[data-session-id="' + id + '"]') + ')';
    await until(() => read('!!' + query), 'Fixture chat is missing');
    await read(query + '.click()');
    await until(() => read(query + '.getAttribute("aria-current") === "true"'), 'Fixture chat did not open');
  };
  await select(entry.id);
  await read(`(() => {
    const field = document.querySelector('#prompt');
    field.value = 'Show the image returned by Read';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#send').click();
  })()`);
  await until(() => read("document.querySelectorAll('#records .record.tool').length === 4"), 'Read results did not arrive');
  const checkPreview = () => read(`(() => {
    const images = [...document.querySelectorAll('#records .record.tool img')];
    return images.length === 1 && images[0].naturalWidth === 300 && !images[0].closest('details') && images[0].getClientRects().length > 0;
  })()`);
  await until(checkPreview, 'Image returned by Read is not visible before the final reply');
  if (process.env.QA_READ_PREVIEW_SCREENSHOT) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(process.env.QA_READ_PREVIEW_SCREENSHOT, Buffer.from(shot.data, 'base64'));
  }
  assert.equal(await read("document.querySelector('#records').textContent.includes('Final fixture response')"), false);
  assert.equal(await access(resultPath).then(() => true, () => false), false);
  const original = await read("document.querySelector('#records .record.tool img').src");
  await select(sibling.id);
  await until(() => read("!document.querySelector('#records .record.tool')"), 'Preview leaked into another chat');
  assert.equal(await read(`new Promise(resolve => {
    const url = new URL(${JSON.stringify(original)});
    url.searchParams.set('chat', ${JSON.stringify(sibling.id)});
    const image = new Image();
    image.onload = () => resolve(false);
    image.onerror = () => resolve(true);
    image.src = url.href;
  })`), true, 'An image from another chat was readable');
  await select(entry.id);
  await until(checkPreview, 'Preview disappeared when reopening the chat');
  await writeFile(release, '');
  await until(() => read("document.querySelector('#records').textContent.includes('Final fixture response')"), 'Fixture did not finish');
  if (laterReads.length) {
    await until(() => read(`document.querySelectorAll('#records .record.tool img').length === 32 &&
      ![...document.querySelectorAll('#records .record.tool img')].some(image => image.src === ${JSON.stringify(original)})`),
    'Evicted preview stayed in the renderer');
  } else {
    await until(checkPreview, 'Preview disappeared after the final response');
  }
  const saved = await until(async () => {
    const value = await readFile(join(profile, 'history', entry.id + '.json'), 'utf8');
    return value.includes('Final fixture response') && value;
  }, 'Completed response was not saved');
  assert.ok(!saved.includes(png) && !saved.includes('toolImage'));
  console.log('PASS live Read preview, chat isolation, text fallback, and unchanged on-disk history' +
    (laterReads.length ? '; older image was released from the renderer' : '') + '.');
} finally {
  cdp?.close();
  if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  await closed;
  await rm(root, { recursive: true, force: true });
}
