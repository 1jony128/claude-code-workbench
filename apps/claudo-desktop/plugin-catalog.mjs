import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

const directoryId = 'anthropic-plugin-directory';
const officialId = 'claude-plugins-official';
const allowedSources = new Set(['url', 'github', 'git-subdir']);
const google = 'https://developers.google.com/workspace/guides/configure-mcp-servers';
const docs = 'https://platform.claude.com/docs/en/agents-and-tools/remote-mcp-servers';
const connector = (id, name, description, url, help = docs, oauth = false) =>
  Object.freeze({ id, name, description, url, help, oauth, kind: 'connector', publisher: new URL(url).hostname });
const featured = [
  connector('google-drive', 'Google Drive', 'Поиск, чтение и загрузка файлов', 'https://drivemcp.googleapis.com/mcp/v1', google, true),
  connector('gmail', 'Gmail', 'Поиск по почте, черновики и переписка', 'https://gmailmcp.googleapis.com/mcp/v1', google, true),
  connector('google-calendar', 'Google Calendar', 'События, расписание и встречи', 'https://calendarmcp.googleapis.com/mcp/v1', google, true),
  connector('microsoft-365', 'Microsoft 365', 'Outlook, OneDrive, SharePoint и Teams', 'https://microsoft365.mcp.claude.com/mcp'),
  connector('google-sheets', 'Google Sheets', 'Чтение и редактирование таблиц', 'https://sheetsmcp.googleapis.com/mcp/v1', google, true),
  connector('canva', 'Canva', 'Поиск, создание и экспорт дизайнов', 'https://mcp.canva.com/mcp'),
  connector('slack', 'Slack', 'Поиск сообщений и работа с каналами', 'https://mcp.slack.com/mcp'),
  connector('notion', 'Notion', 'Поиск и редактирование страниц', 'https://mcp.notion.com/mcp'),
  connector('atlassian', 'Atlassian MCP', 'Задачи Jira и страницы Confluence', 'https://mcp.atlassian.com/v1/mcp'),
  connector('google-docs', 'Google Docs', 'Чтение и редактирование документов', 'https://docsmcp.googleapis.com/mcp/v1', google, true),
  connector('figma', 'Figma', 'Дизайн-контекст, компоненты и макеты', 'https://mcp.figma.com/mcp'),
];
export const catalogConnectors = Object.freeze(featured);
export const skillIdPattern = /^[a-z0-9][a-z0-9_.-]{0,95}@[a-z0-9][a-z0-9_.-]{0,95}$/i;

function adminEnvironment(configDir, extra) {
  const env = Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'SystemRoot', 'USERPROFILE']
    .flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  return {
    ...env,
    PATH: [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH].filter(Boolean).join(delimiter),
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
    ...extra,
  };
}

function invokeClaude(configDir, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile('claude', args, { cwd: configDir, env: adminEnvironment(configDir, options.env),
      encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: options.timeout ?? 50_000, signal: options.signal,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) {
        const failure = new Error(error.code === 'ENOENT' ? 'Claude Code CLI не найден.' :
          error.name === 'AbortError' ? 'Операция отменена.' : 'Claude Code не завершил операцию. Проверьте сеть и настройки сервиса.');
        failure.output = stdout;
        reject(failure);
      } else resolve(stdout);
    }).stdin?.end();
  });
}

function cliJson(output) {
  try { return JSON.parse(output); }
  catch { throw new Error('Claude Code вернул неизвестный формат каталога.'); }
}

function sourceInfo(source) {
  if (!source || typeof source !== 'object' || !allowedSources.has(source.source)) return null;
  const candidate = typeof source.url === 'string' ? source.url : typeof source.repo === 'string' ? 'https://github.com/' + source.repo : '';
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return { domain: url.hostname, publisher: url.pathname.split('/').filter(Boolean)[0] || url.hostname };
  } catch { return null; }
}

export function parseMarketplace({ available, installed } = {}) {
  if (!Array.isArray(available) || !Array.isArray(installed)) throw new Error('Claude Code не вернул список плагинов.');
  const enabled = new Map(installed.filter((row) => row && typeof row.id === 'string').map((row) => [row.id, row]));
  const items = new Map();
  for (const row of available) {
    if (!row || !skillIdPattern.test(row.pluginId) || items.has(row.pluginId)) continue;
    const marketplace = row.pluginId.split('@').at(-1);
    if (marketplace !== directoryId && marketplace !== officialId) continue;
    const source = sourceInfo(row.source);
    if (!source) continue;
    const info = enabled.get(row.pluginId);
    items.set(row.pluginId, {
      id: row.pluginId, kind: 'skill', name: row.pluginId.split('@')[0],
      description: typeof row.description === 'string' ? row.description.trim().slice(0, 480) : '',
      publisher: source.publisher, sourceDomain: source.domain,
      installed: Boolean(info?.installPath), enabled: info?.enabled === true,
    });
  }
  return { items, installed: enabled };
}

export async function installedPluginPath(configDir, installPath) {
  if (typeof installPath !== 'string' || !isAbsolute(installPath)) return null;
  try {
    const cache = await realpath(join(configDir, 'plugins', 'cache'));
    const target = await realpath(installPath);
    const local = relative(cache, target);
    return local && !isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep) ? target : null;
  } catch { return null; }
}

export function sshStdioSources(plugins, isId) {
  const choices = new Map();
  const ambiguous = new Set();
  for (const plugin of plugins.slice(0, 128)) {
    if (plugin.disabled || typeof plugin.id !== 'string' || plugin.id.startsWith('local:') || typeof plugin.dir !== 'string') continue;
    for (const [id, configuration] of Object.entries(plugin.mcp?.automatic ?? {}).slice(0, 50)) {
      if (!isId(id) || configuration?.type !== 'stdio' || typeof configuration.command !== 'string' ||
          !configuration.command.trim() || configuration.command.length > 8192 || /[\r\n\0]/.test(configuration.command) ||
          !Array.isArray(configuration.args) || configuration.args.length > 80 ||
          configuration.args.some((arg) => typeof arg !== 'string' || arg.length > 8192 || /[\r\n\0]/.test(arg)) ||
          !configuration.env || typeof configuration.env !== 'object' || Array.isArray(configuration.env)) continue;
      const entries = Object.entries(configuration.env);
      if (entries.length > 80 || entries.some(([key, value]) => !/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/.test(key) ||
          typeof value !== 'string' || value.length > 8192 || value.includes('\0'))) continue;
      if (choices.has(id)) { ambiguous.add(id); continue; }
      const config = { type: 'stdio', command: configuration.command, args: [...configuration.args],
        env: Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))) };
      const fingerprint = createHash('sha256').update(JSON.stringify([plugin.id, plugin.dir, config])).digest('hex');
      choices.set(id, { id, name: (plugin.name || plugin.id) + ' · ' + id, configuration: config,
        fingerprint, owner: plugin.id, dir: plugin.dir });
    }
  }
  for (const id of ambiguous) choices.delete(id);
  return choices;
}

export function sshStdioInstalled(configDir, dir) {
  try {
    const cache = join(realpathSync(configDir), 'plugins', 'cache');
    if (!isAbsolute(dir) || realpathSync(cache) !== cache || realpathSync(dir) !== dir) return false;
    const path = relative(cache, dir);
    return Boolean(path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
  } catch { return false; }
}

function inside(root, file) {
  const path = relative(root, file);
  return Boolean(path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
}

const artifactCache = new Map();
function artifactRevision(file) {
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return null;
  const signature = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  const previous = artifactCache.get(file);
  if (previous?.signature === signature) return previous.digest;
  const hash = createHash('sha256');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(65536);
    let length;
    let total = 0;
    while ((length = readSync(fd, buffer)) > 0) {
      total += length;
      if (total > 64 * 1024 * 1024) return null;
      hash.update(buffer.subarray(0, length));
    }
  } finally { closeSync(fd); }
  const after = statSync(file);
  if ([after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs].join(':') !== signature) return null;
  const digest = hash.digest('hex');
  if (artifactCache.size >= 128) artifactCache.clear();
  artifactCache.set(file, { signature, digest });
  return digest;
}

export function resolveSshStdio(option, configDir, cwd, { platform = process.platform } = {}) {
  if (!option || !sshStdioInstalled(configDir, option.dir)) return null;
  try {
    const config = option.configuration;
    const windows = platform === 'win32';
    const runtime = windows ? /^(?:node|bun|python(?:3(?:\.\d+)?)?)(?:\.exe)?$/i : /^(node|bun|python3)(?:[0-9.]*)?$/;
    let candidate = config.command;
    let bundledNode = false;
    if (!isAbsolute(candidate)) {
      if (!runtime.test(candidate)) return null;
      const names = windows && !/\.exe$/i.test(candidate) ? [candidate + '.exe'] : [candidate];
      if (windows && /^python3(?:\.exe)?$/i.test(candidate)) names.push('python.exe');
      const paths = [...(windows ? [] : [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']),
        ...(process.env.PATH ?? '').split(delimiter)].filter((path) => isAbsolute(path) && relative(cwd, path) && !inside(cwd, path));
      candidate = paths.flatMap((path) => names.map((name) => join(path, name))).find((path) => {
        try { return statSync(path).isFile(); } catch { return false; }
      });
      if (!candidate && windows && /^node(?:\.exe)?$/i.test(config.command) && process.versions.electron) {
        candidate = process.execPath;
        bundledNode = true;
      }
      if (!candidate) return null;
    }
    const executable = realpathSync(candidate);
    if (executable === cwd || inside(cwd, executable) || (windows && !/\.exe$/i.test(executable))) return null;
    const direct = inside(option.dir, executable);
    const args = [...config.args];
    if (windows && !direct && args[0] && !isAbsolute(args[0]) && !/^[/-]|:/.test(args[0])) {
      args[0] = resolve(option.dir, args[0]);
    }
    if (!direct && ((!bundledNode && !runtime.test(basename(executable))) || !isAbsolute(args[0] ?? ''))) return null;
    const revisions = [option.fingerprint, executable, ...(bundledNode ? ['bundled-node'] : [])];
    if (direct) {
      const revision = artifactRevision(executable);
      if (!revision) return null;
      revisions.push(revision);
    } else {
      const stat = statSync(executable);
      if (!stat.isFile()) return null;
      revisions.push([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
    }
    for (const [index, arg] of args.entries()) {
      if (!isAbsolute(arg) || !inside(option.dir, arg)) {
        if (!direct && index === 0) return null;
        continue;
      }
      if (realpathSync(arg) !== arg) return null;
      const revision = artifactRevision(arg);
      if (!revision) return null;
      revisions.push(arg, revision);
    }
    return { configuration: { ...config, command: executable, args, ...(windows && { cwd: option.dir }),
      ...(bundledNode && { env: { ...config.env, ELECTRON_RUN_AS_NODE: '1' } }) },
      fingerprint: createHash('sha256').update(JSON.stringify(revisions)).digest('hex') };
  } catch { return null; }
}

async function packagedMcp(root, identity) {
  async function readJson(path) {
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size > 256 * 1024) return {};
      return JSON.parse(await readFile(path, 'utf8'));
    } catch { return {}; }
  }
  const bundle = await readJson(join(root, '.mcp.json'));
  const manifest = await readJson(join(root, '.claude-plugin', 'plugin.json'));
  const inline = manifest?.mcpServers;
  const servers = { ...(bundle?.mcpServers || bundle), ...(inline && !Array.isArray(inline) && typeof inline === 'object' ? inline : {}) };
  const name = identity.split('@')[0].toLowerCase().replace(/[^a-z0-9_-]/gu, '-').slice(0, 22);
  const automatic = {};
  const remote = [];
  function expand(value) {
    if (typeof value !== 'string' || value.length > 8192) return null;
    const text = value.replaceAll('${CLAUDE_PLUGIN_ROOT}', root);
    return text.includes('${') ? null : text;
  }
  for (const [server, entry] of Object.entries(servers).slice(0, 50)) {
    if (!/^[a-z][a-z0-9_-]{0,35}$/i.test(server) || !entry || typeof entry !== 'object') continue;
    const id = (name + '_' + server.toLowerCase()).slice(0, 49);
    if (entry.type === 'http' && typeof entry.url === 'string' && !entry.headers) {
      try { remote.push({ ...remoteConnector({ id, url: entry.url }), name: server, description: 'MCP-сервер плагина ' + name }); }
      catch { /* Unsupported auth or transport is not passed to the CLI. */ }
    } else if (entry.type === 'stdio' || entry.type === undefined) {
      const command = expand(entry.command);
      const args = Array.isArray(entry.args) ? entry.args.map(expand) : [];
      const env = Object.entries(entry.env || {}).map(([key, value]) => [key, expand(value)]);
      if (!command || args.some((value) => value === null) || env.some(([, value]) => value === null)) continue;
      automatic[id] = { type: 'stdio', command, args, env: Object.fromEntries(env) };
    }
  }
  return { automatic, remote };
}

export class PluginCatalog {
  #loading;
  #data;
  #updatedAt = 0;
  #auth = new Map();
  #lifetime = new AbortController();
  constructor(configDir, execute = invokeClaude) {
    this.configDir = configDir;
    this.cleanup = (args) => execute(configDir, args, { timeout: 5000 });
    this.execute = (args, options = {}) => execute(configDir, args, {
      ...options, signal: options.signal ? AbortSignal.any([options.signal, this.#lifetime.signal]) : this.#lifetime.signal,
    });
  }

  async read(force = false) {
    if (!force && this.#data && Date.now() - this.#updatedAt < 5 * 60_000) return this.#data;
    if (this.#loading) return this.#loading;
    this.#loading = (async () => {
      await mkdir(this.configDir, { recursive: true, mode: 0o700 });
      this.#data = parseMarketplace(cliJson(await this.execute(['plugin', 'list', '--available', '--json'])));
      this.#updatedAt = Date.now();
      return this.#data;
    })();
    try { return await this.#loading; }
    finally { this.#loading = undefined; }
  }

  async selectedSkill(id) {
    if (typeof id !== 'string' || !skillIdPattern.test(id)) throw new Error('Недопустимое имя плагина.');
    const { items } = await this.read();
    const plugin = items.get(id);
    if (!plugin) throw new Error('Плагин не найден в каталоге Anthropic.');
    return plugin;
  }

  async changeSkill(id, command) {
    if (typeof id !== 'string' || !skillIdPattern.test(id) || !['install', 'enable', 'disable', 'uninstall'].includes(command)) throw new Error('Недопустимая команда.');
    const selected = command === 'install' ? await this.selectedSkill(id) : null;
    if (!selected) {
      const existing = cliJson(await this.execute(['plugin', 'list', '--json']));
      if (!Array.isArray(existing) || !existing.some((item) => item.id === id && item.scope === 'user')) throw new Error('Плагин не установлен в профиле Клаудо.');
    }
    try {
      const result = cliJson(await this.execute(['plugin', command, '--scope', 'user', '--json', id]));
      if (result.outcome !== 'ok') throw new Error('Claude Code не подтвердил состояние плагина.');
    } catch (error) {
      if (command === 'install' && error.output) {
        const result = cliJson(error.output);
        if (result.shownCommand || result.outcome === 'needs_confirmation') {
          throw new Error('Этот плагин требует отдельного подтверждения команды установки в Claude Code.');
        }
      }
      throw error;
    }
    this.#updatedAt = 0;
    const rows = cliJson(await this.execute(['plugin', 'list', '--json']));
    if (!Array.isArray(rows)) throw new Error('Не удалось проверить установку плагина.');
    const entry = rows.find((row) => row.id === id && row.scope === 'user');
    if (command === 'disable' || command === 'uninstall') return null;
    const path = await installedPluginPath(this.configDir, entry?.installPath);
    if (!path || entry.enabled !== true) throw new Error('Установленный плагин не найден в профиле Клаудо.');
    return { id, name: selected?.name ?? id.split('@')[0], dir: path, mcp: await packagedMcp(path, id) };
  }

  get authenticating() { return this.#auth.size > 0; }
  cancelAuth(id) { this.#auth.get(id)?.controller.abort(); }

  close() {
    const pending = [...this.#auth.values()].map(({ completion }) => completion);
    this.#lifetime.abort();
    return Promise.allSettled(pending);
  }

  async disconnect(id, execute = this.execute) {
    await execute(['mcp', 'logout', id]).catch(() => {});
    await execute(['mcp', 'remove', '--scope', 'user', id]);
  }

  connect(item, oauth) {
    if (this.#auth.has(item.id)) throw new Error('Вход уже открыт.');
    const controller = new AbortController();
    const completion = this.#connect(item, oauth, controller).finally(() => this.#auth.delete(item.id));
    this.#auth.set(item.id, { controller, completion });
    return completion;
  }

  async #connect(item, oauth, controller) {
    let attemptedRegistration = false;
    try {
      const configuration = { type: 'http', url: item.url };
      if (oauth?.clientId) configuration.oauth = { clientId: oauth.clientId, callbackPort: oauth.callbackPort };
      const options = { signal: controller.signal };
      // Replace stale setup from a cancelled sign-in before retrying the same account.
      await this.execute(['mcp', 'remove', '--scope', 'user', item.id], options).catch(() => {});
      controller.signal.throwIfAborted();
      attemptedRegistration = true;
      await this.execute(['mcp', 'add-json', '--scope', 'user', item.id, JSON.stringify(configuration),
        ...(oauth?.secret ? ['--client-secret'] : [])],
      { ...options, env: oauth?.secret ? { MCP_CLIENT_SECRET: oauth.secret } : undefined });
      const status = await this.execute(['mcp', 'get', item.id], options).catch(() => '');
      if (!/(?:^|\n)\s*Status:.*\bConnected\b/i.test(status)) {
        await this.execute(['mcp', 'login', item.id], { ...options, timeout: 180_000 });
      }
      return configuration;
    } catch (error) {
      if (attemptedRegistration) await this.disconnect(item.id, this.cleanup).catch(() => {});
      throw error;
    }
  }
}

export function remoteConnector({ id, url } = {}) {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{1,48}$/.test(id)) throw new Error('Имя: латиница, цифры, дефис или подчёркивание.');
  let endpoint;
  try { endpoint = new URL(url); } catch { throw new Error('Укажите HTTPS-адрес MCP.'); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
    throw new Error('Укажите HTTPS-адрес без параметров и токенов.');
  }
  return { id, name: id, kind: 'connector', url: endpoint.href, publisher: endpoint.hostname, description: 'Пользовательский MCP-сервер' };
}
