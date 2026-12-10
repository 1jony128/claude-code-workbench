import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const dictationAssets = [
  { name: 'ggml-large-v3-turbo-q5_0.bin', size: 574041195, sha: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2' },
  { name: 'ggml-silero-v6.2.0.bin', size: 885098, sha: '2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987' },
];
const maxBytes = 16 * 16000 * Float32Array.BYTES_PER_ELEMENT;
const workerFailure = 'Локальный Whisper не запустился. Проверьте модели диктовки и целостность приложения.';

async function findModels(profile, bundled) {
  const directories = [
    bundled,
    process.env.CLAUDO_DICTATION_MODELS,
    join(profile, 'dictation'),
    join(homedir(), 'Library', 'Application Support', 'Studio Local', 'workspace', 'dictation'),
  ].filter(Boolean);
  for (const dir of new Set(directories)) {
    const paths = dictationAssets.map(({ name }) => join(dir, name));
    const info = await Promise.all(paths.map((path) => stat(path).catch(() => null)));
    if (info.every((x, i) => x?.isFile() && x.size === dictationAssets[i].size)) return { paths, info };
  }
  throw new Error('Локальные модели Whisper и Silero не найдены. Установите их в Studio Local или укажите папку CLAUDO_DICTATION_MODELS.');
}

export function encodeDictationWav(samples) {
  const pcm = new Float32Array(samples);
  const wav = Buffer.alloc(44 + pcm.length * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.length * 2, 40);
  let filtered = 0;
  let previous = 0;
  for (let i = 0; i < pcm.length; i++) {
    const sample = Number.isFinite(pcm[i]) ? Math.max(-1, Math.min(1, pcm[i])) : 0;
    filtered = 0.9714 * (filtered + sample - previous);
    previous = sample;
    wav.writeInt16LE(Math.round(Math.max(-32768, Math.min(32767, filtered * 32768))), 44 + i * 2);
  }
  return wav;
}

export async function runWhisperCli(executable, paths, samples, final, signal, executableArgs = []) {
  signal.throwIfAborted();
  const wav = encodeDictationWav(samples);
  const threads = String(Math.max(1, Math.min(6, availableParallelism() - 1)));
  const context = String(Math.min(1500, Math.max(512, Math.ceil(samples.byteLength / (4 * 320)) + 64)));
  const cwd = dirname(paths[0]);
  // Windows spawns with a Unicode working directory, even when the CLI's
  // narrow argv encoding cannot represent its absolute path.
  const args = [...executableArgs, '-m', basename(paths[0]), '-f', '-', '-l', 'ru', '-ng', '-nt', '-np', '-nf', '-otxt', '-of', '-', '-ac', context,
    '-t', threads, '-bo', '1', '-bs', final ? '5' : '1',
    '--vad', '--vad-model', basename(paths[1]), '--vad-min-speech-duration-ms', '160',
    '--vad-min-silence-duration-ms', '350', '--vad-speech-pad-ms', '100',
    '--prompt', 'Claudo, Claude Code, OpenChamber, OpenCode, Codex, Electron, JavaScript, TypeScript, Windows.'];
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    let bytes = 0;
    let failure;
    let timedOut = false;
    const abort = () => { failure = new Error('Диктовка остановлена.'); child.kill(); };
    const timeout = setTimeout(() => { timedOut = true; child.kill(); }, final ? 90_000 : 14_000);
    signal.addEventListener('abort', abort, { once: true });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= 64_000) chunks.push(chunk);
      else { failure = new Error('Whisper вернул слишком длинный ответ.'); child.kill(); }
    });
    child.once('error', () => { failure ??= new Error('Не удалось запустить локальный Whisper на Windows.'); });
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      clearTimeout(timeout);
      if (failure) reject(failure);
      else if (timedOut && !final) resolve('');
      else if (timedOut) reject(new Error('Whisper слишком долго распознаёт запись.'));
      else if (code !== 0 && (code >>> 0) === 0xc0000135) reject(new Error('Не найдена системная библиотека Windows. Распакуйте приложение целиком и проверьте обновления Windows.'));
      else if (code !== 0) reject(new Error('Whisper не смог распознать запись на Windows.'));
      else resolve(Buffer.concat(chunks).toString('utf8').trim());
    });
    child.stdin.end(wav);
  });
}

export async function recognizeWindowsDictation(executable, paths, samples, final, signal, executableArgs = []) {
  try {
    return await runWhisperCli(executable, paths, samples, final, signal, executableArgs);
  } catch {
    signal.throwIfAborted();
    if (!final) return ''; // The full phrase stays in the renderer for final inference.
    return runWhisperCli(executable, paths, samples, true, signal, executableArgs);
  }
}

function connectWorker(executable, paths, { executableArgs, startupTimeout, partialTimeout, finalTimeout }) {
  // Forward no provider credentials or API configuration to the native helper.
  const child = spawn(executable, [...executableArgs, ...paths], { stdio: ['pipe', 'pipe', 'ignore'], env: {}, windowsHide: true });
  let data = Buffer.alloc(0);
  let waiting;
  let closed = false;
  const exited = new Promise((resolve) => child.once('close', resolve));

  function close(message = workerFailure) {
    if (closed) return;
    closed = true;
    if (waiting) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error(message));
      waiting = undefined;
    }
    child.kill('SIGKILL');
  }
  function readReply(timeout, timeoutMessage) {
    if (closed || waiting) return Promise.reject(new Error(workerFailure));
    return new Promise((resolve, reject) => {
      waiting = { resolve, reject, timer: setTimeout(() => close(timeoutMessage), timeout) };
    });
  }

  const ready = readReply(startupTimeout, 'Локальный Whisper слишком долго запускается.');
  ready.catch(() => {});
  child.once('error', () => close());
  child.once('exit', () => close());
  child.stdin.on('error', () => close());
  child.stdout.on('data', (chunk) => {
    if (closed) return;
    data = data.length ? Buffer.concat([data, chunk]) : chunk;
    if (data.length < 8) return;
    const status = data.readUInt32LE(0);
    const length = data.readUInt32LE(4);
    if (length > 64_000 || !waiting || data.length > length + 8) { close(); return; }
    if (data.length < length + 8) return;
    const { timer, resolve, reject } = waiting;
    waiting = undefined;
    clearTimeout(timer);
    const text = data.toString('utf8', 8).trim();
    data = Buffer.alloc(0);
    if (status) reject(new Error('Whisper не смог обработать запись.'));
    else resolve(text);
  });

  return {
    close, ready, exited,
    async recognize(samples, final) {
      await ready;
      const response = readReply(final ? finalTimeout : partialTimeout, 'Whisper слишком долго распознаёт запись.');
      if (!closed) {
        const header = Buffer.allocUnsafe(8);
        header.writeUInt32LE(samples.byteLength / 4);
        header.writeUInt32LE(Number(final), 4);
        child.stdin.write(header);
        child.stdin.write(Buffer.from(samples));
      }
      return response;
    },
  };
}

export function createMacDictationWorker(executable, paths, signal, {
  executableArgs = [], startupTimeout = 35_000, partialTimeout = 4_000, finalTimeout = 25_000,
} = {}) {
  let worker;
  function getWorker() {
    signal.throwIfAborted();
    return worker ??= connectWorker(executable, paths, { executableArgs, startupTimeout, partialTimeout, finalTimeout });
  }
  signal.addEventListener('abort', () => worker?.close('Диктовка остановлена.'), { once: true });
  getWorker(); // Load the model while the microphone opens.
  return {
    get ready() { return getWorker().ready; },
    async recognize(samples, final) {
      const attempts = final ? 2 : 1;
      for (let i = 0; i < attempts; i++) {
        const current = getWorker();
        try { return await current.recognize(samples, final); }
        catch (error) {
          current.close();
          await current.exited;
          if (worker === current) worker = undefined;
          signal.throwIfAborted();
          if (!final) return ''; // The complete phrase stays in the renderer's buffer.
          if (i === attempts - 1) throw error;
        }
      }
    },
  };
}

export class DictationEngine {
  #active;
  #verified = new Map();
  constructor(profile, executable, { windows = false } = {}) {
    this.profile = profile;
    this.executable = executable;
    this.windows = windows;
  }
  get armed() { return Boolean(this.#active); }

  async begin(id) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new Error('Неверный идентификатор диктовки.');
    if (this.#active) throw new Error('Диктовка уже запущена.');
    if (!this.executable) throw new Error('В этой сборке нет локального распознавания речи.');
    const active = { id, abort: new AbortController(), busy: false };
    this.#active = active;
    try {
      await access(this.executable, constants.X_OK).catch(() => {
        throw new Error(this.windows ? 'Whisper не найден. Распакуйте весь архив приложения.' : workerFailure);
      });
      const models = await findModels(this.profile, this.windows ? dirname(this.executable) : undefined);
      active.abort.signal.throwIfAborted();
      active.worker = this.#prepare(active, models);
      active.worker.catch(() => {});
    } catch (error) {
      this.cancel(id);
      throw error;
    }
  }

  async ready(id) {
    const active = this.#active;
    if (!active || active.id !== id || !active.worker) throw new Error('Диктовка не запущена.');
    const worker = await active.worker;
    await worker.ready;
  }

  async #prepare(active, { paths, info }) {
    await Promise.all(paths.map(async (path, i) => {
      const identity = [info[i].ino, info[i].size, info[i].mtimeMs, info[i].ctimeMs].join(':');
      if (this.#verified.get(path) === identity) return;
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path, { signal: active.abort.signal, highWaterMark: 1024 * 1024 })) hash.update(chunk);
      if (hash.digest('hex') !== dictationAssets[i].sha) throw new Error('Файл локальной модели повреждён. Проверьте комплект диктовки.');
      this.#verified.set(path, identity);
    }));
    active.abort.signal.throwIfAborted();
    if (this.windows) return { recognize: (samples, final) => recognizeWindowsDictation(this.executable, paths, samples, final, active.abort.signal) };
    return createMacDictationWorker(this.executable, paths, active.abort.signal);
  }

  async recognize({ id, samples, final } = {}) {
    const active = this.#active;
    if (!active?.worker || id !== active.id || active.busy) throw new Error('Диктовка не запущена или уже распознаёт запись.');
    if (!(samples instanceof ArrayBuffer) || !samples.byteLength || samples.byteLength > maxBytes || samples.byteLength % 4 || typeof final !== 'boolean') {
      throw new Error('Неверный фрагмент записи.');
    }
    active.busy = true;
    try {
      const worker = await active.worker;
      active.abort.signal.throwIfAborted();
      return await worker.recognize(samples, final);
    } finally { active.busy = false; }
  }

  cancel(id) {
    if (!this.#active || (id !== undefined && id !== this.#active.id)) return;
    const active = this.#active;
    this.#active = undefined;
    active.abort.abort();
  }
}
