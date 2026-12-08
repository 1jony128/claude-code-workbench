import { lstat } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import { decodePlainText, readStableSnapshot } from './attachment-snapshot.mjs';
import { workspacePath } from './workspace-data.mjs';

export const htmlPreviewScheme = 'claude-local-preview';
const maxHtml = 2 * 1024 ** 2;
const maxAsset = 8 * 1024 ** 2;
const types = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.htm', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'], ['.mjs', 'text/javascript; charset=utf-8'],
  ['.png', 'image/png'], ['.jpeg', 'image/jpeg'], ['.jpg', 'image/jpeg'], ['.webp', 'image/webp'],
  ['.gif', 'image/gif'], ['.avif', 'image/avif'], ['.svg', 'image/svg+xml'], ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'], ['.woff2', 'font/woff2'], ['.ttf', 'font/ttf'],
]);

function safePath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    !/[\\\x00-\x1f\x7f]/u.test(value) && value.split('/').every((part) => part && !part.startsWith('.'));
}

export function previewRoute(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== htmlPreviewScheme + ':' || !/^[a-f0-9-]{36}$/.test(url.hostname) ||
        url.username || url.password || url.port) return null;
    const path = url.pathname.slice(1).split('/').map((part) => {
      const decoded = decodeURIComponent(part);
      if (decoded.includes('/')) throw new Error('Invalid segment');
      return decoded;
    }).join('/');
    if (!safePath(path)) return null;
    return { token: url.hostname, path };
  } catch { return null; }
}

export function previewAddress(token, path) {
  return htmlPreviewScheme + '://' + token + '/' + path.split('/').map(encodeURIComponent).join('/');
}

async function readFile(root, path, limit) {
  if (!safePath(path)) return null;
  const name = join(root, path);
  if (await workspacePath(root, path) !== name) return null;
  const entry = await lstat(name, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n) return null;
  const bytes = await readStableSnapshot(name, entry, limit);
  return bytes && await workspacePath(root, path) === name ? bytes : null;
}

export async function resolvePreviewPath(root, path) {
  const name = await workspacePath(root, path);
  const local = relative(root, name).split(sep).join('/');
  if (!safePath(local)) throw new Error('Выберите файл предпросмотра в рабочей папке.');
  return local;
}

export async function resolveHtmlPreview(root, path) {
  const local = await resolvePreviewPath(root, path);
  if (!/\.html?$/i.test(local)) throw new Error('Для предпросмотра выберите HTML-файл в рабочей папке.');
  const bytes = await readFile(root, local, maxHtml);
  if (!bytes || decodePlainText(bytes) === undefined) throw new Error('Предпросмотр поддерживает только HTML в UTF-8 размером до 2 МиБ.');
  return local;
}

export async function htmlPreviewResponse({ root, document, token, scripts }, url, method = 'GET') {
  const notFound = () => new Response(null, { status: 404 });
  const route = previewRoute(url);
  if (!route || route.token !== token || !['GET', 'HEAD'].includes(method)) return notFound();
  const { path } = route;
  const isDocument = path === document;
  const type = types.get(extname(path).toLowerCase());
  if (!type || (!isDocument && type.startsWith('text/html')) || (!scripts && type.startsWith('text/javascript'))) return notFound();
  const bytes = await readFile(root, path, isDocument ? maxHtml : maxAsset).catch(() => null);
  if (!bytes || (isDocument && decodePlainText(bytes) === undefined)) return notFound();
  const origin = htmlPreviewScheme + '://' + token;
  const csp = [
    scripts && isDocument ? "sandbox allow-scripts" : "sandbox",
    "default-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'",
    "style-src 'unsafe-inline' " + origin, 'img-src data: ' + origin, 'font-src data: ' + origin,
    scripts && isDocument ? "script-src 'unsafe-inline' " + origin : "script-src 'none'",
  ].join('; ');
  return new Response(method === 'HEAD' ? null : bytes, { headers: {
    'content-type': type, 'content-security-policy': csp, 'cache-control': 'no-store',
    'referrer-policy': 'no-referrer', 'x-dns-prefetch-control': 'off', 'x-content-type-options': 'nosniff',
    'access-control-allow-origin': '*',
  } });
}
