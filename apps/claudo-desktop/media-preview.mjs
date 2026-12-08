import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { htmlPreviewScheme, previewAddress, previewRoute, resolvePreviewPath } from './html-preview.mjs';
import { workspacePath } from './workspace-data.mjs';
import { fileSnapshotRevision } from './attachment-snapshot.mjs';
import { chatMediaType } from './ui/preview-kind.mjs';

const maxPdf = 128 * 1024 ** 2;
const maxImage = 24 * 1024 ** 2;
const maxVideo = 16 * 1024 ** 3;
const missing = () => new Response(null, { status: 404 });

export function byteRange(header, size) {
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/i.exec(header ?? '');
  if (!Number.isSafeInteger(size) || size <= 0 || !match || (!match[1] && !match[2])) return null;
  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if ((first !== null && !Number.isSafeInteger(first)) || (last !== null && !Number.isSafeInteger(last))) return null;
  if (first === null) return last > 0 ? { start: Math.max(0, size - last), end: size - 1 } : null;
  if (first >= size || (last !== null && last < first)) return null;
  return { start: first, end: Math.min(last ?? size - 1, size - 1) };
}

async function openMedia(root, path, kind, expected) {
  const actual = join(root, path);
  if (await workspacePath(root, path) !== actual) throw new Error('Файл предпросмотра изменился.');
  const limit = kind === 'pdf' ? maxPdf : kind === 'image' ? maxImage : maxVideo;
  const entry = await lstat(actual, { bigint: true });
  const revision = fileSnapshotRevision(entry);
  if (!entry.isFile() || entry.nlink !== 1n || (expected && revision !== expected)) {
    throw new Error('Файл предпросмотра изменился.');
  }
  if (entry.size <= 0n || entry.size > BigInt(limit)) {
    throw new Error('Размер файла не поддерживается в предпросмотре.');
  }
  const handle = await open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (fileSnapshotRevision(await handle.stat({ bigint: true })) !== revision || await workspacePath(root, path) !== actual) {
      throw new Error('Файл предпросмотра изменился.');
    }
    if (kind === 'pdf') {
      const signature = Buffer.alloc(5);
      await handle.read(signature, 0, signature.length, 0);
      if (signature.toString('ascii') !== '%PDF-') throw new Error('Не удалось прочитать PDF.');
    }
    return { handle, size: Number(entry.size), revision };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function inspectMediaPreview(root, path, kind) {
  const { handle, revision } = await openMedia(root, path, kind);
  await handle.close();
  return revision;
}

export async function findChatMedia(root, path, active) {
  const type = chatMediaType(path);
  if (!type) return { paths: [], partial: false };
  const original = await workspacePath(root, path, { missing: true });
  const name = basename(path).normalize('NFC').toLowerCase();
  const folders = [''];
  const paths = [];
  let scanned = 0;
  let partial = false;
  for (let cursor = 0; cursor < folders.length && active(); cursor++) {
    const folder = folders[cursor];
    const absolute = join(root, folder);
    try {
      if (await workspacePath(root, folder) !== absolute) continue;
      for await (const entry of await opendir(absolute)) {
        if (!active()) return { paths: [], partial: true };
        if (++scanned > 30000) return { paths, partial: true, present: Boolean(original) };
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const candidate = folder ? folder + '/' + entry.name : entry.name;
        if (entry.isDirectory()) { folders.push(candidate); continue; }
        if (!entry.isFile() || join(root, candidate) === original) continue;
        const normalized = entry.name.normalize('NFC').toLowerCase();
        if (normalized !== name && !normalized.endsWith('-' + name)) continue;
        try {
          if (candidate !== await resolvePreviewPath(root, candidate)) continue;
          await inspectMediaPreview(root, candidate, type.kind);
        } catch { continue; }
        if (paths.length === 8) return { paths, partial: true, present: Boolean(original) };
        paths.push(candidate);
      }
    } catch { partial = true; }
  }
  return { paths, partial, present: Boolean(original) };
}

function videoPlayer(preview, method) {
  const source = previewAddress(preview.token, preview.document) + '?stream=1';
  const content = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Видео проекта</title><style>
html,body{height:100%;margin:0;background:#191919;color:#dedede;font:14px system-ui}
body{display:grid;place-items:center}
video{width:100%;max-height:100%}
</style><video controls playsinline preload="metadata" src="${source}">Ваш браузер не воспроизводит это видео.</video>`;
  return new Response(method === 'HEAD' ? null : content, { headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': "sandbox; default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'; media-src " + htmlPreviewScheme + '://' + preview.token,
    'x-content-type-options': 'nosniff',
  } });
}

function streamVerifiedRange(file, range, signal, release, onReadFailure) {
  const blockSize = 256 * 1024;
  let position = range.start;
  let closing;
  let onAbort;
  const finish = () => {
    if (!closing) {
      signal.removeEventListener('abort', onAbort);
      closing = file.handle.close().catch(() => {}).finally(release);
    }
    return closing;
  };
  return new ReadableStream({
    start(controller) {
      onAbort = () => {
        if (closing) return;
        controller.error(signal.reason);
        void finish();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      if (closing) return;
      const buffer = new Uint8Array(Math.min(blockSize, range.end - position + 1));
      const verify = async () => {
        if (fileSnapshotRevision(await file.handle.stat({ bigint: true })) !== file.revision) {
          throw new Error('Файл предпросмотра изменился.');
        }
      };
      try {
        await verify();
        let offset = 0;
        while (offset < buffer.length && !closing) {
          const { bytesRead } = await file.handle.read(buffer, offset, buffer.length - offset, position + offset);
          if (!bytesRead) throw new Error('Файл предпросмотра изменился.');
          offset += bytesRead;
        }
        if (closing) return;
        await verify();
        if (closing) return;
        position += buffer.length;
        controller.enqueue(buffer);
        if (position > range.end) {
          controller.close();
          await finish();
        }
      } catch (error) {
        if (closing) return;
        controller.error(error);
        await finish();
        if (!signal.aborted) onReadFailure?.();
      }
    },
    cancel: finish,
  });
}

export async function mediaPreviewResponse(preview, request, { tabSignal, acquire, onReadFailure } = {}) {
  const { method, headers } = request;
  if (!['GET', 'HEAD'].includes(method)) return missing();
  const route = previewRoute(request.url);
  if (!route || route.token !== preview.token || route.path !== preview.document) return missing();
  const url = new URL(request.url);
  if (preview.kind === 'video' && url.search === '') return videoPlayer(preview, method);
  if (url.search !== (preview.kind === 'video' ? '?stream=1' : '')) return missing();
  return mediaFileResponse(preview, request, { tabSignal, acquire, onReadFailure });
}

export async function mediaFileResponse(preview, request, { tabSignal, acquire, onReadFailure } = {}) {
  const { method, headers } = request;
  if (!['GET', 'HEAD'].includes(method)) return missing();
  const release = acquire?.();
  if (acquire && !release) return new Response(null, { status: 429 });
  let file;
  let handedOff = false;
  try {
    try { file = await openMedia(preview.root, preview.document, preview.kind, preview.revision); }
    catch {
      onReadFailure?.();
      return new Response(null, { status: 409 });
    }
    const responseHeaders = {
      'content-type': preview.mime, 'accept-ranges': 'bytes', 'cache-control': 'no-store',
      'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
    };
    const requestRange = headers.get('range');
    const range = requestRange === null ? { start: 0, end: file.size - 1 } : byteRange(requestRange, file.size);
    if (!range) return new Response(null, { status: 416, headers: { ...responseHeaders, 'content-range': 'bytes */' + file.size } });
    const { start, end } = range;
    responseHeaders['content-length'] = String(end - start + 1);
    if (requestRange !== null) responseHeaders['content-range'] = 'bytes ' + start + '-' + end + '/' + file.size;
    const options = { status: requestRange === null ? 200 : 206, headers: responseHeaders };
    if (method === 'HEAD') return new Response(null, options);
    const signal = tabSignal ? AbortSignal.any([request.signal, tabSignal]) : request.signal;
    if (signal.aborted) return missing();
    const stream = streamVerifiedRange(file, range, signal, release, onReadFailure);
    handedOff = true;
    return new Response(stream, options);
  } finally {
    if (!handedOff) {
      try { await file?.handle.close(); }
      finally { release?.(); }
    }
  }
}
