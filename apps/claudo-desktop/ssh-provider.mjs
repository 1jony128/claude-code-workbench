import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import { fileURLToPath } from 'node:url';
import { requestHaikuTitle, sshConnectorId, startClaude, titleModel } from './cli.mjs';
import { readSshProjectInstructions } from './ssh-instructions.mjs';
import { createSshTurnTransport } from './ssh-turn-transport.mjs';
import { startWindowsSshTurn } from './windows-ssh-turn.mjs';

const execute = promisify(execFile);
export const windowsSsh = process.platform === 'win32';
export const sshAvailable = process.platform === 'darwin' || windowsSsh;
const ssh = windowsSsh ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh';
const sshEnvironment = ['HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'SSH_AUTH_SOCK', 'LANG', 'LC_ALL', 'TMPDIR',
  ...(windowsSsh ? ['SystemRoot', 'USERPROFILE', 'USERNAME', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA'] : [])];
const localSshEnv = () => Object.fromEntries(sshEnvironment.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
const options = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8',
  '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
  '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'PermitLocalCommand=no',
  ...(!windowsSsh ? ['-o', 'ControlPersist=no'] : [])];
const bootstrap = `set -eu
umask 077
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
IFS= read -r CLAUDE_DESKTOP_BRIDGE
export CLAUDE_DESKTOP_BRIDGE
IFS= read -r bridge_bytes
command -v claude >/dev/null
head -c "$bridge_bytes" > "$scratch/gateway.mjs"`;
const quoteShell = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const remote = (script) => 'bash -c ' + quoteShell(script);
const remoteCommand = remote(bootstrap + '\nTMPDIR="$scratch" timeout --kill-after=4 900 node "$scratch/gateway.mjs"');
const resumableCommand = remote(bootstrap + `
nohup bash -c ${quoteShell('scratch=$1; trap \'rm -rf "$scratch"\' EXIT; TMPDIR="$scratch" timeout --kill-after=4 8h node "$scratch/gateway.mjs"')} bridge "$scratch" </dev/null >"$scratch/ready" 2>/dev/null &
worker=$!
for ((i=0;i<100;i++)); do
  if grep -m1 -E '^READY [0-9]+$' "$scratch/ready" 2>/dev/null; then trap - EXIT; exit 0; fi
  kill -0 "$worker" 2>/dev/null || exit 1
  sleep 0.1
done
kill "$worker" 2>/dev/null || true
exit 1`);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reconnectDelays = [1000, 2500, 5000];
const actionTimeout = 14 * 60_000 + 3000;
const stopText = 'Не удалось подключиться по SSH. Проверьте алиас, ключ хоста и доступ к серверу без пароля.';
const historyConflictText = 'На SSH-сервере конфликт файлов истории этого чата. Проверьте копии истории на сервере. Серверная история не изменена.';
const historyMissingText = 'На SSH-сервере не найдена история этого чата. Начните новый чат.';
const localHistoryConflictText = 'Обнаружен конфликт локальных файлов истории. История не изменена.';
const localHistoryMissingText = 'Не найдена локальная история этого чата.';
const upstreamMessages = new Map([
  ['authentication_failed', 'Проверьте API-ключ Anthropic на SSH-сервере и его права.'],
  ['oauth_org_not_allowed', 'Организация аккаунта не разрешает пользоваться Claude Code на SSH-сервере. Проверьте подключённый аккаунт.'],
  ['account_on_hold', 'Аккаунт Claude Code на SSH-сервере приостановлен. Проверьте статус аккаунта.'],
  ['billing_error', 'Claude Code на SSH-сервере сообщил об ошибке оплаты. Проверьте подписку или баланс аккаунта.'],
  ['credits_required', 'Проверьте баланс и бюджет API на аккаунте владельца сервера.'],
  ['rate_limit', 'Достигнут лимит запросов Claude Code на SSH-сервере. Проверьте использование в аккаунте и повторите позже.'],
  ['model_not_found', 'Выбранная модель недоступна для аккаунта Claude Code на SSH-сервере. Выберите другую модель.'],
  ['overloaded', 'Сервис Claude временно перегружен. Повторите запрос позже.'],
  ['server_error', 'Сервис Claude не завершил запрос из-за ошибки на своей стороне. Проверьте историю чата перед повторной отправкой.'],
  ['max_output_tokens', 'Claude Code достиг лимита длины ответа. Попросите ответить короче или разбейте задачу.'],
  ['prompt_too_long', 'Запрос не помещается в контекст выбранной модели. Сократите сообщение или вложения. Если в чате уже есть история, попробуйте сжать контекст.'],
  ['autocompact_thrashing', 'Автосжатие остановлено: контекст несколько раз заполнился снова. Попросите Claude читать большие файлы по частям или выполните /compact с уточнением, что оставить.'],
]);
const historyWriteMessages = new Map([
  ['ENOSPC', 'Не удалось полностью сохранить историю на SSH-сервере: закончилось место на диске. Освободите место перед следующим запросом.'],
  ['EDQUOT', 'Не удалось полностью сохранить историю на SSH-сервере: исчерпана дисковая квота. Проверьте квоту перед следующим запросом.'],
  ['unverified_compaction', 'Сервер не подтвердил сохранение сжатой истории. Проверьте контекст перед повторным сжатием.'],
  ['compact_tail_unverified', 'SSH-сервер не подтвердил запись выборочного сжатия. Проверьте историю перед следующим запросом.'],
]);
const localCompactionWriteErrors = new Map([
  ['ENOSPC', 'Не удалось сохранить историю сжатия: на Маке закончилось место. Очередь приостановлена.'],
  ['EDQUOT', 'Не удалось сохранить историю сжатия: на Маке исчерпана дисковая квота. Очередь приостановлена.'],
  ['unverified_compaction', 'Claude Code не подтвердил запись резюме сжатия в локальной истории.'],
  ['compact_tail_unverified', 'Не удалось подтвердить состояние истории после сжатия. Очередь приостановлена.'],
]);
const turnActivities = ['idle', 'compacting', 'thinking', 'searching'];

export function isSshAlias(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(value);
}

async function freePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

export function readSshReadyPort(child, signal) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(failed, 15_000);
    function cleanup() {
      clearTimeout(timer);
      child.stdout.off('data', read);
      child.off('close', failed);
      child.off('error', failed);
      signal.removeEventListener('abort', failed);
    }
    function failed() { cleanup(); reject(new Error(stopText)); }
    function read(chunk) {
      output = (output + chunk).slice(-1024);
      const match = /(?:^|\n)READY ([0-9]{1,5})\r?\n/.exec(output);
      if (!match) return;
      const port = Number(match[1]);
      if (port < 1 || port > 65535) return failed();
      cleanup();
      resolve(port);
    }
    child.stdout.on('data', read);
    child.once('close', failed);
    child.once('error', failed);
    signal.addEventListener('abort', failed, { once: true });
    if (signal.aborted) failed();
  });
}

async function openTurnWire(alias, workerPort, hostId, key, signal) {
  if (windowsSsh) return openDirectWire(alias, workerPort, key, signal, hostId);
  const controlDir = await mkdtemp('/tmp/claude-ssh-');
  const control = join(controlDir, 'ctl');
  const env = localSshEnv();
  const child = spawn(ssh, [...options, '-o', 'ClearAllForwardings=yes', '-M', '-S', control, '-N', alias],
    { stdio: 'ignore', env });
  child.on('error', () => {});
  const closed = new Promise((resolve) => child.once('close', resolve));
  void closed.then(() => rm(controlDir, { recursive: true, force: true })).catch(() => {});
  const close = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); };
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    for (;;) {
      timeout.throwIfAborted();
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(stopText);
      if (await access(control).then(() => true, () => false)) break;
      await wait(100, undefined, { signal: timeout });
    }
    const port = await freePort();
    await execute(ssh, [...options, '-S', control, '-O', 'forward', '-L', `127.0.0.1:${port}:127.0.0.1:${workerPort}`, alias],
      { timeout: 8000, signal: timeout, env });
    const url = 'http://127.0.0.1:' + port;
    const verify = await fetch(url + '/qa-status', { signal: timeout, headers: { authorization: 'Bearer ' + key } });
    if (!verify.ok) { await verify.body?.cancel(); throw new Error(stopText); }
    if ((await verify.json()).hostId !== hostId) throw new Error(stopText);
    return { url, close, closed };
  } catch (error) {
    close();
    throw error;
  }
}

// Win32 OpenSSH lacks ControlMaster. Use direct-tcpip over stdio on each TCP connection.
async function openDirectWire(alias, workerPort, key, signal, hostId) {
  const sockets = new Set();
  const listener = createServer((socket) => {
    if (sockets.size >= 16) { socket.destroy(); return; }
    sockets.add(socket);
    const child = spawn(ssh, [...options, '-o', 'ClearAllForwardings=yes', '-W', '127.0.0.1:' + workerPort, alias],
      { stdio: ['pipe', 'pipe', 'ignore'], env: localSshEnv(), windowsHide: true });
    const destroy = () => socket.destroy();
    child.on('error', destroy);
    child.stdin.on('error', destroy);
    child.stdout.on('error', destroy);
    child.once('close', () => socket.end());
    socket.on('error', destroy);
    socket.once('close', () => { sockets.delete(socket); child.kill(); });
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  const closed = new Promise((resolve) => listener.once('close', resolve));
  const close = () => {
    listener.close();
    for (const socket of sockets) socket.destroy();
  };
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + listener.address().port;
    const response = await fetch(url + '/qa-status', { signal: deadline, redirect: 'error',
      headers: { authorization: 'Bearer ' + key } });
    if (!response.ok) { await response.body?.cancel(); throw new Error(stopText); }
    const status = await response.json();
    if (hostId && status.hostId !== hostId) throw new Error(stopText);
    return { url, close, closed };
  } catch (error) {
    close();
    throw error;
  }
}

async function openGateway(alias, config, signal, local, recovery) {
  if (!local && (!sshAvailable || !isSshAlias(alias))) throw new Error(stopText);
  const key = randomBytes(32).toString('hex');
  const module = new URL('./ssh-gateway-server.mjs', import.meta.url);
  const source = local ? undefined : await readFile(module);
  const controlDir = local || recovery || windowsSsh ? undefined : await mkdtemp('/tmp/claude-ssh-');
  let worker;
  let closed;
  let request;
  let heartbeat;
  let transport;
  let directWire;
  async function close(stop = false) {
    clearInterval(heartbeat);
    if (request) {
      if (stop) await request('/qa-stop', 'POST').then((res) => res.body?.cancel()).catch(() => {});
      await request('/qa-exit', 'POST').then((res) => res.body?.cancel()).catch(() => {});
      await Promise.race([closed, delay(1200)]);
    }
    transport?.close();
    directWire?.close();
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      worker.stdin.end();
      await Promise.race([closed, delay(900)]);
      worker.kill('SIGTERM');
    }
    if (controlDir) await rm(controlDir, { recursive: true, force: true }).catch(() => {});
  }
  try {
    signal.throwIfAborted();
    const env = localSshEnv();
    const control = controlDir && join(controlDir, 'ctl');
    const metadata = JSON.stringify({ ...config, key, ...(recovery ? { resumableTurn: true } : { keepAlive: true }),
      ...(local ? { localWorkspace: local.cwd } : {}) });
    const stdio = ['pipe', 'pipe', 'ignore'];
    if (local) {
      delete env.SSH_AUTH_SOCK;
      const windows = process.platform === 'win32';
      if (windows) {
        for (const name of ['USERPROFILE', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'CLAUDE_CODE_GIT_BASH_PATH']) {
          if (process.env[name] !== undefined) env[name] = process.env[name];
        }
      }
      env.PATH = [join(homedir(), '.local', 'bin'), ...(windows ? [] : ['/opt/homebrew/bin', '/usr/local/bin']), env.PATH].filter(Boolean).join(delimiter);
      worker = spawn(process.execPath, [fileURLToPath(module)], { stdio, windowsHide: true, env: { ...env,
        ELECTRON_RUN_AS_NODE: '1', CLAUDE_DESKTOP_BRIDGE: metadata, CLAUDE_CONFIG_DIR: local.configDir,
        ...(local.key ? { CLAUDE_DESKTOP_HISTORY_KEY: local.key } : {}),
      } });
    } else if (recovery) {
      worker = spawn(ssh, [...options, '-o', 'ClearAllForwardings=yes', alias, resumableCommand], { stdio, env, windowsHide: true });
    } else if (windowsSsh) {
      worker = spawn(ssh, [...options, '-o', 'ClearAllForwardings=yes', alias, remoteCommand], { stdio, env, windowsHide: true });
    } else {
      worker = spawn(ssh, [...options, '-o', 'ClearAllForwardings=yes', '-M', '-S', control, alias, remoteCommand], { stdio, env });
    }
    worker.on('error', () => {});
    closed = new Promise((resolve) => worker.once('close', resolve));
    worker.stdin.on('error', () => {});
    const port = readSshReadyPort(worker, signal);
    if (source) {
      const input = Buffer.concat([Buffer.from(metadata + '\n' + source.length + '\n'), source]);
      if (recovery) worker.stdin.end(input);
      else worker.stdin.write(input);
    }
    const workerPort = await port;
    let url;
    if (recovery) {
      transport = await createSshTurnTransport({ key, onReconnect: recovery.onChange,
        ...(windowsSsh ? { leaseTimeout: 15_000 } : {}),
        dial: (wireSignal) => openTurnWire(alias, workerPort, recovery.hostId, key, wireSignal) });
      url = transport.url;
    } else {
      heartbeat = setInterval(() => {
        if (!worker.stdin.destroyed) worker.stdin.write('\n');
      }, 4000);
      void closed.then(() => clearInterval(heartbeat));
      if (!local && windowsSsh) {
        directWire = await openDirectWire(alias, workerPort, key, signal);
        url = directWire.url;
      } else {
        const localPort = local ? workerPort : await freePort();
        if (!local) await execute(ssh, [...options, '-S', control, '-O', 'forward', '-L', `127.0.0.1:${localPort}:127.0.0.1:${workerPort}`, alias],
          { timeout: 8000, signal, env });
        url = 'http://127.0.0.1:' + localPort;
      }
    }
    signal.throwIfAborted();
    const call = (path, init) => transport ? transport.request(path, init, {
      retryGet: (init.method ?? 'GET') === 'GET', noReconnect: ['/qa-stop', '/qa-exit'].includes(path),
    }) : fetch(url + path, init);
    request = (path, method = 'GET', timeout = 2000, signal) => {
      const deadline = AbortSignal.timeout(windowsSsh ? Math.max(timeout, 12_000) : timeout);
      return call(path, { method, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { authorization: 'Bearer ' + key } });
    };
    const readStatus = async (path, timeout, signal) => {
      const health = await request(path, 'GET', timeout, signal);
      if (!health.ok) { await health.body?.cancel(); throw new Error(stopText); }
      return health.json();
    };
    const status = (timeout, signal) => readStatus('/qa-status', timeout, signal);
    async function perform(input, signal, path = '/session-action', timeout = actionTimeout) {
      const response = await call(path, {
        method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify(input), signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      });
      if (!response.ok) {
        if (response.status === 409) {
          const reason = (await response.json().catch(() => null))?.reason;
          if (reason === 'history_conflict' || reason === 'history_missing') return { succeeded: false, reason };
        }
        if (!response.bodyUsed) await response.body?.cancel();
        return { succeeded: false, outcomeUnknown: response.status === 409 || response.status >= 500 };
      }
      return response.json();
    }
    return { url, key, close, closed: transport?.closed ?? closed, status, perform,
      waitForAction: (signal) => readStatus('/qa-status?wait=session-action', actionTimeout, signal),
      async installTitle(title, signal) {
        const response = await call('/session-title', {
          method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
          signal: AbortSignal.any([signal, AbortSignal.timeout(windowsSsh ? 12_000 : 4000)]), body: JSON.stringify({ title }),
        });
        await response.body?.cancel();
        return response.ok;
      },
      async installInstructions(text, signal) {
        const response = await call('/project-instructions', {
          method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
          signal: AbortSignal.any([signal, AbortSignal.timeout(windowsSsh ? 12_000 : 4000)]), body: JSON.stringify({ text }),
        });
        await response.body?.cancel();
        return response.ok;
      },
      async waitForAdmission(signal) {
        const response = await call('/turn-admission', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(transport ? 85_000 : 45_000)]), headers: { authorization: 'Bearer ' + key },
        });
        if (!response.ok) { await response.body?.cancel(); return false; }
        return (await response.json()).accepted === true;
      },
      async watchTurnActivity(signal, onChange) {
        for (let attempt = 0; ; attempt++) {
          try {
            const response = await call('/turn-activity', { signal, headers: { authorization: 'Bearer ' + key } });
            if (!response.ok || response.headers.get('content-type') !== 'application/octet-stream' || !response.body) {
              await response.body?.cancel();
              return;
            }
            for await (const chunk of response.body) {
              for (const byte of chunk) {
                const phase = turnActivities[byte - 48];
                if (signal.aborted || !phase) return;
                onChange(phase);
              }
            }
            return;
          } catch (error) {
            if (!transport || signal.aborted || attempt >= 5) throw error;
          }
        }
      },
      async stop() {
        const response = await request('/qa-stop', 'POST');
        await response.body?.cancel();
        return response.ok;
      },
      async rollback() {
        const response = await request('/session-rollback', 'POST');
        if (response.ok) return (await response.json()).rolledBack === true;
        await response.body?.cancel();
        return false;
      },
    };
  } catch {
    await close();
    throw new Error(local ? 'Не удалось запустить проверку локальной истории Claude Code.' : stopText);
  }
}

export function validSshHostId(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

async function connectForTurn(alias, config, signal, recovery) {
  for (let attempt = 0; ; attempt++) {
    let gateway;
    try {
      signal.throwIfAborted();
      gateway = await openGateway(alias, config, signal, undefined, recovery);
      const health = await gateway.status(undefined, signal);
      signal.throwIfAborted();
      return { gateway, health };
    } catch (error) {
      await gateway?.close();
      if (!recovery || signal.aborted || attempt === reconnectDelays.length) throw error;
      if (!attempt) recovery.onChange(true);
      await wait(reconnectDelays[attempt], undefined, { signal });
    }
  }
}

export async function probeSsh(alias) {
  const gateway = await openGateway(alias, { checkHost: true }, AbortSignal.timeout(20_000));
  try {
    const { hostId, apiKeyConfigured } = await gateway.status();
    if (!validSshHostId(hostId)) throw new Error(stopText);
    if (!apiKeyConfigured) throw new Error('Настройте API-ключ Anthropic на SSH-сервере перед подключением.');
    return hostId;
  } finally { await gateway.close(); }
}

export async function generateSshTitle({ alias, hostId }, firstPrompt, signal) {
  if (!validSshHostId(hostId)) return null;
  const { gateway, health } = await connectForTurn(alias, { model: titleModel, effort: 'low', sideOnly: true, ephemeralTitle: true }, signal);
  try {
    if (health.hostId !== hostId || !health.apiKeyConfigured) return null;
    return await requestHaikuTitle(gateway.url, { authorization: 'Bearer ' + gateway.key }, firstPrompt, signal);
  } finally { await gateway.close(signal.aborted); }
}

const usageWindows = new Map([
  ['session', 'five_hour'], ['week (all models)', 'seven_day'],
  ['week (opus only)', 'seven_day_opus'], ['week (opus)', 'seven_day_opus'],
  ['week (sonnet only)', 'seven_day_sonnet'], ['week (sonnet)', 'seven_day_sonnet'],
  ['week (fable only)', 'seven_day_fable'], ['week (fable)', 'seven_day_fable'],
]);

const terminalText = (output) => stripVTControlCharacters(output.replace(/\x1b\[\d*[CG]/g, ' '))
  .replace(/\r\n?/g, '\n');

// Ink updates the usage panel with cursor writes, including overwrites without labels.
function usageTerminalScreen(output) {
  const height = 36;
  const width = 100;
  const rows = Array.from({ length: height }, () => []);
  let x = 0;
  let y = 0;
  let saved = [0, 0];
  for (const [part, args, command] of output.matchAll(/\x1b\[([0-?]*)([ -\/]*[@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][\w]|\x1b.|[\s\S]/gu)) {
    if (command) {
      const [first, second] = args.split(';').map(Number);
      const count = first || 1;
      if (command === 'A') y -= count;
      if (command === 'B') y += count;
      if (command === 'C') x += count;
      if (command === 'D') x -= count;
      if (command === 'G') x = count - 1;
      if (command === 'H' || command === 'f') { y = count - 1; x = (second || 1) - 1; }
      if (command === 'J') {
        rows.forEach((row, index) => {
          if (first === 2 || (first === 0 && index > y) || (first === 1 && index < y)) row.length = 0;
          else if (index === y && first === 0) row.splice(x);
          else if (index === y && first === 1) row.fill(' ', 0, x + 1);
        });
      }
      if (command === 'h' && args === '?1049') {
        rows.forEach((row) => { row.length = 0; });
        x = y = 0;
      }
      if (command === 'K') {
        if (first === 1) rows[y].fill(' ', 0, x + 1);
        else rows[y].splice(first === 2 ? 0 : x);
      }
      x = Math.max(0, Math.min(width - 1, x));
      y = Math.max(0, Math.min(height - 1, y));
    } else if (part === '\x1b7') saved = [x, y];
    else if (part === '\x1b8') [x, y] = saved;
    else if (part === '\r') x = 0;
    else if (part === '\n') {
      x = 0;
      if (y < height - 1) y++;
      else { rows.shift(); rows.push([]); }
    } else if (part >= ' ' && part !== '\x7f' && !part.startsWith('\x1b') && x < width) {
      const row = rows[y];
      while (row.length < x) row.push(' ');
      row[x++] = part;
    }
  }
  return rows.map((row) => row.join('')).join('\n');
}

export function parseSshUsageScreen(output) {
  const text = usageTerminalScreen(output);
  const limits = {};
  for (const match of text.matchAll(/^ *Current (session|week \([^\n)]{1,24}\)) *\n[ █-▏]*(\d{1,3})% used *\n(?: *Resets ([\w ,:/+()-]{1,64}) *\n)?/gim)) {
    const type = usageWindows.get(match[1].toLowerCase());
    const percent = Number(match[2]);
    if (type && percent <= 100) limits[type] = { utilization: percent / 100, resetLabel: match[3]?.trim() };
  }
  return limits;
}


export function parseContextReport(report) {
  if (typeof report !== 'string' || report.length > 24_000) return null;
  const token = '(\\d+(?:\\.\\d+)?[km]?)';
  const totals = new RegExp('^\\*\\*Tokens:\\*\\*\\s+' + token + '\\s*/\\s*' + token + '\\s+\\((\\d+(?:\\.\\d+)?)%\\)\\s*$', 'im').exec(report);
  if (!totals) return null;
  // Ignore detailed tables (tools/skills names); only the provider's category totals are displayable.
  const section = /^### Estimated usage by category\s*\n([\s\S]*?)(?=^#{1,6} |$(?![\s\S]))/im.exec(report)?.[1] ?? '';
  const row = new RegExp('^\\|\\s*([^|]{1,80}?)\\s*\\|\\s*' + token + '\\s*\\|\\s*(?:(\\d+(?:\\.\\d+)?)%|[-—])\\s*\\|\\s*$', 'i');
  const percent = Number(totals[3]);
  if (!Number.isFinite(percent) || percent < 0) return null;
  const categories = section.split('\n').flatMap((line) => {
    const match = row.exec(line);
    return match && (match[3] === undefined || Number(match[3]) <= 100)
      ? [{ label: match[1], tokens: match[2], percent: match[3] ?? null }] : [];
  }).slice(0, 24);
  const overflow = percent >= 100 && new RegExp('^\\*\\*Over limit:\\*\\*[ \\t]+Context exceeds the ' + token +
    '-token limit by ' + token + ' tokens?\\b', 'im').exec(report);
  const amount = overflow ? Number.parseFloat(overflow[2]) : 0;
  const overBy = overflow && overflow[1].toLowerCase() === totals[2].toLowerCase() && Number.isFinite(amount) && amount > 0
    ? overflow[2] : undefined;
  const overLimit = percent > 100 || overBy !== undefined;
  return { used: totals[1], limit: totals[2], percent, categories, ...(overLimit ? { overLimit: true } : {}), ...(overBy ? { overBy } : {}) };
}

function publishContext(launch, status, trigger) {
  if (historyWriteMessages.has(status.historyWriteError)) return;
  const boundaries = Array.isArray(status.compactions) ? status.compactions : [];
  for (const metadata of boundaries) {
    if (metadata?.trigger === trigger) launch.onEvent?.({ type: 'system', subtype: 'compact_boundary', compact_metadata: metadata });
  }
  const context = status.context;
  if ((context === null && (boundaries.length || status.succeeded === true)) ||
      (Number.isInteger(context) && context >= 0 && context <= 100)) {
    const estimate = trigger === 'manual' && context !== null && status.contextEstimate === true;
    launch.onEvent?.({ type: 'remote_context', context, ...(estimate ? { estimate: true } : {}) });
  }
}

async function stopAndConfirm(gateway) {
  const stopConfirmed = await gateway.stop().catch(() => false);
  let status;
  const deadline = Date.now() + 2600;
  while (Date.now() < deadline) {
    const remaining = Math.min(2000, Math.max(1, deadline - Date.now()));
    const snapshot = await gateway.status(remaining).catch(() => null);
    if (snapshot) status = snapshot;
    if (status?.finished || (stopConfirmed && status?.started === false && status.accepted !== true)) {
      return { status, settled: true };
    }
    if (Date.now() < deadline) await delay(Math.min(120, deadline - Date.now()));
  }
  return { status, settled: false };
}

export function startSshClaude(launch, { alias, hostId, expectResume }, action) {
  if (!sshAvailable || !isSshAlias(alias) || !validSshHostId(hostId)) throw new Error('Для этого чата нужен настроенный SSH-сервер.');
  return startClaudeBridge(launch, { alias, hostId, expectResume }, action);
}

function startClaudeBridge(launch, { alias, hostId, expectResume }, action) {
  const local = Boolean(launch.session.localHistory);
  if (local && !['fork', 'rename'].includes(action?.type)) throw new Error('Неизвестное действие с локальной историей.');
  const controller = new AbortController();
  let child;
  let stopped = false;
  let clearTurnActivity;
  const compactionAction = action?.type === 'compact' || action?.type === 'compact-prefix';

  async function run() {
    let gateway;
    let outcome;
    let established = false;
    let resumable = false;
    let inspection;
    let forkPrepared = false;
    let forkOutcomeReceived = false;
    let forkDestinationUnverified = false;
    let contextPublished = false;
    let verifiedGateway = false;
    let historyWarning;
    let historyNotice;
    let forkPoint;
    let requestMayHaveReachedServer = false;
    let resumeUnconfirmed = false;
    let reconnecting = false;
    let turnActivity = 'idle';
    const showReconnect = (value) => {
      if (stopped || reconnecting === value) return;
      reconnecting = value;
      launch.onEvent?.({ type: 'remote_activity', phase: value ? 'reconnecting' : turnActivity });
    };
    function notePrefixCleanup(status) {
      if (action?.type === 'compact-prefix' && status.stageCleanupUnconfirmed === true) {
        historyNotice = 'На SSH-сервере могла остаться временная копия истории. Автоматически удалять её небезопасно.';
      }
    }
    function noteUnverifiedFork(status) {
      if (status.forkCleanupUnconfirmed !== true) return;
      forkDestinationUnverified = true;
      historyWarning = [stopped && 'Создание форка отменено.', historyWarning,
        (local ? 'На Маке' : 'На сервере') + ' мог остаться файл незавершённого форка. Исходный чат не изменён.'].filter(Boolean).join(' ');
    }
    try {
      const { id: sessionId, model, effort, sshMode: mode, title, titleIsCustom } = launch.session;
      const sideOnly = !action && Boolean(launch.session.sideOf);
      const connectorIds = !sideOnly && !action && mode !== 'plan' ? Object.keys(launch.mcpServers ?? {}).filter(sshConnectorId) : [];
      const useInstructions = !sideOnly && !['fork', 'rename'].includes(action?.type);
      const connection = local ? {
        gateway: await openHistoryGateway(launch.session, action.type, controller.signal), health: { resumeAvailable: true },
      } : await connectForTurn(alias, { sessionId, model, effort, mode, connectorIds, expectResume,
        action: action?.type, useInstructions, sideOnly, clientOS: windowsSsh ? 'windows' : undefined,
        fullMacAccess: !windowsSsh && !action && !sideOnly && launch.fullSshAccess === true,
        fullWindowsAccess: windowsSsh && !action && !sideOnly && launch.fullSshAccess === true },
      controller.signal, action ? undefined : { hostId, onChange: showReconnect });
      gateway = connection.gateway;
      const { health } = connection;
      showReconnect(false);
      if (!local && health.hostId !== hostId) {
        outcome = { error: 'SSH-алиас указывает на другой сервер. Этот чат не будет туда отправлен.' };
        return;
      }
      verifiedGateway = true;
      if (health.historyConflict === true) {
        outcome = { error: historyConflictText };
        return;
      }
      if (!local && !health.apiKeyConfigured && (!action || ['context', 'compact', 'compact-prefix'].includes(action.type))) {
        outcome = { error: 'Настройте API-ключ Anthropic на SSH-сервере. Сообщение не отправлено.' };
        return;
      }
      resumable = health.resumeAvailable === true;
      if (expectResume && !health.resumeAvailable) {
        outcome = { error: historyMissingText };
        return;
      }
      if (!action && !resumable && titleIsCustom === true && !await gateway.installTitle(title, controller.signal)) {
        outcome = { error: 'Не удалось сохранить название для нового SSH-чата. Сообщение не отправлено.' };
        return;
      }
      if (useInstructions && launch.instructionsAccess !== false) {
        let instructions;
        try { instructions = await readSshProjectInstructions(launch.session.cwd, { allowMissingRoot: Boolean(action) }); }
        catch {
          outcome = { error: 'Не удалось прочитать CLAUDE.md. Проверьте, что файл доступен и не меняется, и повторите действие.' };
          return;
        }
        controller.signal.throwIfAborted();
        if (instructions && (launch.authorizeInstructions ? await launch.authorizeInstructions() : launch.instructionsAccess === true)) {
          controller.signal.throwIfAborted();
          launch.onInstructionsUsed?.();
          if (!await gateway.installInstructions(instructions, controller.signal)) {
            outcome = { error: 'Не удалось передать CLAUDE.md на SSH-сервер. Действие не выполнено.' };
            return;
          }
        }
      }
      if (action) {
        requestMayHaveReachedServer = true;
        const canRecoverResult = (compactionAction || ['fork', 'rename'].includes(action.type));
        let result = await gateway.perform(action.input, controller.signal).catch((error) => {
          if (!canRecoverResult || stopped) throw error;
          return { outcomeUnknown: true };
        });
        if (canRecoverResult && result.outcomeUnknown === true) {
          if (stopped) return;
          // The POST may still be running. Only read status; never repeat a write.
          let status = await gateway.status().catch(() => null);
          if (!stopped && status?.accepted === true && status.finished !== true) {
            status = await gateway.waitForAction(controller.signal).catch(() => null);
          }
          if (status?.finished !== true) {
            if (!stopped && compactionAction) historyWarning = historyWriteMessages.get('unverified_compaction');
            if (!stopped && action.type === 'rename') outcome = { error: local
              ? 'Не удалось проверить, сохранилось ли название в локальной истории.'
              : 'Связь прервалась. Не удалось проверить, сохранилось ли название на сервере.' };
            return;
          }
          result = status;
        }
        notePrefixCleanup(result);
        if (action.type === 'fork') forkOutcomeReceived = result.outcomeUnknown !== true;
        if (result.reason === 'history_conflict' || result.reason === 'history_missing') {
          outcome = { error: result.reason === 'history_conflict'
            ? local ? localHistoryConflictText : historyConflictText
            : local ? localHistoryMissingText : historyMissingText };
          return;
        }
        historyWarning = historyWriteMessages.get(result.historyWriteError);
        if (result.reason === 'compact_tail_unverified') historyWarning = historyWriteMessages.get(result.reason);
        if (action.type === 'fork') noteUnverifiedFork(result);
        if (action.type === 'context') {
          inspection = result.succeeded === true ? parseContextReport(result.report) : null;
          established = Boolean(inspection);
          outcome = { error: established ? '' : 'Сервер не вернул разбивку контекста.' };
          return;
        }
        if (compactionAction) {
          publishContext(launch, result, 'manual');
          contextPublished = true;
        }
        established = result.succeeded === true && !historyWarning;
        if (action.type === 'rename') {
          outcome = { result: established, error: established ? '' : result.reason === 'title_tail_unverified'
            ? local ? 'Не удалось проверить локальную историю после неполной записи. Проверьте её перед следующим сообщением.'
              : 'Не удалось проверить историю после неполной записи. Проверьте файл чата на сервере перед следующим сообщением.'
            : 'Не удалось подтвердить новое название в истории.' };
          return;
        }
        if (established && action.type === 'fork') {
          forkPrepared = true;
          if (stopped) { established = false; return; }
          try { action.onPrepared(result.forkSummaryBoundary); }
          catch (error) {
            established = false;
            outcome = { error: error.message || 'Не удалось сохранить форк на Маке.' };
            return;
          }
        }
        outcome = { error: established ? '' : result.reason === 'checkpoint_unavailable'
          ? action.type === 'compact-prefix'
            ? 'Эта точка не подходит для выборочного сжатия. Попробуйте выбрать другой ответ или сжать весь контекст.'
            : (local ? 'Не удалось найти выбранный ответ в локальной истории.' : 'Не удалось прочитать выбранную точку в истории на сервере.') + ' Исходный чат не изменён.'
          : action.type === 'compact-prefix' && result.reason === 'history_changed' ? 'История изменилась во время сжатия. Результат не применён.'
          : result.reason === 'destination_conflict'
            ? (local ? 'Место для форка уже занято в локальной истории.' : 'Место для форка уже занято на сервере.') + ' Повторите создание форка.'
          : action.type === 'fork' ? 'Claude Code не подтвердил создание форка.'
          : result.reason === 'too_short' ? 'Недостаточно сообщений для сжатия контекста.'
            : result.upstreamError === 'prompt_too_long' ? 'История слишком велика для сжатия на выбранной модели. Попробуйте модель с большим окном контекста.'
            : upstreamMessages.get(result.upstreamError) ?? 'Claude Code на сервере не подтвердил сжатие контекста.' };
        return;
      }
      if (launch.canLaunchWorkspace && !launch.canLaunchWorkspace()) {
        outcome = { error: 'Дополнительная папка изменилась или доступ отозван. Проверьте список папок чата.' };
        return;
      }
      if (launch.canLaunchStdio && !launch.canLaunchStdio()) {
        outcome = { error: 'Файлы запуска локального коннектора изменились. Разрешите его заново через /mcp.' };
        return;
      }
      let localFailure = false;
      let admitted = false;
      const admission = new AbortController();
      const activity = new AbortController();
      const beforeAdmission = [];
      const showTurnActivity = (phase) => {
        if (turnActivity === phase || (phase !== 'idle' && (stopped || activity.signal.aborted))) return;
        turnActivity = phase;
        if (!reconnecting) launch.onEvent?.({ type: 'remote_activity', phase });
      };
      clearTurnActivity = () => showTurnActivity('idle');
      const markAdmitted = () => {
        if (admitted || stopped) return;
        admitted = true;
        admission.abort();
        launch.onAdmitted?.();
        for (const event of beforeAdmission.splice(0)) launch.onEvent?.(event);
        const signal = AbortSignal.any([controller.signal, activity.signal]);
        if (!signal.aborted) {
          void gateway.watchTurnActivity(signal, showTurnActivity).catch(() => {}).finally(clearTurnActivity);
        }
      };
      outcome = await new Promise((resolve) => {
        launch.onGatewayReady?.(gateway.key);
        controller.signal.throwIfAborted();
        if (launch.fullSshAccess && !launch.canUseFullSshAccess?.()) {
          resolve({ error: 'Полный доступ отозван. Отправьте запрос заново.' });
          return;
        }
        const startExecutor = windowsSsh ? startWindowsSshTurn : startClaude;
        child = startExecutor({ ...launch, key: gateway.key, gateway: gateway.url, transient: true, onClose: resolve,
          ...(windowsSsh ? { onAdmitted: markAdmitted } : {}),
          onEvent(event) {
            if (event.type === 'system' && (event.subtype === 'compact_boundary' ||
                (event.subtype === 'status' && event.status === 'compacting'))) return;
            if (event.type === 'assistant' && event.error) {
              localFailure = true;
              return;
            }
            if (event.type === 'result') {
              localFailure = Boolean(event.is_error || event.subtype !== 'success');
              if (localFailure) return;
            }
            if (admitted || (event.type === 'system' && event.subtype === 'init')) launch.onEvent?.(event);
            else if (beforeAdmission.length < 256) beforeAdmission.push(event);
            else { localFailure = true; child?.stop(); }
          },
        });
        requestMayHaveReachedServer = true;
        void gateway.closed.then(() => child?.stop());
        const signal = AbortSignal.any([controller.signal, admission.signal]);
        void (async () => {
          const accepted = await gateway.waitForAdmission(signal).catch(() => false);
          if (signal.aborted) return;
          const verified = accepted || (await gateway.status().catch(() => null))?.accepted === true;
          if (verified && !signal.aborted) markAdmitted();
        })().catch(() => {});
      }).finally(() => {
        admission.abort();
        clearTurnActivity();
        clearTurnActivity = undefined;
        activity.abort();
      });
      child = undefined;
      if (!stopped) {
        const status = await gateway.status().catch((error) => {
          if (stopped || !outcome.result || outcome.error || localFailure) throw error;
          // Retry the authenticated status read, never the completed turn.
          return gateway.status();
        });
        if (stopped && !status.finished) return;
        if (status.subscriptionLimits) launch.onSubscriptionLimits?.(status.subscriptionLimits);
        historyWarning = historyWriteMessages.get(status.historyWriteError);
        established = status.succeeded === true;
        if (established && typeof status.forkPoint === 'string' &&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(status.forkPoint)) forkPoint = status.forkPoint;
        if (status.accepted === true) markAdmitted();
        resumable ||= status.resumeAvailable === true;
        publishContext(launch, status, 'auto');
        contextPublished = true;
        if (!established || localFailure) {
          outcome.error = (status.historyConflict === true && !status.started ? historyConflictText : upstreamMessages.get(status.upstreamError)) ??
            (!status.started && outcome.error ? outcome.error :
              'Запрос не завершился на SSH-сервере. Проверьте историю чата перед повторной отправкой.');
        }
      }
    } catch (failure) {
      resumeUnconfirmed = !stopped && !action && requestMayHaveReachedServer && !resumable && !contextPublished;
      outcome = { result: false, error: stopped ? '' : local
        ? !requestMayHaveReachedServer ? failure.message : action.type === 'rename'
          ? 'Не удалось подтвердить переименование в локальной истории.' : 'Не удалось подтвердить создание локального форка.'
        : action
        ? 'Связь с SSH-сервером не установлена или прервалась. Действие не будет повторено автоматически.'
        : requestMayHaveReachedServer
          ? 'Связь с SSH-сервером прервалась во время запроса. Проверьте результат перед продолжением: Claude мог уже выполнить часть работы.'
          : 'Не удалось восстановить связь с SSH-сервером. Сообщение не отправлено.' };
    } finally {
      if (stopped && verifiedGateway && !established && action?.type === 'fork' &&
          requestMayHaveReachedServer && !forkOutcomeReceived) {
        const { status, settled } = await stopAndConfirm(gateway);
        if (settled) {
          forkOutcomeReceived = true;
          forkPrepared = status.succeeded === true;
          historyWarning = historyWriteMessages.get(status.historyWriteError);
          noteUnverifiedFork(status);
        }
      }
      if (verifiedGateway && !established && action?.type === 'fork' && !forkDestinationUnverified &&
          (!stopped || forkPrepared || !forkOutcomeReceived)) {
        const rolledBack = await gateway.rollback().catch(() => false);
        if (!rolledBack && (forkPrepared || (requestMayHaveReachedServer && !forkOutcomeReceived))) {
          historyWarning = (outcome?.error || (stopped ? 'Создание форка отменено.' : 'Создание форка не подтверждено.')) +
            (local ? ' Не удалось проверить, остался ли файл форка на Маке.' : ' Не удалось проверить, остался ли файл форка на сервере.');
        }
      }
      if (stopped && verifiedGateway && !contextPublished && (!action || compactionAction)) {
        const { status, settled } = await stopAndConfirm(gateway);
        if (status) {
          notePrefixCleanup(status);
          historyWarning = historyWriteMessages.get(status.historyWriteError) ?? historyWriteMessages.get(status.reason);
          resumable ||= status.resumeAvailable === true;
          if (status.finished) publishContext(launch, status, compactionAction ? 'manual' : 'auto');
        }
        if (requestMayHaveReachedServer && !settled) {
          historyWarning ??= 'После остановки SSH-сервер не подтвердил состояние истории. Проверьте чат перед отправкой следующего сообщения.';
          resumeUnconfirmed = !action && !resumable;
        }
      }
      await gateway?.close(stopped || !established);
      launch.onClose({ ...outcome, error: historyWarning ?? (stopped ? '' : outcome?.error),
        historyNotConfirmed: Boolean(historyWarning), historyNotice, stopped, resumable, resumeUnconfirmed, inspection, forkPoint });
    }
  }

  void run();
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearTurnActivity?.();
      controller.abort();
      child?.stop();
    },
    permission: (...args) => child?.permission(...args) ?? false,
  };
}

export function forkHistorySession({ source, destination, checkpoint, onPrepared }) {
  let runner;
  let published = false;
  let cancelled = false;
  const done = new Promise((resolve, reject) => {
    const start = source.localHistory ? startClaudeBridge : startSshClaude;
    runner = start({
      session: source,
      onClose({ error, stopped }) {
        cancelled = stopped;
        if (published) resolve();
        else if (stopped) reject(new Error(error || 'Создание форка отменено.'));
        else reject(new Error(error || 'Claude Code не подтвердил создание форка.'));
      },
    }, { alias: source.sshAlias, hostId: source.sshHostId, expectResume: true }, {
      type: 'fork', input: { destination: destination.id, title: destination.title, checkpoint },
      onPrepared(boundary) { onPrepared(boundary); published = true; },
    });
  });
  return { done, get cancelled() { return cancelled; }, stop() { if (!published) runner?.stop(); } };
}

export function renameHistorySession(source, title) {
  let runner;
  const done = new Promise((resolve, reject) => {
    const start = source.localHistory ? startClaudeBridge : startSshClaude;
    runner = start({ session: source, onClose({ result, error }) {
      if (result === true && !error) resolve();
      else reject(new Error(error || 'Не удалось подтвердить новое название в истории.'));
    } }, { alias: source.sshAlias, hostId: source.sshHostId, expectResume: true }, { type: 'rename', input: { title } });
  });
  return { done, stop: () => runner?.stop() };
}

async function openHistoryGateway(source, action, signal) {
  const { id: sessionId, sshAlias: alias, sshHostId: hostId, model, effort, sshMode: mode, localHistory } = source;
  if (!localHistory && (!sshAvailable || !isSshAlias(alias) || !validSshHostId(hostId))) throw new Error(stopText);
  const gateway = await openGateway(alias, { sessionId, model, effort, mode, action, expectResume: true }, signal, localHistory);
  try {
    const health = await gateway.status();
    signal.throwIfAborted();
    if (!localHistory && health.hostId !== hostId) throw new Error('SSH-алиас указывает на другой сервер. История не отправлена.');
    if (health.historyConflict) throw new Error(localHistory ? localHistoryConflictText : historyConflictText);
    if (!health.resumeAvailable) throw new Error(localHistory ? localHistoryMissingText : historyMissingText);
    return gateway;
  } catch (error) {
    await gateway.close(true);
    throw error;
  }
}

export function startHistoryRewind(source, checkpoint, saveReceipt) {
  const controller = new AbortController();
  const { signal } = controller;
  let committing = false;
  const done = (async () => {
    let gateway;
    try {
      gateway = await openHistoryGateway(source, 'rewind', signal);
      let prepared = await gateway.perform({ checkpoint }, signal).catch(() => null);
      if (!prepared || prepared.outcomeUnknown) {
        const status = await gateway.status().catch(() => null);
        prepared = status?.accepted && !status.finished ? await gateway.waitForAction(signal).catch(() => null) : status;
      }
      signal.throwIfAborted();
      const receipt = prepared?.preparedRewind;
      if (receipt?.checkpoint !== checkpoint || receipt.sessionId !== source.id ||
          typeof receipt.id !== 'string' || typeof receipt.digest !== 'string') {
        if (prepared?.reason === 'checkpoint_unavailable') {
          throw new Error('Этой точки нет в текущем контексте. Чтобы продолжить с неё, создайте форк.');
        }
        throw new Error(historyWriteMessages.get(prepared?.historyWriteError) ?? 'Не удалось подготовить возврат. История не изменена.');
      }
      // saveReceipt must return only after it has persisted the intent on the Mac.
      await saveReceipt(receipt);
      signal.throwIfAborted();
      committing = true;
      const result = await gateway.perform({ id: receipt.id }, signal, '/session-rewind-commit', 8000).catch(() => null);
      if (result?.succeeded === true && result.rewindPoint === checkpoint) return 'saved';
      if (['history_changed', 'rewind_expired'].includes(result?.reason)) return 'unchanged';
      const status = await gateway.status().catch(() => null);
      if (status?.succeeded === true && status.rewindPoint === checkpoint) return 'saved';
      if (['history_changed', 'rewind_expired'].includes(status?.reason)) return 'unchanged';
      return 'unverified';
    } finally { await gateway?.close(!committing); }
  })();
  return { done, get committing() { return committing; }, stop() { if (!committing) controller.abort(); } };
}

export async function inspectHistoryRewind(source, receipt, signal = new AbortController().signal) {
  const gateway = await openHistoryGateway(source, 'rewind-status', signal);
  try {
    const { state } = await gateway.perform({ receipt }, signal, '/session-rewind-status', 8000);
    return ['saved', 'unchanged', 'not_seen'].includes(state) ? state : 'unverified';
  } finally { await gateway.close(); }
}

export function readHistoryPoints(source, kind) {
  const controller = new AbortController();
  const { signal } = controller;
  const done = (async () => {
    const gateway = await openHistoryGateway(source, kind === 'rewind' ? 'rewind-points' : 'compact-prefix-points', signal);
    try {
      const result = await gateway.perform({}, signal, '/session-action', 12_000);
      if (!Array.isArray(result.checkpoints) || result.checkpoints.length > 100_000 ||
          !result.checkpoints.every((id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))) {
        throw new Error('Не удалось проверить доступные точки в истории чата.');
      }
      return new Set(result.checkpoints);
    } finally { await gateway.close(); }
  })();
  return { done, stop: () => controller.abort() };
}

export function readHistoryCompactionSummary(source, boundary) {
  const controller = new AbortController();
  const { signal } = controller;
  const done = (async () => {
    const gateway = await openHistoryGateway(source, 'compact-summary', signal);
    try {
      const result = await gateway.perform({ boundary }, signal, '/session-action', 12_000);
      if (typeof result.summary !== 'string' || !result.summary.trim() || result.summary.length > 120_000) {
        throw new Error('В истории не найдено подтверждённое резюме этого сжатия.');
      }
      return { summary: result.summary, truncated: result.truncated === true };
    } finally { await gateway.close(); }
  })();
  return { done, stop: () => controller.abort() };
}

export async function verifyLocalAutoCompaction(source, prior, boundaries) {
  const signal = AbortSignal.timeout(6000);
  const gateway = await openHistoryGateway(source, 'compact-auto-check', signal);
  try {
    const result = await gateway.perform({ prior, boundaries }, signal);
    if (!Array.isArray(result.boundaries) || result.boundaries.length > boundaries.length) return new Set();
    return new Set(result.boundaries.filter((boundary) => boundaries.includes(boundary)));
  } finally { await gateway.close(); }
}

export function startLocalCompaction(launch, source, checkpoint, focus) {
  const controller = new AbortController();
  const { signal } = controller;
  void (async () => {
    let gateway;
    let result;
    let error = '';
    let historyNotConfirmed = false;
    try {
      gateway = await openHistoryGateway(source, checkpoint ? 'compact-prefix' : 'compact', signal);
      result = await gateway.perform(checkpoint ? { checkpoint, focus } : { focus }, signal).catch(() => null);
      if ((!result || result.outcomeUnknown) && !signal.aborted) {
        const status = await gateway.status().catch(() => null);
        result = status?.accepted && !status.finished ? await gateway.waitForAction(signal).catch(() => null) : status;
        historyNotConfirmed = result?.finished !== true;
      }
      if (signal.aborted) {
        const stopped = await stopAndConfirm(gateway);
        result = stopped.status;
        historyNotConfirmed = !stopped.settled;
      } else if (result?.succeeded !== true) {
        error = result?.reason === 'checkpoint_unavailable' ? 'Эта точка больше не доступна для сжатия.'
          : result?.reason === 'too_short' ? 'Недостаточно сообщений для сжатия контекста.'
          : (['authentication_failed', 'billing_error', 'credits_required', 'rate_limit'].includes(result?.upstreamError)
            ? 'Клаудо отклонил запрос на сжатие. Проверьте ключ, баланс и лимиты.'
            : upstreamMessages.get(result?.upstreamError)) ??
            'Не удалось подтвердить сжатие локальной истории. Команда не будет повторена.';
      }
      const writeError = localCompactionWriteErrors.get(result?.historyWriteError ?? result?.reason);
      if (writeError) {
        historyNotConfirmed = true;
      }
      if (historyNotConfirmed) error = writeError ?? 'Не удалось подтвердить состояние истории после сжатия. Очередь приостановлена.';
      const saved = result?.compactions?.some(({ trigger }) => trigger === 'manual');
      if (!historyNotConfirmed && (result?.succeeded === true || (result?.finished === true && saved))) publishContext(launch, result, 'manual');
    } catch (failure) {
      if (!signal.aborted) error = failure.message;
    } finally {
      const stopped = signal.aborted;
      await gateway?.close(stopped || result?.succeeded !== true);
      launch.onClose({ stopped, error, historyNotConfirmed,
        ...(result?.stageCleanupUnconfirmed ? { historyNotice: 'Не удалось подтвердить удаление временной копии истории.' } : {}) });
    }
  })();
  return { stop: () => controller.abort(), permission: () => false };
}

export function readSshContext(source, authorizeInstructions = () => false) {
  let runner;
  const done = new Promise((resolve, reject) => {
    runner = startSshClaude({
      session: source,
      instructionsAccess: authorizeInstructions(),
      authorizeInstructions,
      onClose({ error, stopped, inspection }) {
        if (inspection && !stopped) resolve(inspection);
        else if (stopped) resolve(null);
        else reject(new Error(error || 'Не удалось получить разбивку контекста.'));
      },
    }, { alias: source.sshAlias, hostId: source.sshHostId, expectResume: true }, { type: 'context', input: {} });
  });
  return { done, stop: () => runner?.stop() };
}

export function readLocalContext(source) {
  const controller = new AbortController();
  const { signal } = controller;
  const done = (async () => {
    let gateway;
    try {
      gateway = await openHistoryGateway(source, 'context', signal);
      const result = await gateway.perform({}, signal, '/session-action', 28_000);
      const report = result.succeeded && parseContextReport(result.report);
      if (!report) throw new Error('Claude Code не вернул разбивку локального контекста.');
      return report;
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    } finally { await gateway?.close(signal.aborted); }
  })();
  return { done, stop: () => controller.abort() };
}
