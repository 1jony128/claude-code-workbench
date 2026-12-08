import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { decodePlainText, readStableSnapshot } from './attachment-snapshot.mjs';

const managers = new Map([
  ['npm', ['package-lock.json', 'npm-shrinkwrap.json']],
  ['pnpm', ['pnpm-lock.yaml']],
  ['yarn', ['yarn.lock']],
  ['bun', ['bun.lock', 'bun.lockb']],
]);
const frameworks = [
  { title: 'Vite', start: /^vite(?: (?:dev|serve))?(?= |$)/, port: 5173, host: '--host', hostKeys: ['--host'],
    portKeys: ['--port'], toggles: ['--strictPort'], network: ['--strictPort'] },
  { title: 'Next.js', start: /^next (?:dev|start)(?= |$)/, port: 3000, host: '--hostname', hostKeys: ['--hostname', '-H'],
    portKeys: ['--port', '-p'], toggles: ['--turbo', '--turbopack', '--webpack'] },
  { title: 'Astro', start: /^astro dev(?= |$)/, port: 4321, host: '--host', hostKeys: ['--host'],
    portKeys: ['--port'], toggles: [] },
  { title: 'Nuxt', start: /^(?:nuxt|nuxi) dev(?= |$)/, port: 3000, host: '--host', hostKeys: ['--host', '-h'],
    portKeys: ['--port', '-p'], toggles: [] },
];

function packageManager(value, locks) {
  if (value !== undefined) {
    if (typeof value !== 'string') return undefined;
    return value.match(/^(npm|pnpm|yarn|bun)@[0-9][0-9A-Za-z.+-]*$/)?.[1];
  }
  const matches = [...managers].filter(([, files]) => files.some((path) => locks.includes(path)));
  return matches.length > 1 ? undefined : matches[0]?.[0] ?? 'npm';
}

function scriptFlags(source, framework) {
  const match = source.match(framework.start);
  if (!match) return null;
  const tokens = source.slice(match[0].length).trim().split(/ +/).filter(Boolean);
  let host, port;
  const known = new Set();
  for (let index = 0; index < tokens.length; index++) {
    const [option, inline, excess] = tokens[index].split('=');
    if (excess !== undefined || known.has(option)) return null;
    known.add(option);
    if (framework.toggles.includes(option) && inline === undefined) continue;
    if (framework.hostKeys.includes(option)) {
      if (host) return null;
      host = inline ?? tokens[++index];
      if (!['localhost', '127.0.0.1'].includes(host)) return null;
    } else if (framework.portKeys.includes(option)) {
      if (port) return null;
      const value = inline ?? tokens[++index];
      if (!/^\d{1,5}$/.test(value || '')) return null;
      port = Number(value);
      if (port < 1 || port > 65535) return null;
    } else return null;
  }
  return { host, port, known };
}

export function inferPreviewConfiguration(manifest, locks = []) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
  const manager = packageManager(manifest.packageManager, locks);
  const scripts = manifest.scripts;
  if (!manager || !scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return null;
  for (const script of ['dev', 'start']) {
    const value = scripts[script];
    if (typeof value !== 'string' || value.length > 1024 || /[^\x20-\x7e]/.test(value)) continue;
    for (const framework of frameworks) {
      const flags = scriptFlags(value.trim().replace(/ +/g, ' '), framework);
      if (!flags) continue;
      const port = flags.port ?? framework.port;
      const extra = [
        ...(flags.host ? [] : [framework.host, '127.0.0.1']),
        ...(flags.port ? [] : ['--port', String(port)]),
        ...(framework.network ?? []).filter((option) => !flags.known.has(option)),
      ];
      return {
        name: framework.title + ' · ' + script,
        runtimeExecutable: manager,
        runtimeArgs: ['run', script, ...(manager === 'npm' && extra.length ? ['--'] : []), ...extra],
        port, autoPort: false,
      };
    }
  }
  return null;
}

export async function readPreviewPackage(root) {
  const file = join(root, 'package.json');
  try {
    const snapshot = await lstat(file, { bigint: true });
    if (!snapshot.isFile() || snapshot.nlink !== 1n || realpathSync(file) !== file) return null;
    const bytes = await readStableSnapshot(file, snapshot, 256 * 1024);
    const source = bytes && decodePlainText(bytes);
    if (typeof source !== 'string') return null;
    return { manifest: JSON.parse(source), digest: createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function discoverPreview(root) {
  const pkg = await readPreviewPackage(root);
  if (!pkg) return null;
  const locks = [];
  if (pkg.manifest && pkg.manifest.packageManager === undefined) {
    for (const name of [...managers.values()].flat()) {
      try { if ((await lstat(join(root, name))).isFile()) locks.push(name); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  const entry = inferPreviewConfiguration(pkg.manifest, locks);
  if (!entry) return null;
  const content = JSON.stringify({ version: '0.0.1', configurations: [entry] }, null, 2) + '\n';
  const revision = createHash('sha256').update(pkg.digest).update(content).digest('hex');
  return { entry, content, revision };
}

export function publishPreviewConfig(root, content) {
  const folder = join(root, '.claude');
  const changed = () => new Error('Рабочая папка изменилась. Откройте предпросмотр заново.');
  if (realpathSync(root) !== root) throw changed();
  try { mkdirSync(folder, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const expected = lstatSync(folder, { bigint: true });
  if (!expected.isDirectory() || realpathSync(folder) !== folder) throw changed();
  const target = join(folder, 'launch.json');
  const sameEntry = (left, right) => left?.ino === right.ino && left.dev === right.dev;
  const verifyFolder = () => {
    if (realpathSync(folder) !== folder || !sameEntry(lstatSync(folder, { bigint: true }), expected)) throw changed();
  };
  let fd;
  let owned;
  let committed = false;
  try {
    try { fd = openSync(target, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('Файл .claude/launch.json уже существует. Он не был изменён.');
      throw error;
    }
    owned = fstatSync(fd, { bigint: true });
    verifyFolder();
    const verifyTarget = () => {
      if (!sameEntry(lstatSync(target, { bigint: true, throwIfNoEntry: false }), owned)) throw changed();
    };
    verifyTarget();
    // Write only to the exclusively created file, not to a path resolved a second time.
    writeFileSync(fd, content);
    verifyFolder();
    verifyTarget();
    committed = true;
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!committed && owned && sameEntry(lstatSync(target, { bigint: true, throwIfNoEntry: false }), owned)) unlinkSync(target);
  }
}

export async function projectPackageScript(cwd, command, args) {
  const name = args[0] === 'run' ? args[1] : undefined;
  if (!managers.has(command) || typeof name !== 'string') return undefined;
  const pkg = await readPreviewPackage(cwd);
  const scripts = pkg?.manifest?.scripts;
  if (!scripts || !Object.hasOwn(scripts, name) || typeof scripts[name] !== 'string') return undefined;
  const hooks = ['pre' + name, 'post' + name].flatMap((hook) =>
    Object.hasOwn(scripts, hook) && typeof scripts[hook] === 'string' ? [[hook, scripts[hook]]] : []);
  return { name, text: scripts[name], hooks, digest: pkg.digest };
}
