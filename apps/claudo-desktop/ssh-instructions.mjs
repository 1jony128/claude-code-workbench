import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { decodePlainText, readStableSnapshot } from './attachment-snapshot.mjs';
import { redact } from './cli.mjs';

const maxInstructions = 64 * 1024;

export async function readSshProjectInstructions(root, { allowMissingRoot = false } = {}) {
  if (typeof root !== 'string' || !isAbsolute(root) || root === '/') return undefined;
  const path = join(root, 'CLAUDE.md');
  let directory;
  try { directory = await lstat(root, { bigint: true }); }
  catch (error) {
    if (allowMissingRoot && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined;
    throw error;
  }
  if (!directory.isDirectory() || await realpath(root) !== root) return undefined;
  let file;
  try { file = await lstat(path, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  if (!file.isFile() || file.nlink !== 1n || await realpath(path) !== path) return undefined;
  const bytes = await readStableSnapshot(path, file, maxInstructions);
  if (!bytes) return undefined;
  const current = await lstat(root, { bigint: true });
  if (current.dev !== directory.dev || current.ino !== directory.ino || await realpath(root) !== root) {
    throw new Error('The primary project changed while reading its instructions.');
  }
  const text = decodePlainText(bytes);
  return text?.trim() ? redact(text) : undefined;
}
