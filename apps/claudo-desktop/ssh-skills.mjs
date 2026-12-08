import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { within } from './workspace-data.mjs';

const maxBytes = 32 * 1024;
const slug = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const command = /^\/(?:skill[ \t]+)?([a-z0-9][a-z0-9_-]{0,63}:[a-z0-9][a-z0-9_-]{0,63})(?:\s+([\s\S]*))?$/;
export function parseSshSkill(text) {
  const match = typeof text === 'string' ? command.exec(text.trim()) : null;
  return match ? { id: match[1], args: match[2] ?? '' } : null;
}

function canonicalDirectory(path) {
  try { return isAbsolute(path) && realpathSync(path) === path && lstatSync(path).isDirectory(); }
  catch { return false; }
}

function roots(cwd, configDir, plugins) {
  const result = [];
  if (canonicalDirectory(cwd)) result.push({ namespace: 'project', title: 'Проект', path: join(cwd, '.claude', 'skills') });
  let cache;
  try { cache = join(realpathSync(configDir), 'plugins', 'cache'); }
  catch { return result; }
  if (!canonicalDirectory(cache)) return result;
  for (const plugin of plugins.slice(0, 64)) {
    if (plugin.disabled || typeof plugin.id !== 'string' || typeof plugin.dir !== 'string') continue;
    const namespace = plugin.id.split('@')[0];
    if (!slug.test(namespace) || namespace === 'project' || plugin.dir === cache || !within(cache, plugin.dir) || !canonicalDirectory(plugin.dir)) continue;
    result.push({ namespace, title: plugin.name || namespace, path: join(plugin.dir, 'skills') });
  }
  return result;
}

function skillFile(base, name) {
  const folder = join(base.path, name);
  if (!canonicalDirectory(folder)) return null;
  const path = join(folder, 'SKILL.md');
  try {
    const info = lstatSync(path);
    return info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= maxBytes ? { path, info } : null;
  } catch { return null; }
}

export function listSshSkills(cwd, configDir, plugins) {
  const found = new Map();
  const duplicates = new Set();
  for (const base of roots(cwd, configDir, plugins)) {
    if (!canonicalDirectory(base.path)) continue;
    let names;
    try { names = readdirSync(base.path, { withFileTypes: true }); }
    catch { continue; }
    for (const item of names.slice(0, 256)) {
      if (!item.isDirectory() || !slug.test(item.name) || !skillFile(base, item.name)) continue;
      const id = base.namespace + ':' + item.name;
      if (found.has(id)) duplicates.add(id);
      else found.set(id, { id, source: base.title });
    }
  }
  return [...found.values()].filter(({ id }) => !duplicates.has(id)).sort((a, b) => a.id.localeCompare(b.id)).slice(0, 100);
}

export function loadSshSkill(cwd, configDir, plugins, id) {
  const [namespace, name, extra] = typeof id === 'string' ? id.split(':') : [];
  if (extra !== undefined || !slug.test(namespace ?? '') || !slug.test(name ?? '')) return null;
  const candidates = roots(cwd, configDir, plugins).filter((base) => base.namespace === namespace)
    .map((base) => ({ ...base, file: skillFile(base, name) })).filter(({ file }) => file);
  if (candidates.length !== 1) return null;
  const { title: source, file } = candidates[0];
  const { info, path } = file;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1 || realpathSync(path) !== path) return null;
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > maxBytes) return null;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
    if (!text.trim() || text.includes('\0')) return null;
    const digest = createHash('sha256').update(bytes.subarray(0, size)).digest('hex');
    return { id, source, text, digest };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
