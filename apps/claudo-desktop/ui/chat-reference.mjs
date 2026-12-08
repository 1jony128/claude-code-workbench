const control = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const scheme = /^[a-z][a-z\d+.-]*:/i;
import { chatMediaType } from './preview-kind.mjs';

const filename = /^(?:[\w.-]+\.(?:[cm]?[jt]sx?|py|rb|rs|go|java|swift|kt|sh|mjs|c|h|cpp|cs|css|scss|html?|pdf|vue|svelte|jsonc?|ya?ml|toml|ini|mdx?|txt|sql|xml|lock)|Dockerfile|Makefile|Procfile)$/i;

export function parseWebReference(value) {
  if (typeof value !== 'string' || value.length > 4096 || control.test(value) || /[\s\\]/u.test(value) ||
      !/^https?:\/\/[^/]/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (!url.hostname || url.username || url.password) return null;
    return { kind: 'web', url: url.href };
  } catch { return null; }
}

export function parseChatReference(value, { inlineCode = false } = {}) {
  if (typeof value !== 'string' || value.length > 4096 || !value || control.test(value)) return null;
  if (!inlineCode && /^https?:/i.test(value)) return parseWebReference(value);

  const location = value.match(/(?:#L(\d+)(?:C(\d+))?|:(\d+)(?::(\d+))?)$/);
  let path = location ? value.slice(0, location.index) : value;
  const fileUrl = !inlineCode && /^file:\/\/\/[^/]/i.test(path);
  if (!fileUrl && scheme.test(path) && !/^[a-z]:[\\/]/i.test(path)) return null;
  if (fileUrl) path = path.slice('file://'.length);
  if (!inlineCode) {
    try { path = decodeURIComponent(path); }
    catch { return null; }
  }
  if (fileUrl && /^\/[a-z]:\//i.test(path)) path = path.slice(1);
  if (/^[a-z]:[\\/]/i.test(path) || (chatMediaType(path) && !/^[\\/]/.test(path))) path = path.replaceAll('\\', '/');
  if (!path || path.startsWith('//') || /[\\<>"|?*#:\x60]/u.test(path.replace(/^[a-z]:\//i, '')) || control.test(path) ||
      path.split('/').includes('..') || path.endsWith('/')) return null;
  if (!fileUrl && !path.includes('/') && !filename.test(path) && !chatMediaType(path)) return null;
  // Inline code is often a shell command or expression, not a path.
  if (inlineCode && (/[;$]/u.test(path) || (/\s/u.test(path) && !/^(?:\.?\/|[a-z]:\/)/i.test(path)))) return null;

  const line = Number(location?.[1] ?? location?.[3] ?? 0);
  const column = Number(location?.[2] ?? location?.[4] ?? 0);
  if (location && (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) ||
      ((location[2] || location[4]) && column < 1))) return null;
  return { kind: 'file', path, ...(location ? { line, column: column || 1 } : {}) };
}

export function fileLine(text, line) {
  let start = 0;
  for (let number = 1; number < line; number++) {
    const newline = text.indexOf('\n', start);
    if (newline < 0) return null;
    start = newline + 1;
  }
  const newline = text.indexOf('\n', start);
  const next = newline < 0 ? text.length : newline;
  return { start, end: next > start && text[next - 1] === '\r' ? next - 1 : next };
}
