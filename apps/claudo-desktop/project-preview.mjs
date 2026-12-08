import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { decodePlainText, readStableSnapshot } from './attachment-snapshot.mjs';
import { workspacePath } from './workspace-data.mjs';
import { discoverPreview, projectPackageScript, publishPreviewConfig } from './preview-discovery.mjs';

const exec = promisify(execFile);
const configPath = '.claude/launch.json';
const maxBytes = 64 * 1024;
const invalid = (part) => new Error('Проверьте ' + part + ' в ' + configPath + '.');
const text = (value, limit) => typeof value === 'string' && value.length <= limit && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value);
const own = (value) => value && typeof value === 'object' && !Array.isArray(value);

// Strip JSON comments outside string literals. Leave string contents untouched.
function removeComments(source) {
  let quoted = false;
  let result = '';
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    const next = source[index + 1];
    if (quoted) {
      result += char;
      if (char === '\\') result += source[++index] ?? '';
      else if (char === '"') quoted = false;
    } else if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index++;
      result += '\n';
    } else if (char === '/' && next === '*') {
      const ending = source.indexOf('*/', index + 2);
      if (ending < 0) throw invalid('синтаксис JSON');
      index = ending + 1;
      result += ' ';
    } else {
      result += char;
      if (char === '"') quoted = true;
    }
  }
  return result;
}

function localAddress(value, port) {
  if (!text(value, 2048) || /[\s\\]/u.test(value) || !/^https?:\/\/[^/]/i.test(value)) throw invalid('локальный адрес');
  let url;
  try { url = new URL(value); } catch { throw invalid('локальный адрес'); }
  const host = url.hostname;
  const local = host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]';
  const addressPort = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (!local || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (port !== undefined && port !== addressPort) || !addressPort) throw invalid('локальный адрес и порт');
  return { href: url.href, port: addressPort, host };
}

function argumentsFor(value) {
  if (!Array.isArray(value) || value.length > 64 || value.some((arg) => !text(arg, 2048))) throw invalid('аргументы команды');
  return value;
}

function parseEntry(entry) {
  if (!own(entry) || !text(entry.name, 80) || !entry.name.trim() || entry.name !== entry.name.trim()) throw invalid('имя конфигурации');
  const { name, port, url, runtimeExecutable, program, cwd = '.', env = {}, autoPort } = entry;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw invalid('порт');
  if (autoPort !== undefined && typeof autoPort !== 'boolean') throw invalid('autoPort');
  const address = localAddress(url ?? ('http://localhost:' + (port ?? 3000)), port);
  if (!text(cwd, 2048) || !cwd || !own(env) || Object.entries(env).length > 32 ||
      Object.entries(env).some(([name, value]) => !/^[a-z_][a-z\d_]*$/i.test(name) || !text(value, 2048))) throw invalid('рабочую папку или переменные среды');
  if (runtimeExecutable !== undefined && (!text(runtimeExecutable, 1024) ||
      !(/^[a-z\d_][a-z\d._-]*$/i.test(runtimeExecutable) || runtimeExecutable.startsWith('./')))) throw invalid('команду запуска');
  if (program !== undefined && (!text(program, 1024) || !program || runtimeExecutable !== undefined)) throw invalid('путь к скрипту');
  const args = argumentsFor(program === undefined ? (entry.runtimeArgs ?? []) : (entry.args ?? []));
  if (runtimeExecutable === undefined && program === undefined && url === undefined) throw invalid('команду или адрес');
  return { name, command: program !== undefined ? 'node' : runtimeExecutable, args, program, address, cwd, env,
    autoPort: autoPort === true && url === undefined && address.host === 'localhost' };
}

export function parsePreviewConfig(source) {
  let config;
  try { config = JSON.parse(removeComments(source)); } catch { throw invalid('синтаксис JSON'); }
  if (!own(config) || !Array.isArray(config.configurations) || config.configurations.length > 16) throw invalid('список configurations');
  const entries = config.configurations.map(parseEntry);
  if (new Set(entries.map(({ name }) => name)).size !== entries.length) throw invalid('уникальность имён');
  return entries;
}

async function readConfig(root) {
  const path = join(root, configPath);
  let snapshot;
  try { snapshot = await lstat(path, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw invalid('доступ к файлу'); }
  if (snapshot.nlink !== 1n || !snapshot.isFile() || await workspacePath(root, path) !== path) throw invalid('путь к файлу');
  const bytes = await readStableSnapshot(path, snapshot, maxBytes);
  const source = bytes && decodePlainText(bytes);
  if (typeof source !== 'string') throw invalid('размер или кодировку файла');
  return { entries: parsePreviewConfig(source), revision: createHash('sha256').update(bytes).digest('hex') };
}

async function previewConfiguration(root) {
  const configured = await readConfig(root);
  if (configured) return { ...configured, configured: true };
  const suggestion = await discoverPreview(root);
  return suggestion ? {
    configured: false, suggestion, entries: [parseEntry(suggestion.entry)], revision: suggestion.revision,
  } : null;
}

async function prepare(root, setup) {
  const raw = setup.cwd === '${workspaceFolder}' ? root : setup.cwd.startsWith('${workspaceFolder}/')
    ? setup.cwd.slice('${workspaceFolder}/'.length) : setup.cwd;
  const cwd = await workspacePath(root, raw);
  const info = await stat(cwd, { bigint: true });
  if (!info.isDirectory()) throw invalid('рабочую папку');
  const files = [];
  const resolveFile = async (value) => {
    const filename = await workspacePath(root, isAbsolute(value) ? value : join(cwd, value));
    const file = await lstat(filename, { bigint: true });
    if (!file.isFile()) throw invalid('файл запуска');
    files.push({ filename, signature: [file.dev, file.ino, file.nlink, file.size, file.mtimeNs, file.ctimeNs].join(':') });
    return filename;
  };
  const command = setup.command?.startsWith('./') ? await resolveFile(setup.command) : setup.command;
  const args = setup.program !== undefined ? [await resolveFile(setup.program), ...setup.args] : setup.args;
  const packageScript = await projectPackageScript(cwd, command, args);
  return { cwd, args, command, files, packageScript, identity: info.dev + ':' + info.ino, folder: relative(root, cwd) || '.' };
}

function probe(host, port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const finish = (ready) => { socket.destroy(); resolve(ready); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(500, () => finish(false));
  });
}

async function listening({ host, port }) {
  if (host === '127.0.0.1') return probe(host, port);
  if (host === '[::1]') return probe('::1', port);
  const candidates = await Promise.all([probe('127.0.0.1', port), probe('::1', port)]);
  return candidates.some(Boolean);
}

async function listenerOwnership({ host, port }, group) {
  const limits = { timeout: 2500, maxBuffer: 128 * 1024, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } };
  const family = host === '127.0.0.1' ? '4' : host === '[::1]' ? '6' : '';
  let output;
  try {
    const args = ['-nP', '-a', '-i' + family + 'TCP:' + port, '-sTCP:LISTEN', '-Fpn'];
    output = (await exec('/usr/sbin/lsof', args, limits)).stdout;
  } catch (error) {
    if (error.code === 1 && !error.stdout && !error.stderr) return 'none';
    throw new Error('Не удалось проверить, какой процесс открыл порт предпросмотра.');
  }
  const local = new Set(family ? [host, '*'] : ['127.0.0.1', '[::1]', '*']);
  const listeners = new Set();
  let pid;
  for (const line of output.split('\n')) {
    if (/^p\d+$/.test(line)) pid = line.slice(1);
    else if (pid && line.startsWith('n') && local.has(line.slice(1, line.lastIndexOf(':')))) listeners.add(pid);
  }
  const pids = [...listeners];
  if (!pids.length) return 'none';
  if (pids.length > 64) return 'foreign';
  let sources;
  try {
    sources = (await exec('/bin/ps', ['-p', pids.join(','), '-o', 'pid=,pgid='], limits)).stdout;
  } catch (error) {
    if (error.code === 1) return 'none';
    throw new Error('Не удалось определить процесс сервера предпросмотра.');
  }
  const groups = new Map(sources.trim().split('\n').filter(Boolean).map((line) => line.trim().split(/\s+/)));
  if (pids.some((pid) => groups.has(pid) && groups.get(pid) !== String(group))) return 'foreign';
  return pids.every((pid) => groups.get(pid) === String(group)) ? 'owned' : 'none';
}

function devEnvironment(port, extra) {
  const keys = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'USERPROFILE', 'SystemRoot', 'ComSpec'];
  return {
    ...Object.fromEntries(keys.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]])),
    PATH: ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || '/usr/bin:/bin'].join(':'),
    HOST: 'localhost', ...extra, PORT: String(port),
  };
}

function killGroup(child, signal) {
  if (!child?.pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { /* The process group already exited. */ }
}

export class ProjectPreviews {
  #jobs = new Map();

  async list(root) {
    let config, error;
    try { config = await previewConfiguration(root); }
    catch (failure) { error = failure.message; }
    const jobs = [...this.#jobs.values()].filter((job) => job.root === root);
    const entries = config?.entries.map((entry) => ({
      name: entry.name, attach: !entry.command, url: entry.address.href,
    })) ?? [];
    for (const job of jobs) {
      const index = entries.findIndex(({ name }) => name === job.name);
      const entry = { name: job.name, state: job.state, url: job.url };
      if (index < 0) entries.push(entry);
      else entries[index] = entry;
    }
    return { configured: config?.configured === true, suggestion: config?.suggestion?.revision, entries, error };
  }

  async saveSuggestion(root, revision, stillAllowed) {
    if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw invalid('предложенную конфигурацию');
    const config = await previewConfiguration(root);
    if (!config?.suggestion || config.revision !== revision || !stillAllowed()) {
      throw new Error('Настройки проекта изменились. Откройте предпросмотр заново.');
    }
    publishPreviewConfig(root, config.suggestion.content);
  }

  async start(root, name, confirm, stillAllowed) {
    if (!text(name, 80) || !name) throw invalid('имя конфигурации');
    const key = JSON.stringify([root, name]);
    const existing = this.#jobs.get(key);
    if (existing?.state === 'ready') {
      const connected = await listening(existing.address);
      const ownership = connected && await listenerOwnership(existing.address, existing.child.pid);
      if (this.#jobs.get(key) !== existing || existing.state !== 'ready' || !stillAllowed()) {
        throw new Error('Предпросмотр уже закрыт.');
      }
      if (ownership === 'foreign') throw new Error('Порт открыл другой процесс, а не сервер предпросмотра.');
      if (ownership !== 'owned') throw new Error('Сервер предпросмотра больше не отвечает.');
      return { url: existing.url };
    }
    if (existing) throw new Error('Этот предпросмотр уже запускается или останавливается.');
    if (this.#jobs.size >= 8) throw new Error('Остановите один из предпросмотров.');
    const job = { root, name, state: 'starting' };
    this.#jobs.set(key, job);
    const assertActive = () => {
      if (this.#jobs.get(key) !== job || job.cancelled || !stillAllowed()) throw new Error('Запуск предпросмотра отменён.');
      if (job.exited) throw new Error('Сервер завершился до запуска предпросмотра.');
    };
    try {
      const config = await previewConfiguration(root);
      const setup = config?.entries.find((entry) => entry.name === name);
      assertActive();
      if (!setup) throw new Error('Конфигурация предпросмотра больше недоступна.');
      let address = setup.address;
      if (!setup.command) {
        if (!await listening(address)) throw new Error('Сервер не отвечает. Сначала запустите его.');
        assertActive();
        this.#jobs.delete(key);
        return { url: address.href };
      }
      if (process.platform !== 'darwin') throw new Error('Запуск сервера предпросмотра доступен только на macOS.');
      const launch = await prepare(root, setup);
      if (await listening(address)) {
        if (!setup.autoPort) throw new Error('Порт уже занят. Остановите другой сервер или измените порт в настройках проекта.');
        let free;
        for (let port = address.port + 1; port <= Math.min(address.port + 20, 65535); port++) {
          assertActive();
          const candidate = localAddress('http://localhost:' + port);
          if (!await listening(candidate)) { free = candidate; break; }
        }
        if (!free) throw new Error('Не удалось найти свободный порт.');
        address = free;
      }
      assertActive();
      if (!await confirm({ ...launch, name, port: address.port, envKeys: Object.keys(setup.env) })) return { cancelled: true };
      assertActive();
      if (await listening(address)) throw new Error('Порт заняла другая программа. Запустите предпросмотр заново.');
      if ((await previewConfiguration(root))?.revision !== config.revision) throw new Error('Настройки запуска изменились. Откройте предпросмотр заново.');
      const currentLaunch = await prepare(root, setup);
      if (JSON.stringify(launch) !== JSON.stringify(currentLaunch) || await realpath(root) !== root) {
        throw new Error('Рабочая папка или файл запуска изменились. Откройте предпросмотр заново.');
      }
      assertActive();

      job.child = spawn(launch.command, launch.args, {
        cwd: launch.cwd, env: devEnvironment(address.port, setup.env), stdio: 'ignore', detached: process.platform !== 'win32', windowsHide: true,
      });
      const terminated = () => {
        job.exited = true;
        if (job.state === 'ready') this.#finish(key, job);
      };
      job.child.once('error', terminated);
      job.child.once('exit', terminated);
      for (let attempt = 0; attempt < 120; attempt++) {
        assertActive();
        if (await listening(address) && job.child.pid) {
          const ownership = await listenerOwnership(address, job.child.pid);
          assertActive();
          if (ownership === 'foreign') throw new Error('Порт открыл другой процесс, а не сервер предпросмотра.');
          if (ownership === 'owned') {
            job.address = address;
            job.url = address.href;
            job.state = 'ready';
            return { url: job.url };
          }
        }
        await delay(200);
      }
      throw new Error('Сервер не открыл ожидаемый порт. Проверьте конфигурацию запуска.');
    } finally {
      if (job.state === 'starting') this.#finish(key, job);
    }
  }

  #finish(key, job) {
    if (this.#jobs.get(key) !== job) return;
    if (!job.child?.pid) { this.#jobs.delete(key); return; }
    job.state = 'stopping';
    killGroup(job.child, 'SIGTERM');
    setTimeout(() => {
      if (this.#jobs.get(key) !== job) return;
      killGroup(job.child, 'SIGKILL');
      this.#jobs.delete(key);
    }, 750).unref();
  }

  stop(root, name) {
    const key = JSON.stringify([root, name]);
    const job = this.#jobs.get(key);
    if (!job || job.cancelled || job.state === 'stopping') return;
    job.cancelled = true;
    this.#finish(key, job);
  }

  dispose() {
    for (const job of this.#jobs.values()) {
      job.cancelled = true;
      killGroup(job.child, 'SIGKILL');
    }
    this.#jobs.clear();
  }
}
