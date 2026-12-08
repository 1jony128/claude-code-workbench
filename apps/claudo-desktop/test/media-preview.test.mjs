import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { previewAddress } from '../html-preview.mjs';
import { byteRange, findChatMedia, inspectMediaPreview, mediaFileResponse, mediaPreviewResponse } from '../media-preview.mjs';
import { parseChatReference } from '../ui/chat-reference.mjs';
import { chatMediaType, previewType } from '../ui/preview-kind.mjs';

const token = '4eecd418-c9b4-4d7b-b1b5-706dae62dfe4';
const address = (path) => previewAddress(token, path);

test('validates single closed, open-ended, and suffix byte ranges', () => {
  for (const [value, expected] of [['bytes=0-9', [0, 9]], ['bytes=9-99', [9, 19]],
    ['bytes=11-', [11, 19]], ['bytes=-10', [10, 19]], ['bytes=-120', [0, 19]]]) {
    const { start, end } = byteRange(value, 20);
    assert.deepEqual([start, end], expected);
  }
  for (const bad of [null, 'bytes=5-3', 'bytes=20-', 'bytes=-0', 'bytes=-', 'bytes=1-2,3-4',
    'bytes=-9999999999999999', 'frames=1-8']) assert.equal(byteRange(bad, 20), null, bad);
});

test('accepts named media links but keeps explicit source locations', () => {
  assert.deepEqual(parseChatReference('clip.mp4', { inlineCode: true }), { kind: 'file', path: 'clip.mp4' });
  assert.deepEqual(parseChatReference('frame.PNG'), { kind: 'file', path: 'frame.PNG' });
  assert.deepEqual(parseChatReference('assets\\clip.mp4', { inlineCode: true }), { kind: 'file', path: 'assets/clip.mp4' });
  assert.deepEqual(parseChatReference('C:\\My project\\clip.mp4', { inlineCode: true }), { kind: 'file', path: 'C:/My project/clip.mp4' });
  assert.deepEqual(parseChatReference('file:///C:/My%20project/clip.mp4'), { kind: 'file', path: 'C:/My project/clip.mp4' });
  assert.deepEqual(chatMediaType('frame.PNG'), { kind: 'image', mime: 'image/png' });
  assert.equal(chatMediaType('script.svg'), null);
  assert.deepEqual(parseChatReference('report.PDF'), { kind: 'file', path: 'report.PDF' });
  assert.deepEqual(previewType('an archive.webm'), { kind: 'video', mime: 'video/webm' });
  assert.equal(previewType('recording.txt'), null);
  assert.deepEqual(parseChatReference('report.pdf:10'), { kind: 'file', path: 'report.pdf', line: 10, column: 1 });
});

test('streams only the verified selected file and returns accurate range/HEAD responses', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-media-stream-qa-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const document = 'clip.mp4';
  const filepath = join(root, document);
  await writeFile(filepath, '0123456789');
  await writeFile(join(root, 'second.mp4'), 'separate file');
  const revision = await inspectMediaPreview(root, document, 'video');
  const selected = { root, document, token, revision, kind: 'video', mime: 'video/mp4' };
  const loader = (params, file = document, stream = true) => mediaPreviewResponse(selected,
    new Request(address(file) + (stream ? '?stream=1' : ''), params));
  const html = await loader({}, document, false);
  assert.match(await html.text(), /<video controls playsinline preload="metadata"/);
  assert.match(html.headers.get('content-security-policy'), /default-src 'none'/);
  const suffix = await loader({ headers: { range: 'bytes=-3' } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes 7-9/10');
  assert.equal(await suffix.text(), '789');
  const head = await loader({ method: 'HEAD', headers: { range: 'bytes=2-5' } });
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-length'), '4');
  assert.equal(head.body, null);
  const invalid = await loader({ headers: { range: 'bytes=50-' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */10');
  assert.equal((await loader({}, 'second.mp4')).status, 404);
  assert.equal((await loader({ method: 'POST' })).status, 404);
  const controller = new AbortController();
  controller.abort();
  assert.equal((await loader({ signal: controller.signal })).status, 404);
  await writeFile(join(root, 'replacement.mp4'), '2200');
  await rename(join(root, 'replacement.mp4'), filepath);
  assert.equal((await loader({})).status, 409);
});

test('offers moved files without opening a different project or following links', async (t) => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'claude-media-search-qa-')));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'project');
  await mkdir(join(root, 'renders'), { recursive: true });
  await mkdir(join(root, 'copies'));
  await mkdir(join(root, 'node_modules'));
  await writeFile(join(root, 'copies', 'episode-draft.mp4'), 'moved');
  await writeFile(join(root, 'copies', 'draft.mp4'), 'another candidate');
  await writeFile(join(root, 'node_modules', 'dependency-draft.mp4'), 'ignored');
  await writeFile(join(fixture, 'draft.mp4'), 'different project');
  if (process.platform !== 'win32') {
    await symlink(join(fixture, 'draft.mp4'), join(root, 'renders', 'link-draft.mp4'));
    await symlink(fixture, join(root, 'other'));
  }
  const active = () => true;
  const result = await findChatMedia(root, 'renders/draft.mp4', active);
  assert.deepEqual(result.paths.sort(), ['copies/draft.mp4', 'copies/episode-draft.mp4']);
  assert.equal(result.partial, false);
  await assert.rejects(findChatMedia(root, join(fixture, 'draft.mp4'), active), /вне рабочей папки/);
  await writeFile(join(root, 'renders', 'draft.mp4'), '');
  const withUnreadableOriginal = await findChatMedia(root, 'renders/draft.mp4', active);
  assert.deepEqual(withUnreadableOriginal.paths.sort(), result.paths);
  assert.equal(withUnreadableOriginal.present, true);
});

test('only documents with a PDF signature and a regular single-link file are accepted', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-pdf-stream-qa-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const document = 'report.pdf';
  await writeFile(join(root, document), '%PDF-1.4\ncontents');
  await writeFile(join(root, 'impostor.pdf'), '<html>Not a PDF</html>');
  const revision = await inspectMediaPreview(root, document, 'pdf');
  const fixture = { root, document, token, revision, kind: 'pdf', mime: 'application/pdf' };
  const documentReply = await mediaPreviewResponse(fixture, new Request(address(document)));
  assert.equal(documentReply.headers.get('content-type'), 'application/pdf');
  assert.equal(await documentReply.text(), '%PDF-1.4\ncontents');
  await assert.rejects(inspectMediaPreview(root, 'impostor.pdf', 'pdf'), /прочитать PDF/);
  await symlink(join(root, document), join(root, 'alias.pdf'));
  await assert.rejects(inspectMediaPreview(root, 'alias.pdf', 'pdf'), /изменился/);
  await link(join(root, document), join(root, 'duplicate.pdf'));
  await assert.rejects(inspectMediaPreview(root, 'duplicate.pdf', 'pdf'), /изменился/);
});

test('keeps a stream slot until cancellation or EOF and refuses additional open media files', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-media-slot-qa-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const document = 'clip.mp4';
  await writeFile(join(root, document), Buffer.alloc(2 * 1024 ** 2, 0x41));
  const revision = await inspectMediaPreview(root, document, 'video');
  const preview = { root, document, token, revision, kind: 'video', mime: 'video/mp4' };
  let leased = 0;
  let closed;
  let completion;
  const acquire = () => {
    if (leased) return null;
    leased++;
    completion = new Promise((resolve) => { closed = resolve; });
    return () => { leased--; closed(); };
  };
  const loader = (params) => mediaPreviewResponse(preview, new Request(address(document) + '?stream=1', params), { acquire });
  const started = await loader();
  assert.equal(leased, 1, 'a streaming response still owns its open-file slot');
  assert.equal((await loader()).status, 429);
  await started.body.cancel();
  await completion;
  assert.equal(leased, 0);
  const ranged = await loader({ headers: { range: 'bytes=0-4' } });
  assert.equal(await ranged.text(), 'AAAAA');
  await completion;
  assert.equal(leased, 0);
  const controller = new AbortController();
  const stopped = await loader({ signal: controller.signal });
  controller.abort();
  await assert.rejects(stopped.arrayBuffer(), { name: 'AbortError' });
  await completion;
  assert.equal(leased, 0);
});

test('ends a live media stream rather than releasing bytes from a changed revision', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-media-changing-qa-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const document = 'clip.mp4';
  const filepath = join(root, document);
  await writeFile(filepath, Buffer.alloc(2 * 1024 ** 2, 0x41));
  const revision = await inspectMediaPreview(root, document, 'video');
  const preview = { root, document, token, revision, kind: 'video', mime: 'video/mp4' };
  const response = await mediaPreviewResponse(preview, new Request(address(document) + '?stream=1'));
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.value[0], 0x41);
  const file = await open(filepath, 'r+');
  await file.write(Buffer.alloc(1024, 0x58), 0, 1024, 1024 ** 2);
  await file.close();
  await assert.rejects(async () => {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      assert.ok(item.value.every((byte) => byte === 0x41), 'must not publish bytes from a changed file');
    }
  }, /изменился/);
});

test('a pinned image preview refuses a replacement at the same path', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-image-revision-qa-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const document = 'frame.png';
  const file = join(root, document);
  await writeFile(file, 'original image fixture');
  const revision = await inspectMediaPreview(root, document, 'image');
  const preview = { root, document, revision, kind: 'image', mime: 'image/png' };
  const request = new Request(address(document));
  const original = await mediaFileResponse(preview, request);
  assert.equal(original.status, 200);
  assert.equal(await original.text(), 'original image fixture');
  await writeFile(join(root, 'replacement.png'), 'replacement');
  await rename(join(root, 'replacement.png'), file);
  const stale = await mediaFileResponse(preview, request);
  assert.equal(stale.status, 409);
  assert.equal(await stale.text(), '');
});
