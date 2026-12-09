import { app, BrowserWindow, Menu, Notification, ipcMain, clipboard, dialog, protocol, safeStorage, shell, nativeImage } from 'electron';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, statSync, realpathSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkspaceNative, simulatorBoot, simulatorCapture, simulatorCreate, simulatorDevices, simulatorOpen, simulatorOptions, simulatorShutdown } from './workspace-native.mjs';
import { openWindowsHttpMcp, windowsHttpMcpUrl } from './windows-ssh-mcp.mjs';
import { McpAuthenticationRequired, McpOAuthConfigurationError, connectWindowsMcpOAuth, createWindowsMcpTokenAccess, windowsMcpClientMetadataUrl } from './windows-mcp-oauth.mjs';
import { PluginCatalog, catalogConnectors, remoteConnector, resolveSshStdio, sshStdioSources } from './plugin-catalog.mjs';
import { assistantResponse, changedFiles, editPatch, formatChatExport, isSavedPrompt, responseParts, listArtifacts, listWorkspace, reviewEdits, reviewHunks, reviewPrompt, reviewWrittenText, saveChatExport, saveWorkspaceFile, searchHistory, searchPromptHistory, within, workspacePath, workspacePreview } from './workspace-data.mjs';
import { DictationEngine } from './dictation-engine.mjs';
import { forkClaudeSession, redact, requestHaikuTitle, sshConnectorId, sshDirectoryIdentity, sshFullAccessTools, sshModes, startClaude } from './cli.mjs';
import { forkHistorySession, generateSshTitle, inspectHistoryRewind, isSshAlias, probeSsh, readHistoryPoints, readHistoryCompactionSummary, readLocalContext, readSshContext, renameHistorySession, sshAvailable, windowsSsh, startLocalCompaction, startSshClaude, startHistoryRewind, validSshHostId, verifyLocalAutoCompaction } from './ssh-provider.mjs';
import { listSshSkills, loadSshSkill, parseSshSkill } from './ssh-skills.mjs';
import { layoutSessions, moveSidebarItem, possibleParents, sidebarPreferences } from './ui/session-layout.mjs';
import { parseWebReference } from './ui/chat-reference.mjs';
import { htmlPreviewScheme, resolvePreviewPath } from './html-preview.mjs';
import { findChatMedia, inspectMediaPreview, mediaFileResponse } from './media-preview.mjs';
import { chatMediaType } from './ui/preview-kind.mjs';
import { ProjectComparison } from './project-comparison.mjs';
import { ProjectPreviews } from './project-preview.mjs';
import { OutgoingQueue } from './outgoing-queue.mjs';
import { importProjectMp3, matchesImageHeader, mp3ImportBudget, readStableSnapshot, snapshotAttachment, snapshotBlock, sshFileAttachments } from './attachment-snapshot.mjs';

const url = 'claudo-desktop://app';
const displayName = 'Code Workbench';
const assets = new Map([
  ['/', ['index.html', 'text/html']], ['/style.css', ['style.css', 'text/css']],
  ...['dictation', 'speech-buffer', 'capture-worklet', 'catalog-view', 'workbench-view', 'workbench-keys', 'workbench-editor', 'workbench-review', 'workbench-policy', 'workbench-tabs', 'workbench-terminals', 'workbench-browser', 'chat-reference', 'preview-kind', 'session-layout', 'sidebar-reorder', 'pane-resizers'].map((name) => ['/' + name + '.mjs', [name + '.mjs', 'text/javascript']]),
  ['/renderer.mjs', ['renderer.mjs', 'text/javascript']], ['/view.mjs', ['view.mjs', 'text/javascript']],
]);
const models = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-haiku-5-5'];
const modes = ['manual', 'auto', 'acceptEdits', 'plan'];
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const imageTypes = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.gif', 'image/gif']]);
const mb = 1024 ** 2;
const maxApprovalSize = 100_000;
const inputAcknowledgements = new Set(['assistant', 'stream_event', 'control_request', 'result']);
const imageBudget = 5 * mb;
const sourceImageLimit = 24 * mb;
const pathLabel = (path) => basename(path) || path;
const attachments = new Map();
const liveReadImages = new Map();
let liveReadImageSize = 0;
let rendererGeneration = 0;
const runs = new Map();
const forks = new Map();
const sidePreparations = new Map();
const rewinds = new Map();
const contextReads = new Map();
const historyPointReads = new Map();
const contextJobs = new Set();
const titleJobs = new Map();
const outgoing = new OutgoingQueue();
const projectPreviews = new ProjectPreviews();
const projectComparison = new ProjectComparison();
const unsentForkDrafts = new Map();
const history = new Map();
const approvedDirectories = new Set();
let chatMediaRequests = 0;
const pendingSshFolders = new Map();
const projectInstructionPrompts = new Map();
const bypassGrants = new Map();
const autoWebSearch = new Set();
const notifications = new Map();
const nativeConnectorChecks = new Map();
const nativeMcpCredentialPath = (id) => join(profile, 'connector-credentials', createHash('sha256').update(id).digest('hex') + '.bin');
function clearNativeMcpCredentials(id) { rmSync(nativeMcpCredentialPath(id), { force: true }); }
function writeNativeMcpCredentials(id, record) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Защищённое хранилище OAuth недоступно.');
  mkdirSync(join(profile, 'connector-credentials'), { recursive: true, mode: 0o700 });
  atomicWrite(nativeMcpCredentialPath(id), safeStorage.encryptString(JSON.stringify(record)));
}
const authorizeNativeMcp = createWindowsMcpTokenAccess({
  read(id) {
    try { return JSON.parse(safeStorage.decryptString(readFileSync(nativeMcpCredentialPath(id)))); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error('Вход в коннектор недоступен. Подключите его заново.');
    }
  },
  write: writeNativeMcpCredentials,
});

let window;
let viewedSessions = new Set();
let profile;
let state;
let dictation;
let catalog;
let workspaceNative;
let workbenchAssets;
let promptSearch;
const pluginOperations = new Set();
const stdioByPluginState = new WeakMap();
let quitting = false;
let canQuit = false;
let catalogDrained = false;
let discardQueueOnQuit = false;
let queueExitPrompt = false;
let workspaceDraftCount = 0;
let reviewDraftCount = 0;

function protectUnsentWork(event) {
  const hasDrafts = workspaceDraftCount || reviewDraftCount;
  if ((!outgoing.size && !hasDrafts) || discardQueueOnQuit) return false;
  event.preventDefault();
  if (queueExitPrompt) return true;
  queueExitPrompt = true;
  const options = {
    type: 'warning', buttons: ['Остаться', hasDrafts ? 'Выйти без сохранения' : 'Выйти без отправки'], cancelId: 0, defaultId: 0,
    message: hasDrafts ? 'Есть несохранённые правки' : 'В очереди есть сообщения или команды',
    detail: [workspaceDraftCount ? 'Несохранённых файлов: ' + workspaceDraftCount + '.' : '',
      reviewDraftCount ? 'Неотправленных комментариев: ' + reviewDraftCount + '.' : '',
      outgoing.size ? 'Сообщений и команд в очереди: ' + outgoing.size + '.' : ''].filter(Boolean).join(' '),
  };
  const confirm = window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
  void confirm.then(({ response }) => {
    if (response !== 1) return;
    discardQueueOnQuit = true;
    app.quit();
  }).catch(() => {}).finally(() => {
    queueExitPrompt = false;
    if (discardQueueOnQuit || quitting) return;
    for (const entry of state.sessions) {
      if (outgoing.first(entry.id) && !runs.has(entry.id)) drainQueue(entry);
    }
  });
  return true;
}

function quitWhenDrained() {
  if (!quitting || !catalogDrained || runs.size || forks.size || rewinds.size || contextJobs.size || titleJobs.size) return;
  canQuit = true;
  app.quit();
}

// Do not open the private client's profile or reuse its Keychain namespace.
app.setName(displayName);
app.setPath('userData', process.env.CODE_WORKBENCH_PROFILE || join(app.getPath('appData'), displayName));
protocol.registerSchemesAsPrivileged([
  { scheme: 'claudo-desktop', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  { scheme: htmlPreviewScheme, privileges: { standard: true, secure: true, corsEnabled: true, supportFetchAPI: true, stream: true } },
]);

function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

function atomicWrite(path, data) {
  const temp = path + '.next';
  writeFileSync(temp, data, { mode: 0o600 });
  renameSync(temp, path);
}

function saveIndex() {
  atomicWrite(join(profile, 'sessions.json'), JSON.stringify(state));
}

function parseHistory(text) {
  let records;
  try { records = JSON.parse(text); }
  catch { throw new Error('Локальная история чата повреждена.'); }
  if (!Array.isArray(records)) throw new Error('Локальная история чата повреждена.');
  return records;
}

function sessionHistory(id) {
  if (!history.has(id)) {
    let records;
    try { records = parseHistory(readFileSync(join(profile, 'history', id + '.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; records = []; }
    history.set(id, records);
  }
  return history.get(id);
}

function saveHistory(id) {
  atomicWrite(join(profile, 'history', id + '.json'), JSON.stringify(sessionHistory(id)));
}

function getKey() {
  const path = join(profile, 'provider.key');
  if (existsSync(path)) {
    const encrypted = readFileSync(path);
    if (encrypted.length) return safeStorage.decryptString(encrypted);
  }
  return process.env.CLAUDO_API_KEY?.trim() || '';
}

function connected() {
  try { return Boolean(getKey()); } catch { return false; }
}

function connection() {
  return state.connection ?? { provider: 'claudo', alias: '' };
}

function defaultSshFullAccessGrant() {
  const { provider, alias, hostId, fullAccessGrant } = connection();
  return sshAvailable && provider === 'ssh' &&
    isSshAlias(alias) && validSshHostId(hostId) && isHistoryId(fullAccessGrant) ? fullAccessGrant : undefined;
}

function fullAccessGrantFor(entry) {
  if (entry.sideOf) return;
  const explicit = bypassGrants.get(entry.id);
  if (explicit) return explicit;
  if (entry.sshFullAccessOptOut === true || entry.sshMode === 'plan') return;
  if (sameFolderConnection(folderConnection(entry), connection())) return defaultSshFullAccessGrant();
}

function projectInstructionKey(entry) {
  return JSON.stringify([entry.cwd, entry.sshAlias, entry.sshHostId]);
}

function sshInstructionAccess(entry) {
  return state.sshInstructions?.[projectInstructionKey(entry)];
}

function setSshInstructionAccess(entry, enabled) {
  const previous = sshInstructionAccess(entry);
  if (previous === enabled) return enabled;
  const key = projectInstructionKey(entry);
  const sshInstructions = { ...state.sshInstructions, [key]: enabled };
  if (!enabled && previous !== true) {
    commitPreferences({ sshInstructions });
    return enabled;
  }
  const affected = new Set(state.sessions.filter((chat) => chat.provider === 'ssh' && projectInstructionKey(chat) === key));
  const clearUsage = { contextPercent: null, contextEstimate: false };
  const sessions = state.sessions.map((chat) => affected.has(chat) ? { ...chat, ...clearUsage } : chat);
  atomicWrite(join(profile, 'sessions.json'), JSON.stringify({ ...state, sshInstructions, sessions }));
  state.sshInstructions = sshInstructions;
  for (const chat of affected) {
    Object.assign(chat, clearUsage);
    cancelContextRead(chat.id);
    const run = runs.get(chat.id);
    if (run) run.contextInstructionsStale = true;
    if (!enabled && run?.usingProjectInstructions) run.child.stop();
  }
  for (const chat of affected) {
    emit({ type: 'invalidateContext', id: chat.id, dropUsage: true, refresh: true });
  }
  pushIndex();
  return enabled;
}

function authorizeSshInstructions(entry, interactive = false) {
  const key = projectInstructionKey(entry);
  const choice = sshInstructionAccess(entry);
  if (choice === true || (choice === false && !interactive)) return choice;
  const existing = projectInstructionPrompts.get(key);
  if (existing) return existing;
  const prompt = dialog.showMessageBox(window, {
    type: 'question', buttons: ['Не сейчас', 'Не передавать', 'Использовать'], cancelId: 0, defaultId: 0,
    message: 'Использовать CLAUDE.md для SSH-чатов этого проекта?',
    detail: 'Текст файла из папки «' + pathLabel(entry.cwd) + '» будет передаваться на сервер «' + entry.sshAlias +
      '». Проверьте, что в нём нет секретов или сетевых данных. Файлы по ссылкам из CLAUDE.md автоматически не открываются.',
  }).then(({ response }) => {
    if (projectInstructionPrompts.get(key) !== prompt) return sshInstructionAccess(entry) === true;
    if (sshInstructionAccess(entry) !== choice) return sshInstructionAccess(entry) === true;
    if (response !== 1 && response !== 2) return false;
    return setSshInstructionAccess(entry, response === 2);
  }).finally(() => { if (projectInstructionPrompts.get(key) === prompt) projectInstructionPrompts.delete(key); });
  projectInstructionPrompts.set(key, prompt);
  return prompt;
}

function session(id) {
  const entry = state.sessions.find((item) => item.id === id);
  if (!entry) throw new Error('Сессия не найдена.');
  return entry;
}

function emit(value) {
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('claudo:event', value);
}

function index() {
  const sending = [];
  const compacting = [];
  const renaming = [];
  const autoCompacting = [];
  const thinking = [];
  const searching = [];
  const reconnecting = [];
  const waitingInput = [];
  for (const [id, run] of runs) {
    if (run.awaitingAdmission) sending.push(id);
    if (run.compactOnly) compacting.push(id);
    if (run.renaming) renaming.push(id);
    if (run.remoteActivity === 'compacting') autoCompacting.push(id);
    if (run.remoteActivity === 'thinking') thinking.push(id);
    if (run.remoteActivity === 'searching') searching.push(id);
    if (run.remoteActivity === 'reconnecting') reconnecting.push(id);
    if ([...run.pending.values()].some((request) => request.name === 'AskUserQuestion')) waitingInput.push(id);
  }
  const { provider, alias } = connection();
  const stdio = stdioConnectorChoices();
  const sessions = orderedSessions().map(({ sshHostId, sshStdioGrants, sshDirectoryIds, rewindIntent, ...entry }) => ({
    ...entry,
    ...(entry.provider === 'ssh' ? {
      sshStdioConnectors: grantedStdio({ ...entry, sshStdioGrants }, stdio).map(({ id }) => id),
      projectInstructions: sshInstructionAccess({ ...entry, sshHostId }) ?? null,
      rewindPending: Boolean(rewindIntent),
    } : {}),
  }));
  return { version: app.getVersion(), sessions, sidebar: state.sidebar, cwd: state.cwd, active: [...runs.keys()], sending, compacting, renaming, autoCompacting, thinking, searching, reconnecting, waitingInput, forking: [...forks.keys()], rewinding: [...rewinds.keys()],
    autoWebSearch: [...autoWebSearch],
    savedForks: [...forks].filter(([, job]) => job.saved).map(([id]) => id),
    forkDrafts: Object.fromEntries([...unsentForkDrafts].map(([id, { text, error }]) => [id, { preview: text.slice(0, 180), error }])),
    queues: outgoing.snapshot(), connected: connected(), connection: { provider, alias, fullAccessDefault: Boolean(defaultSshFullAccessGrant()) }, sshAvailable, windowsSsh, nativeTextEditorAvailable: process.platform === 'darwin', plugins: state.plugins.filter((plugin) => !plugin.disabled).map(({ id, name }) => ({ id, name })), connectors: Object.values(state.connectors).map(({ id, name, configuration }) => ({ id, name, windowsSsh: Boolean(windowsHttpMcpUrl(configuration)) })), stdioConnectors: [...stdio.values()].map(({ id, name }) => ({ id, name })), bypass: state.sessions.filter((entry) => fullAccessGrantFor(entry)).map(({ id }) => id) };
}

function stdioConnectorChoices() {
  let cached = stdioByPluginState.get(state.plugins);
  if (!cached) {
    cached = sshStdioSources(state.plugins, sshConnectorId);
    stdioByPluginState.set(state.plugins, cached);
  }
  const choices = new Map(cached);
  for (const id of Object.keys(state.connectors)) choices.delete(id);
  return choices;
}

function grantedStdio(entry, choices = stdioConnectorChoices()) {
  return Object.entries(entry.sshStdioGrants ?? {}).flatMap(([id, fingerprint]) => {
    const option = choices.get(id);
    if (!option || pluginOperations.has(option.owner)) return [];
    const launch = resolveSshStdio(option, join(profile, 'claude'), entry.cwd);
    return launch?.fingerprint === fingerprint ? [{ ...option, ...launch }] : [];
  });
}

function commitPluginChange(plugins, owner) {
  const previous = state.plugins.find((plugin) => plugin.id === owner);
  const ids = new Set(previous ? Object.keys(previous.mcp?.automatic ?? {}).filter(sshConnectorId) : []);
  const sessions = state.sessions.map((entry) => {
    const grants = Object.entries(entry.sshStdioGrants ?? {});
    if (!grants.some(([id]) => ids.has(id))) return entry;
    return { ...entry, sshStdioGrants: Object.fromEntries(grants.filter(([id]) => !ids.has(id))) };
  });
  atomicWrite(join(profile, 'sessions.json'), JSON.stringify({ ...state, plugins, sessions }));
  state.plugins = plugins;
  for (const [index, entry] of state.sessions.entries()) {
    if (entry !== sessions[index]) entry.sshStdioGrants = sessions[index].sshStdioGrants;
  }
  pushIndex();
}

function pushIndex() { emit({ type: 'index', ...index() }); }
function publishAcceptedIndex() {
  try { pushIndex(); }
  catch { /* An index delivery failure cannot undo an accepted operation. */ }
}

function patchSession(entry, patch, { notify = true } = {}) {
  if (Object.entries(patch).every(([key, value]) => entry[key] === value)) return;
  const next = { ...entry, ...patch };
  atomicWrite(join(profile, 'sessions.json'), JSON.stringify({
    ...state, sessions: state.sessions.map((item) => item === entry ? next : item),
  }));
  Object.assign(entry, patch);
  if (notify) pushIndex();
}

function startAutomaticTitle(entry, firstPrompt, key) {
  const { id, title: fallback, provider, sshAlias: alias, sshHostId: hostId } = entry;
  const controller = new AbortController();
  titleJobs.set(id, controller);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)]);
  const request = provider === 'ssh' ? generateSshTitle({ alias, hostId }, firstPrompt, signal)
    : requestHaikuTitle('https://claudo.ru', { 'x-api-key': key }, firstPrompt, signal);
  void request.then((title) => {
    if (!title || signal.aborted || quitting || !state.sessions.includes(entry) ||
        entry.titleIsCustom || entry.title !== fallback || entry.archived ||
        state.sidebar.archivedProjects.includes(entry.cwd) || (provider !== 'ssh' && redact(title, key) !== title)) return;
    patchSession(entry, { title }, { notify: false });
    publishAcceptedIndex();
  }).catch(() => { /* Keep the fallback title on any naming failure. */ }).finally(() => {
    titleJobs.delete(id);
    quitWhenDrained();
  });
}

function clearNotification(id) {
  const notification = notifications.get(id);
  notifications.delete(id);
  notification?.close();
}

function notifyCompletion(id, outcome, { compaction = false, forkSource } = {}) {
  if (quitting || outcome === 'stopped' || !Notification.isSupported()) return;
  if ((compaction || forkSource) && window?.isFocused() && (viewedSessions.has(id) || viewedSessions.has(forkSource))) return;
  if (forkSource && outcome === 'done' && notifications.has(id)) return;
  clearNotification(id);
  const body = forkSource ? (outcome === 'done' ? 'Форк создан' : 'Не удалось создать форк') : compaction
    ? (outcome === 'done' ? 'Контекст сжат' : 'Не удалось сжать контекст')
    : (outcome === 'done' ? 'Ответ готов' : 'Чат завершился с ошибкой');
  const notification = new Notification({ title: displayName, body });
  notifications.set(id, notification);
  const release = () => { if (notifications.get(id) === notification) notifications.delete(id); };
  notification.on('close', release);
  notification.on('failed', release);
  notification.once('click', () => {
    release();
    if (quitting || !window || window.isDestroyed() || !state.sessions.some((entry) => entry.id === id)) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (window.webContents.isLoadingMainFrame()) window.webContents.once('did-finish-load', () => emit({ type: 'openSession', id }));
    else emit({ type: 'openSession', id });
  });
  notification.show();
}

function orderedSessions() { return [...state.sessions].sort((a, b) => b.updated - a.updated); }

async function readStoredHistory(id, signal) {
  if (history.has(id)) return visibleHistory(id);
  try {
    return parseHistory(await readFile(join(profile, 'history', id + '.json'), { encoding: 'utf8', signal }));
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function visibleHistory(id) {
  return [...sessionHistory(id)];
}

function rootFor(cwd) {
  if (typeof cwd !== 'string' || !approvedDirectories.has(cwd)) throw new Error('Сначала выберите рабочую папку.');
  return cwd;
}

function validChatMediaPath(path) {
  return typeof path === 'string' && path.length > 0 && !path.split(/[\\/]/u).includes('..') &&
    (process.platform === 'win32' || !/^[a-z]:/i.test(path));
}

async function resolveChatMedia(id, path) {
  if (typeof id !== 'string' || !validChatMediaPath(path)) return null;
  const root = rootFor(session(id).cwd);
  const document = await resolvePreviewPath(root, path);
  const type = chatMediaType(document);
  return type && type.mime === chatMediaType(path)?.mime ? { root, document, ...type } : null;
}

const validMediaRevision = (value) => typeof value === 'string' && value.length <= 160 && /^-?\d+(?::-?\d+){5}$/.test(value);

async function chatMediaRequest(request, parsed) {
  const missing = () => new Response(null, { status: 404 });
  if (!['GET', 'HEAD'].includes(request.method)) return missing();
  if (parsed.pathname === '/read') {
    const preview = liveReadImages.get(parsed.searchParams.get('record'));
    const chat = parsed.searchParams.get('chat');
    if (!preview || preview.chat !== chat || !state.sessions.some((entry) => entry.id === chat)) return missing();
    return new Response(request.method === 'HEAD' ? null : preview.bytes, { headers: {
      'content-type': preview.mime, 'content-length': String(preview.bytes.length),
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
    } });
  }
  if (parsed.pathname !== '/') return missing();
  const preview = await resolveChatMedia(parsed.searchParams.get('chat'), parsed.searchParams.get('path')).catch(() => null);
  const revision = parsed.searchParams.get('revision');
  if (!preview || (preview.kind === 'video' && !revision) || (revision !== null && !validMediaRevision(revision))) return missing();
  return mediaFileResponse({ ...preview, revision }, request, {
    acquire: () => {
      if (chatMediaRequests >= 16) return null;
      chatMediaRequests++;
      return () => { chatMediaRequests--; };
    },
  });
}

function canEditWorkspace(cwd, id) {
  if (quitting || discardQueueOnQuit || !approvedDirectories.has(cwd)) return false;
  if (id == null) return connection().provider !== 'ssh';
  const entry = state.sessions.find((item) => item.id === id);
  return entry?.cwd === cwd && entry.provider !== 'ssh';
}

function commitPreferences(patch, { notify = true } = {}) {
  const next = { ...state, ...patch };
  atomicWrite(join(profile, 'sessions.json'), JSON.stringify(next));
  state = next;
  if (notify) pushIndex();
}

async function confirmIntegration(title, detail, button) {
  const answer = await dialog.showMessageBox(window, {
    type: 'warning', buttons: ['Отмена', button], defaultId: 0, cancelId: 0, message: title, detail,
  });
  return answer.response === 1;
}

function parseOAuth(item, value, optional = false) {
  if (!item.oauth && (!optional || !value)) return undefined;
  const clientId = typeof value?.clientId === 'string' ? value.clientId.trim() : '';
  const secret = typeof value?.secret === 'string' ? value.secret.trim() : '';
  if (optional && !item.oauth && windowsMcpClientMetadataUrl(clientId)) {
    if (secret) throw new McpOAuthConfigurationError('Для HTTPS-документа OAuth оставьте Client Secret пустым.');
    return { clientId };
  }
  if (!/^[A-Za-z0-9._-]{4,300}$/.test(clientId) || secret.length > 300) throw new Error('Укажите действительный OAuth Client ID.');
  return { clientId, secret, callbackPort: 17321 };
}

function connectorChoices() {
  const values = new Map(catalogConnectors.map((item) => [item.id, item]));
  const declared = new Set(catalogConnectors.map((item) => item.url));
  for (const plugin of state.plugins) {
    if (plugin.disabled) continue;
    for (const item of plugin.mcp?.remote || []) {
      if (values.has(item.id) || declared.has(item.url)) continue;
      values.set(item.id, item);
      declared.add(item.url);
    }
  }
  return values;
}

function connectorItems() {
  const values = connectorChoices();
  for (const item of Object.values(state.connectors)) {
    if (!values.has(item.id)) values.set(item.id, item);
  }
  return [...values.values()].map(({ id, name, description, publisher, kind, oauth, help }) => (
    { id, name, description, publisher, kind, oauth: oauth === true, help: Boolean(help), enabled: Object.hasOwn(state.connectors, id) }
  ));
}


async function registerFile(input, attachmentContext, generation) {
  const filename = realpathSync(input);
  const stat = statSync(filename, { bigint: true });
  const checkWorkspace = () => {
    const root = attachmentContext.workspaceRoot;
    if (root && (!within(root, filename) || realpathSync(filename) !== filename)) {
      throw new Error('Файл вышел за пределы рабочей папки.');
    }
  };
  checkWorkspace();
  if (!stat.isFile()) throw new Error('Добавьте папку через пункт «Добавить папку».');
  const extension = extname(filename).toLowerCase();
  if (attachmentContext.ssh && extension === '.mp3' && !attachmentContext.roots.some((root) => within(root, filename))) {
    const root = attachmentContext.roots[0];
    if (!root) throw new Error('Выберите рабочую папку, чтобы добавить MP3 в SSH-чат.');
    if (stat.size <= 0n || stat.size > BigInt(mp3ImportBudget)) throw new Error('Можно скопировать в проект непустой MP3 размером до 64 МиБ.');
    const rootEntry = lstatSync(root, { bigint: true });
    if (!rootEntry.isDirectory() || realpathSync(root) !== root) throw new Error('Рабочая папка больше недоступна.');
    const accepted = await confirmIntegration('Скопировать MP3 в рабочую папку?',
      '«' + pathLabel(filename) + '» находится вне проекта. Копия останется в папке «' + pathLabel(root) +
      '». Файл не будет отправлен автоматически.', 'Скопировать');
    if (!accepted) return null;
    const canCommit = () => generation === rendererGeneration && !quitting && approvedDirectories.has(root) &&
      (!attachmentContext.entry || state.sessions.includes(attachmentContext.entry) && attachmentContext.entry.cwd === root);
    const imported = await importProjectMp3(filename, stat, root, rootEntry, canCommit);
    return registerAttachment({ filename: imported, name: pathLabel(imported), transfer: 'path' }, generation);
  }
  const media = imageTypes.get(extension);
  if (media && stat.size > sourceImageLimit) throw new Error('Изображение больше 24 МиБ. Уменьшите его перед отправкой.');
  const buffer = media ? await readStableSnapshot(filename, stat, sourceImageLimit) : null;
  const snapshot = attachmentContext.ssh && !media ? await snapshotAttachment(filename, stat, attachmentContext.roots) : undefined;
  checkWorkspace();
  const transfer = attachmentContext.ssh && !media ? snapshot ? 'copy' : 'path' : undefined;
  return registerAttachment({ filename, name: pathLabel(filename), media, buffer, snapshot, transfer }, generation);
}

function resizeLongest(image, length) {
  const { width, height } = image.getSize();
  if (Math.max(width, height) <= length) return image;
  return image.resize(width >= height ? { width: length } : { height: length });
}

function registerAttachment({ filename, name, media, buffer, snapshot, transfer }, generation = rendererGeneration) {
  if (generation !== rendererGeneration) throw new Error('Вкладка приложения перезагрузилась. Добавьте вложение заново.');
  const id = randomUUID();
  let preview;
  let optimized = false;
  if (buffer) {
    if (buffer.length > sourceImageLimit) throw new Error('Изображение больше 24 МиБ.');
    let image = nativeImage.createFromBuffer(buffer);
    if (image.isEmpty()) throw new Error('Не удалось открыть изображение.');
    if (buffer.length > imageBudget) {
      if (media === 'image/gif') throw new Error('GIF больше 5 МиБ. Уменьшите файл или сохраните кадр как изображение.');
      optimized = true;
      media = 'image/jpeg';
      for (const length of [3072, 2560, 1920, 1440, 1080]) {
        image = resizeLongest(image, length);
        buffer = image.toJPEG(88);
        if (buffer.length > 0 && buffer.length <= imageBudget) break;
      }
      if (!buffer.length || buffer.length > imageBudget) throw new Error('Не удалось уменьшить изображение до 5 МиБ.');
    }
    preview = resizeLongest(image, 256).toDataURL();
  }
  const sizeOf = (item) => item.buffer?.length ?? item.snapshot?.size ?? 0;
  if (attachments.size >= 64 || [...attachments.values()].reduce((size, item) => size + sizeOf(item), sizeOf({ buffer, snapshot })) > 32 * mb) {
    throw new Error('Закончилась память для вложений. Удалите ненужные файлы из черновиков.');
  }
  const descriptor = { id, name, preview, optimized, transfer };
  attachments.set(id, { descriptor, filename, media, buffer, snapshot });
  return descriptor;
}

async function registerBatch(paths, attachmentContext, generation = rendererGeneration) {
  const records = [];
  try {
    for (const path of paths) {
      const record = await registerFile(path, attachmentContext, generation);
      if (record) records.push(record);
    }
    return records;
  } catch (error) {
    for (const record of records) attachments.delete(record.id);
    throw error;
  }
}

function attachmentContext({ id, cwd }) {
  const entry = id ? session(id) : null;
  const ssh = (entry ?? connection()).provider === 'ssh';
  const roots = entry ? [entry.cwd, ...entry.directories] : approvedDirectories.has(cwd) ? [cwd] : [];
  return { ssh, roots, entry };
}

function transcriptPath(id, allowEmpty = false) {
  const root = join(profile, 'claude', 'projects');
  try {
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const path = join(root, dir.name, id + '.jsonl');
      const file = statSync(path, { throwIfNoEntry: false });
      if (file?.isFile() && (allowEmpty || file.size > 0)) return path;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function hasTranscript(id) { return Boolean(transcriptPath(id)); }

function localTranscriptBaseline(id) {
  try {
    const path = transcriptPath(id, true);
    if (!path) return null;
    const file = lstatSync(path, { bigint: true });
    if (file.isFile() && file.nlink === 1n) return { dev: String(file.dev), ino: String(file.ino), size: String(file.size) };
  } catch { /* No automatic-compaction marker can be verified without a baseline. */ }
}

function cancelContextRead(id) {
  for (const readers of [contextReads, historyPointReads]) {
    const job = readers.get(id);
    readers.delete(id);
    job?.stop();
  }
}

const historyDigest = (text) => createHash('sha256').update(text).digest('hex');
const isHistoryId = (id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);

function checkRewindLock(entry) {
  if (rewinds.has(entry.id)) throw new Error('Дождитесь завершения возврата в истории.');
  if (entry.rewindIntent) throw new Error('Сначала проверьте результат возврата командой /rewind.');
}

function historySource(entry, key) {
  return entry.provider === 'ssh' ? entry : { ...entry, localHistory: {
    cwd: rootFor(entry.cwd), configDir: join(profile, 'claude'), key,
  } };
}

function nativeHistoryPoint(entry, record) {
  return entry.provider === 'ssh' ? record.sshForkPoint : record.nativeForkPoint;
}

const compactionBoundary = (record) => record?.sshCompactionBoundary ?? record?.localCompactionBoundary;

function rewindCheckpoint(entry, recordId, records = sessionHistory(entry.id)) {
  const position = records.findIndex((record) => record.id === recordId && record.type === 'assistant' && isHistoryId(nativeHistoryPoint(entry, record)));
  if (position < 0 || !isHistoryId(recordId)) throw new Error('Выберите ответ с подтверждённой точкой в истории.');
  return { records, position, checkpoint: nativeHistoryPoint(entry, records[position]) };
}

function retainedRewindRecords(records, position, boundary) {
  const next = records.slice(0, position + 1);
  if (!isHistoryId(boundary)) return next;
  const matches = (record) => record.type === 'status' && compactionBoundary(record) === boundary;
  if (next.some(matches)) return next;
  const activeSummary = records.find(matches);
  if (activeSummary) next.push(activeSummary);
  return next;
}

function reconcileRewind(entry, intent, result) {
  if (result === 'unverified' || result === 'not_seen') {
    throw new Error('Результат возврата пока не подтверждён. История не менялась на Маке. Позже выполните /rewind для проверки.');
  }
  const path = join(profile, 'history', entry.id + '.json');
  const readCurrent = () => parseHistory(readFileSync(path, 'utf8'));
  const current = readCurrent();
  if (result === 'unchanged') {
    if (historyDigest(JSON.stringify(current)) !== intent.before) {
      throw new Error('Локальная история уже изменилась. Результат возврата требует проверки.');
    }
    patchSession(entry, { rewindIntent: undefined }, { notify: false });
    return 'unchanged';
  }
  if (result !== 'saved' || !isHistoryId(intent.receipt?.id)) throw new Error('Не удалось проверить результат возврата.');
  const { records, position, checkpoint } = rewindCheckpoint(entry, intent.recordId, current);
  const prior = JSON.stringify(records);
  const next = retainedRewindRecords(records, position, intent.receipt.retainedSummaryBoundary);
  const trimmed = JSON.stringify(next);
  const digest = historyDigest(prior);
  if (intent.receipt.sessionId !== entry.id || intent.receipt.checkpoint !== checkpoint ||
      historyDigest(trimmed) !== intent.after || (digest !== intent.before && digest !== intent.after)) {
    throw new Error('Локальная история изменилась. Возврат не заменит её автоматически.');
  }

  if (intent.before !== intent.after) {
    const archive = join(profile, 'history', entry.id + '.rewind-' + intent.receipt.id + '.json');
    if (!existsSync(archive) && digest === intent.before) atomicWrite(archive, prior);
    if (historyDigest(readFileSync(archive, 'utf8')) !== intent.before) {
      throw new Error('Не удалось проверить резервную копию локальной истории.');
    }
    if (digest === intent.before) {
      if (historyDigest(JSON.stringify(readCurrent())) !== intent.before) {
        throw new Error('Локальная история изменилась во время возврата. Она не была заменена.');
      }
      atomicWrite(path, trimmed);
    }
  }
  history.set(entry.id, next);
  patchSession(entry, { rewindIntent: undefined, rewindRevision: { id: intent.receipt.id, recordId: intent.recordId },
    contextPercent: null, contextEstimate: false }, { notify: false });
  return 'saved';
}

async function requestRewind({ id, recordId } = {}) {
  const entry = session(id);
  if (entry.resumable !== true || !isHistoryId(entry.id)) throw new Error('Выберите чат с сохранённой историей.');
  function verifyIdle() {
    if (quitting || queueExitPrompt || discardQueueOnQuit) throw new Error('Приложение закрывается.');
    if (!state.sessions.includes(entry)) throw new Error('Чат больше недоступен.');
    if (runs.has(id) || forks.has(id) || rewinds.has(id) || outgoing.first(id)) {
      throw new Error('Дождитесь завершения работы чата и отправки очереди.');
    }
  }
  verifyIdle();
  const recovering = entry.rewindIntent;
  if (recovering && recordId !== undefined) throw new Error('Сначала проверьте предыдущий возврат.');
  let point;
  if (!recovering) {
    point = rewindCheckpoint(entry, recordId);
    if (point.position === point.records.length - 1) return 'unchanged';
    const before = historyDigest(JSON.stringify(point.records));
    if (!await confirmIntegration('Вернуться к выбранному ответу?',
      'Более поздние сообщения исчезнут из этого чата, но останутся в резервной копии. Файлы проекта не изменятся. Чтобы сохранить исходный чат как есть, создайте форк.',
      'Вернуть переписку')) return 'cancelled';
    verifyIdle();
    checkRewindLock(entry);
    point = rewindCheckpoint(entry, recordId);
    if (historyDigest(JSON.stringify(point.records)) !== before) throw new Error('История чата изменилась. Выберите ответ заново.');
  }
  let job;
  rewinds.set(id, { stop() { job?.stop(); } });
  cancelContextRead(id);
  publishAcceptedIndex();
  try {
    if (recovering) {
      const controller = new AbortController();
      job = { stop: () => controller.abort() };
      return reconcileRewind(entry, recovering, await inspectHistoryRewind(historySource(entry), recovering.receipt, controller.signal));
    }
    job = startHistoryRewind(historySource(entry), point.checkpoint, (receipt) => {
      if (!isHistoryId(receipt.id) || (receipt.retainedSummaryBoundary !== undefined && !isHistoryId(receipt.retainedSummaryBoundary))) {
        throw new Error('Не удалось сохранить подтверждение возврата.');
      }
      const before = historyDigest(JSON.stringify(point.records));
      const saved = parseHistory(readFileSync(join(profile, 'history', id + '.json'), 'utf8'));
      if (historyDigest(JSON.stringify(saved)) !== before) throw new Error('Локальная история изменилась. Выберите ответ заново.');
      const next = retainedRewindRecords(point.records, point.position, receipt.retainedSummaryBoundary);
      patchSession(entry, { rewindIntent: { receipt, recordId, before,
        after: historyDigest(JSON.stringify(next)) } }, { notify: false });
    });
    try {
      const result = await job.done;
      return reconcileRewind(entry, entry.rewindIntent, result);
    }
    catch (error) {
      if (!job.committing && entry.rewindIntent) patchSession(entry, { rewindIntent: undefined }, { notify: false });
      if (error.name === 'AbortError' && !job.committing) return 'cancelled';
      throw error;
    }
  } finally {
    rewinds.delete(id);
    publishAcceptedIndex();
    quitWhenDrained();
  }
}

function forkTitle(source, name) {
  const key = source.provider === 'ssh' ? '' : getKey();
  if (name !== undefined && (typeof name !== 'string' || !name.trim() ||
      name.trim().length > 120 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name))) {
    throw new Error('Название форка должно занимать одну строку и содержать от 1 до 120 символов.');
  }
  if (name !== undefined && redact(name, key) !== name) throw new Error('Уберите API-ключ из названия форка.');
  const defaultTitle = 'Форк: ' + redact(source.title, key);
  const title = (name ?? defaultTitle).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, 120)
    .replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
  if (!title) throw new Error('Название форка должно содержать видимые символы.');
  return title;
}

async function requestFork(request) {
  const { id, name, command, followUp = '', recordId } = typeof request === 'string' ? { id: request } : request ?? {};
  const source = session(id);
  checkRewindLock(source);
  if (recordId !== undefined) {
    if (typeof recordId !== 'string' || command || followUp) {
      throw new Error('Выберите сохранённый ответ в исходном чате.');
    }
    return createFork(source, name, { recordId });
  }
  if (!['branch', 'fork'].includes(command)) return createFork(source, name);
  if (typeof followUp !== 'string' || followUp.length > 250000 || (command !== 'fork' && followUp)) {
    throw new Error('Проверьте текст запроса для форка.');
  }
  const text = redact(followUp.trim(), source.provider === 'ssh' ? '' : getKey());
  const head = outgoing.first(id);
  if (forks.has(id) || (!runs.has(id) && (!head || head.error))) {
    return sendForkFollowUp(await createFork(source, name), text);
  }
  if (quitting || queueExitPrompt || discardQueueOnQuit) throw new Error('Приложение закрывается.');
  const title = forkTitle(source, name);
  const preview = '/' + command + (command === 'branch' && name !== undefined ? ' ' + title : '');
  return new Promise((resolve, reject) => {
    const messageId = randomUUID();
    outgoing.add(id, { id: messageId, attachmentIds: [], preview, fork: { name, text, resolve, reject } });
    try { pushIndex(); }
    catch (error) { outgoing.remove(id, messageId); reject(error); }
  });
}

async function createFork(source, name, { fromQueue = false, recordId, side = false } = {}) {
  const { id } = source;
  if (state.sidebar.archivedProjects.includes(source.cwd)) throw new Error('Сначала верните проект из архива.');
  checkRewindLock(source);
  const ssh = source.provider === 'ssh';
  const verifiedFork = ssh || !side;
  const head = outgoing.first(id);
  const queueBlocksFork = head && !head.error;
  if (quitting || queueExitPrompt || discardQueueOnQuit) throw new Error('Приложение закрывается.');
  if (side ? (runs.has(id) && recordId === undefined) || rewinds.has(id)
    : runs.has(id) || forks.has(id) || (!fromQueue && queueBlocksFork)) {
    throw new Error('Дождитесь завершения работы чата и отправки очереди.');
  }
  if (ssh && source.resumable === null) throw new Error('Сначала проверьте историю на сервере через /context.');
  if (!(ssh ? source.resumable : hasTranscript(id))) throw new Error('Сначала начните разговор в исходном чате.');
  const title = side ? 'Боковой чат' : forkTitle(source, name);
  const history = sessionHistory(id);
  const anchor = recordId === undefined ? -1 : history.findIndex((record) =>
    record.id === recordId && record.type === 'assistant' && isHistoryId(nativeHistoryPoint(source, record)));
  if (recordId !== undefined && anchor < 0) throw new Error('Для этого ответа нет подтверждённой точки форка.');
  const checkpoint = anchor < 0 ? undefined : nativeHistoryPoint(source, history[anchor]);
  const prefix = side ? [] : anchor < 0 ? history : history.slice(0, anchor + 1);
  const records = JSON.stringify(prefix);
  const summaryMarkers = new Map();
  if (!side && anchor >= 0) {
    const included = new Set(prefix.filter((record) => record.type === 'status').map(compactionBoundary));
    for (let i = anchor + 1; i < history.length; i++) {
      const record = history[i];
      const boundary = compactionBoundary(record);
      if (record.type === 'status' && isHistoryId(boundary) && !included.has(boundary) && !summaryMarkers.has(boundary)) {
        summaryMarkers.set(boundary, { ...record });
      }
    }
  }
  const entry = { id: randomUUID(), title, cwd: source.cwd, model: source.model, mode: source.mode,
    effort: source.effort, directories: [...source.directories], section: source.section, resumable: true, updated: Date.now(),
    forkOrigin: { sessionId: id, ...(recordId === undefined ? {} : { recordId }) },
    ...(name !== undefined ? { titleIsCustom: true } : {}),
    ...(ssh ? { provider: 'ssh', sshAlias: source.sshAlias, sshHostId: source.sshHostId,
      sshMode: source.sshMode, sshFullAccessOptOut: source.sshFullAccessOptOut, sshDirectoryIds: { ...source.sshDirectoryIds } } : { provider: 'claudo' }) };
  if (side) Object.assign(entry, { sideOf: id, sideContext: true, titleIsCustom: true, mode: 'manual', directories: [],
    ...(ssh ? { sshMode: 'plan', sshDirectoryIds: {} } : {}) });
  const historyPath = join(profile, 'history', entry.id + '.json');
  let skippedDirectories = 0;
  function commitFork(retainedSummaryBoundary) {
    if (retainedSummaryBoundary !== undefined && (!checkpoint || !isHistoryId(retainedSummaryBoundary))) {
      throw new Error('Не удалось проверить сохранённое резюме в форке.');
    }
    if (quitting || discardQueueOnQuit || state.sidebar.archivedProjects.includes(source.cwd)) throw new Error('Создание форка отменено.');
    if (side && (!state.sessions.includes(source) || source.rewindIntent || rewinds.has(id))) {
      throw new Error('Исходный чат изменился. Откройте боковой чат заново.');
    }
    if (ssh) {
      const inherited = entry.directories.filter((path) => {
        const grant = entry.sshDirectoryIds[path];
        const current = source.sshDirectoryIds?.[path];
        return grant?.identity && grant.grantId && source.directories.includes(path) &&
          current?.grantId === grant.grantId && current.identity === grant.identity &&
          sshDirectoryIdentity(path) === grant.identity;
      });
      skippedDirectories = entry.directories.length - inherited.length;
      entry.directories = inherited;
      entry.sshDirectoryIds = Object.fromEntries(inherited.map((path) => [path, entry.sshDirectoryIds[path]]));
    }
    const marker = summaryMarkers.get(retainedSummaryBoundary);
    atomicWrite(historyPath, marker ? JSON.stringify([...JSON.parse(records), marker]) : records);
    commitPreferences({ sessions: [entry, ...state.sessions] }, { notify: false });
    job.saved = true;
    publishAcceptedIndex();
  }
  const job = verifiedFork ? forkHistorySession({ source: historySource(source), destination: entry, checkpoint, onPrepared: commitFork }) : forkClaudeSession({
    session: { ...entry, mode: 'manual', directories: [] }, sourceId: transcriptPath(id),
    checkpoint, configDir: join(profile, 'claude'),
  });
  const jobKey = side ? entry.id : id;
  forks.set(jobKey, job);
  publishAcceptedIndex();
  try {
    await job.done;
    if (!verifiedFork) {
      if (!hasTranscript(entry.id)) throw new Error('Claude Code не сохранил историю форка.');
      commitFork();
    }
    const { sshHostId, sshDirectoryIds, ...visible } = entry;
    return { ...visible, ...(skippedDirectories ? { skippedDirectories } : {}) };
  } catch (error) {
    try {
      const transcript = verifiedFork ? null : transcriptPath(entry.id, true);
      if (transcript) rmSync(transcript, { force: true });
      rmSync(historyPath, { force: true });
      rmSync(historyPath + '.next', { force: true });
    } catch { /* Never remove files from the original chat. */ }
    throw error;
  } finally {
    forks.delete(jobKey);
    publishAcceptedIndex();
    const target = job.saved ? entry.id : id;
    if (!side && !job.cancelled && state.sessions.some((session) => session.id === target)) {
      try { notifyCompletion(target, job.saved ? 'done' : 'error', { forkSource: id }); }
      catch { notifications.delete(target); }
    }
    quitWhenDrained();
  }
}

async function contextualSide(source) {
  if (!source) return null;
  const existing = state.sessions.find((entry) => entry.sideOf === source.id);
  if (existing) { const { sshHostId, sshDirectoryIds, ...visible } = existing; return visible; }
  const pending = sidePreparations.get(source.id);
  if (pending) return pending;
  const ssh = source.provider === 'ssh';
  const records = sessionHistory(source.id);
  const saved = ssh ? source.resumable === true : hasTranscript(source.id);
  if (!saved) {
    if (records.some((record) => record.type === 'user' || record.type === 'assistant') || (ssh && source.resumable === null)) {
      throw new Error('У основного чата пока нет подтверждённой истории. Повторите после завершения ответа.');
    }
    return null;
  }
  const active = runs.get(source.id);
  const key = ssh ? 'sshForkPoint' : 'nativeForkPoint';
  const anchor = active ? records.findLast((record, index) =>
    index < (active.historyStart ?? records.length) && record.type === 'assistant' && isHistoryId(record[key])) : undefined;
  const operation = createFork(source, undefined, { side: true, recordId: anchor?.id });
  sidePreparations.set(source.id, operation);
  try { return await operation; }
  finally { sidePreparations.delete(source.id); }
}

function folderConnection(entry) {
  return entry ? { provider: entry.provider, alias: entry.sshAlias, hostId: entry.sshHostId } : connection();
}

function sameFolderConnection(left, right) {
  return left.provider === 'ssh' && right.provider === 'ssh' && left.alias === right.alias && left.hostId === right.hostId;
}

function checkSshFolderOverlap(base, paths) {
  const roots = [base];
  for (const path of paths) {
    if (roots.some((root) => within(root, path) || within(path, root))) {
      throw new Error('Дополнительные папки не должны пересекаться с рабочей папкой или друг с другом.');
    }
    roots.push(path);
  }
}

async function chooseFolder({ project, sshExtra } = {}) {
  let target;
  let base;
  let endpoint;
  if (sshExtra) {
    target = sshExtra.id ? session(sshExtra.id) : null;
    endpoint = folderConnection(target);
    if (endpoint.provider !== 'ssh' || !isSshAlias(endpoint.alias) || !validSshHostId(endpoint.hostId)) throw new Error('Проверьте подключение по SSH в настройках.');
    base = rootFor(target?.cwd ?? sshExtra.base);
  }
  const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'], title: 'Выбрать рабочую папку', defaultPath: state.cwd || app.getPath('documents') });
  if (result.canceled) return null;
  const cwd = realpathSync(result.filePaths[0]);
  if (project === true && !sshExtra && state.sidebar.archivedProjects.includes(cwd)) throw new Error('Сначала верните проект из архива.');
  const identity = sshExtra ? sshDirectoryIdentity(cwd) : null;
  if (sshExtra && !identity) throw new Error('Выберите другую доступную папку для SSH.');
  if (sshExtra) checkSshFolderOverlap(base, [...new Set([...(target?.directories ?? []), cwd])]);
  const destination = sshExtra ? 'SSH-сервер «' + endpoint.alias + '»' : 'выбранный сервер модели';
  const trust = await dialog.showMessageBox(window, {
    type: 'question', buttons: ['Отмена', 'Доверять папке'], cancelId: 0, defaultId: 0,
    message: 'Доверяете содержимому этой папки?',
    detail: cwd + '\nClaude Code сможет читать файлы и, в зависимости от выбранного режима, вносить правки и запускать команды. Контекст запроса передаётся на ' + destination + '.',
  });
  if (trust.response !== 1) return null;
  if (sshExtra) {
    if (sshDirectoryIdentity(cwd) !== identity || (target && !state.sessions.includes(target)) ||
        !sameFolderConnection(endpoint, folderConnection(target))) throw new Error('Папка или подключение изменились. Выберите заново.');
    const token = randomUUID();
    if (pendingSshFolders.size >= 64) pendingSshFolders.delete(pendingSshFolders.keys().next().value);
    pendingSshFolders.set(token, { path: cwd, base, id: target?.id, identity, endpoint });
    return { path: cwd, token };
  }
  if (project === true && state.sidebar.archivedProjects.includes(cwd)) throw new Error('Сначала верните проект из архива.');
  if (project === true && !state.sidebar.registered.includes(cwd)) {
    commitPreferences({ sidebar: { ...state.sidebar, registered: [...state.sidebar.registered, cwd] } });
  }
  approvedDirectories.add(cwd);
  return cwd;
}

function readSshFolderGrant(token, path, base, id, endpoint) {
  const grant = pendingSshFolders.get(token);
  if (!grant || grant.path !== path || grant.base !== base || grant.id !== id || !sameFolderConnection(grant.endpoint, endpoint) ||
      sshDirectoryIdentity(path) !== grant.identity) {
    throw new Error('Подтвердите дополнительную папку через окно выбора ещё раз.');
  }
  return { identity: grant.identity, grantId: token };
}

function turnSshScopes(entry, requested, captured) {
  return Object.fromEntries((requested ?? []).filter((path) => entry.directories.includes(path) &&
    captured?.[path]?.grantId === entry.sshDirectoryIds?.[path]?.grantId).map((path) => {
    const grant = entry.sshDirectoryIds?.[path];
    if (!grant?.identity || sshDirectoryIdentity(path) !== grant.identity) {
      throw new Error('Дополнительная папка изменилась или недоступна. Уберите её или выберите заново.');
    }
    return [path, grant];
  }));
}

function toRecord(type, text) {
  return { id: randomUUID(), type, text, ...(type === 'assistant' && { receivedAt: Date.now() }) };
}

const formatTokens = new Intl.NumberFormat('ru-RU');
const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

function measureContext(usage, windowSize) {
  const used = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  return Math.min(100, Math.round(100 * used / windowSize));
}

function compactRecord({ before, after }, automatic, partial = false) {
  const caption = partial ? 'Контекст сжат до выбранного ответа' : automatic ? 'Контекст сжат автоматически' : 'Контекст сжат';
  const counts = before !== null && after !== null ? ': ' + formatTokens.format(before) + ' → ' + formatTokens.format(after) + ' токенов' : '';
  return toRecord('status', caption + counts);
}

function compactFailure(detail) {
  return /not enough messages|no messages to compact/i.test(detail)
    ? 'Недостаточно сообщений для сжатия контекста.'
    : detail || 'Claude Code не подтвердил сжатие контекста.';
}

function forgetReadImage(recordId, notify = false) {
  const preview = liveReadImages.get(recordId);
  if (!preview) return;
  liveReadImageSize -= preview.bytes.length;
  liveReadImages.delete(recordId);
  if (notify) emit({ type: 'recordUpdate', id: preview.chat, record: preview.record });
}

function rememberReadImage(chat, record, blocks) {
  if (record.text !== 'Read' || record.outcome !== 'success' || !Array.isArray(blocks)) return;
  for (const block of blocks) {
    const source = block?.type === 'image' ? block.source : undefined;
    if (source?.type !== 'base64' || typeof source.data !== 'string' ||
        source.data.length > Math.ceil(imageBudget / 3) * 4) continue;
    const bytes = Buffer.from(source.data, 'base64');
    if (bytes.length > imageBudget || !matchesImageHeader(source.media_type, bytes) ||
        bytes.toString('base64') !== source.data) continue;
    forgetReadImage(record.id);
    while (liveReadImages.size >= 32 || liveReadImageSize + bytes.length > 12 * mb) {
      forgetReadImage(liveReadImages.keys().next().value, true);
    }
    liveReadImages.set(record.id, { chat, record, bytes, mime: source.media_type });
    liveReadImageSize += bytes.length;
    return;
  }
}

function withReadImage(chat, record) {
  const preview = liveReadImages.get(record.id);
  return preview?.chat === chat ? { ...record, toolImage: true } : record;
}

function handleEvent(run, event) {
  const { id } = run.entry;
  if (run.entry.provider === 'ssh' && event.type === 'remote_activity') {
    if ((run.remoteActivity ?? 'idle') !== event.phase) {
      run.remoteActivity = event.phase;
      publishAcceptedIndex();
    }
    return;
  }
  const clean = (value) => redact(String(value ?? ''), run.key);
  const publish = (type, data = {}) => emit({ type, id, ...data });
  if (event.type === 'remote_context' && (run.entry.provider === 'ssh' || run.compactOnly)) {
    if (run.model !== run.entry.model || run.contextInstructionsStale ||
        run.contextUsesPlanTools !== (run.entry.sshMode === 'plan')) return;
    run.entry.contextPercent = event.context;
    run.entry.contextEstimate = event.estimate === true;
    publish('usage', { context: event.context, estimate: run.entry.contextEstimate });
    return;
  }
  const entries = sessionHistory(id);
  if (run.autoCompaction && event.type === 'system' && event.subtype === 'session_writes_lost' && event.session_id === id &&
      Array.isArray(event.lost) && event.lost.includes('transcript') && ['ENOSPC', 'EDQUOT'].includes(event.error_code) &&
      (event.transcript_session_ids === undefined ||
        (Array.isArray(event.transcript_session_ids) && event.transcript_session_ids.includes(id)))) {
    run.autoCompaction.storageError = event.error_code;
    return;
  }
  if (event.type === 'system' && event.subtype === 'compact_boundary') {
    const metadata = event.compact_metadata;
    if (!['manual', 'auto'].includes(metadata?.trigger) || (run.compactOnly && metadata.trigger !== 'manual')) return;
    const counts = { before: tokenCount(metadata.pre_tokens), after: tokenCount(metadata.post_tokens) };
    if (run.autoCompaction && metadata.trigger === 'auto') {
      publish('usage', { context: null });
      const auto = run.autoCompaction;
      const candidates = auto.candidates;
      if (isHistoryId(event.uuid) && candidates.size < 32 && !candidates.has(event.uuid)) {
        candidates.set(event.uuid, { position: entries.length, sequence: ++auto.sequence, after: counts.after, record: {
          ...compactRecord(counts, true), localCompactionBoundary: event.uuid,
        } });
      }
      publish('activity', { text: 'Ожидание ответа' });
      return;
    }
    run.compaction = counts;
    run.latestUsage = undefined;
    if (run.entry.provider === 'ssh') {
      run.entry.contextPercent = null;
      run.entry.contextEstimate = false;
    }
    publish('usage', { context: null });
    const record = compactRecord(run.compaction, metadata.trigger === 'auto', metadata.partial === true);
    if (run.entry.provider === 'ssh' && isHistoryId(metadata.boundary)) record.sshCompactionBoundary = metadata.boundary;
    if (run.entry.provider !== 'ssh') {
      const boundary = metadata.boundary ?? event.uuid;
      if (isHistoryId(boundary)) record.localCompactionBoundary = boundary;
    }
    entries.push(record);
    publish('record', { record });
    if (!run.compactOnly) publish('activity', { text: 'Ожидание ответа' });
    return;
  }
  if (event.type === 'system' && event.subtype === 'status' && event.status === 'compacting') {
    if (!run.compactOnly) publish('activity', { text: 'Сжимаю контекст…' });
    return;
  }
  if (run.compactOnly) return;
  if (event.type === 'connector_warning' && run.entry.provider === 'ssh' && sshConnectorId(event.id)) {
    const record = toRecord('status', event.reason === 'auth'
      ? 'Коннектор «' + event.id + '» требует входа. В этом запросе он недоступен.'
      : 'Не удалось подключить коннектор «' + event.id + '». Чат продолжит работу без него.');
    entries.push(record);
    publish('record', { record });
  } else if (event.type === 'system' && event.subtype === 'init') {
    publish('capabilities', { commands: Array.isArray(event.slash_commands) ? event.slash_commands.filter((item) => typeof item === 'string') : [] });
  } else if (event.type === 'stream_event') {
    const block = event.event;
    if (block?.type === 'content_block_delta' && block.delta?.type === 'text_delta') {
      run.partial += String(block.delta.text ?? '');
      run.partialTimer ??= setTimeout(() => {
        run.partialTimer = undefined;
        publish('partial', { text: clean(run.partial) });
      }, 24);
    }
    if (block?.type === 'content_block_start' && block.content_block?.type === 'thinking') publish('activity', { text: 'Размышляет' });
  } else if (event.type === 'assistant' && Array.isArray(event.message?.content) && !event.parent_tool_use_id) {
    for (const part of event.message.content) {
      if (part.type === 'text' && part.text) {
        const type = event.error || /^API Error:/i.test(part.text) ? 'error' : 'assistant';
        run.hadError ||= type === 'error';
        run.hasAssistant = true;
        const record = toRecord(type, clean(part.text));
        if (type === 'assistant' && run.entry.provider !== 'ssh' && isHistoryId(event.uuid)) record.nativeForkPoint = event.uuid;
        entries.push(record);
        publish('record', { record });
      }
      if (part.type === 'tool_use') {
        const path = part.input?.file_path ?? part.input?.notebook_path;
        const record = { ...toRecord('tool', clean(part.name)), file: typeof path === 'string' ? clean(path) : undefined,
          patch: editPatch(part.input)?.map(clean), detail: clean(JSON.stringify(part.input ?? {}, null, 2)).slice(0, 12000) };
        if (record.text === 'Write') record.diffLines = reviewWrittenText(part.input?.content, clean);
        else if (record.text === 'Edit' || record.text === 'MultiEdit') record.diffLines = reviewEdits(part.input, clean);
        if (typeof part.id === 'string') run.tools.set(part.id, record);
        entries.push(record);
        publish('record', { record });
      }
    }
    clearTimeout(run.partialTimer);
    run.partialTimer = undefined;
    run.partial = '';
    if (event.message.usage) {
      run.latestUsage = event.message.usage;
      if (run.autoCompaction) run.autoCompaction.usageSequence = ++run.autoCompaction.sequence;
    }
  } else if (event.type === 'user' && Array.isArray(event.message?.content)) {
    for (const part of event.message.content) {
      if (part.type !== 'tool_result') continue;
      const record = run.tools.get(part.tool_use_id);
      if (!record) continue;
      record.outcome = part.is_error ? 'error' : 'success';
      if (!part.is_error) {
        const result = event.tool_use_result;
        const nativeLines = reviewHunks(result?.structuredPatch, clean);
        if (nativeLines) record.diffLines = nativeLines;
        else if (record.text === 'Write' && result?.type === 'create' && record.diffLines) {
          record.diffLines = record.diffLines.map(({ text }, index) => ({ kind: 'added', text, after: index + 1 }));
        }
        const diff = Array.isArray(result?.structuredPatch) ? result.structuredPatch.flatMap((hunk) => (
          Array.isArray(hunk.lines) ? hunk.lines.slice(0, 300).filter((line) => typeof line === 'string').map((line) => clean(line).slice(0, 500)) : []
        )).slice(0, 300) : [];
        if (diff.length) record.patch = diff;
      }

      if (windowsSsh && run.entry.provider === 'ssh' && !part.is_error && record.text === 'Read' && record.file &&
          Array.isArray(part.content) && part.content.some((block) => block?.type === 'image')) {
        const path = resolve(run.entry.cwd, record.file);
        const revision = event.tool_use_result?.imageRevision;
        if (within(run.entry.cwd, path) && chatMediaType(path)?.kind === 'image' && validMediaRevision(revision)) {
          record.previewPath = relative(run.entry.cwd, path);
          record.previewRevision = revision;
        }
      }
      const text = typeof part.content === 'string' ? part.content : Array.isArray(part.content) ? part.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n') : '';
      record.output = clean(text).slice(0, 12000);
      if (!run.entry.sideOf) rememberReadImage(id, record, part.content);
      publish('recordUpdate', { record: withReadImage(id, record), affectsChanges: changedFiles([record]).length > 0 });
      run.tools.delete(part.tool_use_id);
    }
  } else if (event.type === 'control_request') {
    const request = event.request;
    const input = request.input ?? {};
    const raw = JSON.stringify(input, null, 2);
    const detail = clean(raw);
    if (raw.length > maxApprovalSize || detail !== raw) {
      run.child.permission(event.request_id, false, input);
      const record = toRecord('status', 'Действие отклонено: входные данные слишком велики или содержат скрытый ключ.');
      entries.push(record);
      publish('record', { record });
      return;
    }
    const canEnableFullAccess = run.canGrantFromCard && typeof request.tool_name === 'string' &&
      request.tool_name !== 'AskUserQuestion';
    const rememberWebSearch = run.canGrantFromCard && request.tool_name === 'WebSearch';
    const fullAccess = run.fullAccessGrant && fullAccessGrantFor(run.entry) === run.fullAccessGrant &&
      request.tool_name !== 'AskUserQuestion' && (run.entry.provider !== 'ssh' || sshFullAccessTools.includes(request.tool_name));
    if ((fullAccess || (rememberWebSearch && autoWebSearch.has(id))) && run.child.permission(event.request_id, true, input)) return;
    const pending = { requestId: event.request_id, name: clean(request.tool_name), detail, rememberWebSearch, canEnableFullAccess };
    run.pending.set(event.request_id, { ...pending, input });
    publish('permission', { pending });
    if (pending.name === 'AskUserQuestion') pushIndex();
  } else if (event.type === 'control_cancel_request') {
    const pending = run.pending.get(event.request_id);
    run.pending.delete(event.request_id);
    publish('permissionDone', { requestId: event.request_id });
    if (pending?.name === 'AskUserQuestion') pushIndex();
  } else if (event.type === 'result') {
    const failed = event.is_error || event.subtype !== 'success' || /^API Error:/i.test(event.result ?? '');
    const windowSize = event.modelUsage?.[run.model]?.contextWindow;
    if (!run.hadError && failed) {
      const record = toRecord('error', clean(event.result || event.errors?.join('\n') || 'Claude Code не завершил запрос.'));
      run.hadError = true;
      entries.push(record);
      publish('record', { record });
    }
    if (!run.hasAssistant && !run.hadError && typeof event.result === 'string' && event.result && !run.partial) {
      const record = toRecord('assistant', clean(event.result));
      entries.push(record);
      publish('record', { record });
    }
    if (run.entry.provider === 'ssh') return;
    const latest = run.latestUsage;
    if (run.autoCompaction && Number.isFinite(windowSize) && windowSize > 0) run.autoCompaction.windowSize = windowSize;
    if (run.autoCompaction?.candidates.size) return;
    if (typeof windowSize === 'number' && windowSize > 0 && latest) {
      publish('usage', { context: measureContext(latest, windowSize) });
    } else if (run.compaction?.after != null && Number.isFinite(windowSize) && windowSize > 0) {
      publish('usage', { context: Math.min(100, Math.round(run.compaction.after / windowSize * 100)) });
    }
  }
}

function prepareTurn(entry, text, attachmentIds, model, { serverHistoryOnly = false } = {}) {
  if (quitting || queueExitPrompt || discardQueueOnQuit) throw new Error('Приложение закрывается.');
  if (forks.has(entry.id)) throw new Error('Дождитесь создания форка.');
  checkRewindLock(entry);
  if (!serverHistoryOnly && !statSync(entry.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Рабочая папка больше недоступна.');
  if (typeof text !== 'string' || text.length > 250000 || !Array.isArray(attachmentIds) ||
      attachmentIds.length > 12 || new Set(attachmentIds).size !== attachmentIds.length ||
      (!text.trim() && !attachmentIds.length)) throw new Error('Введите сообщение или проверьте вложения.');
  const ssh = entry.provider === 'ssh';
  if (ssh && !serverHistoryOnly && realpathSync(entry.cwd) !== entry.cwd) throw new Error('Путь рабочей папки изменился. Выберите её заново в новом чате.');
  const key = ssh ? '' : getKey();
  if (ssh ? !isSshAlias(entry.sshAlias) || !validSshHostId(entry.sshHostId) || !sshAvailable : !key) {
    throw new Error(ssh ? 'Для этого чата нужен настроенный SSH-сервер.' : 'Добавьте API-ключ Клаудо в настройках.');
  }
  const items = attachmentIds.map((attachmentId) => attachments.get(attachmentId));
  if (items.some((item) => !item)) throw new Error('Одно из вложений устарело. Добавьте его повторно.');
  if (items.reduce((size, item) => size + (item.buffer?.length ?? 0), 0) > imageBudget) throw new Error('Общий размер изображений превышает 5 МиБ. Отправьте их отдельно.');
  if (model === 'claude-haiku-5-5' && items.some((item) => item.buffer)) throw new Error('Для изображений выберите Opus, Sonnet или Fable.');
  return { key, items };
}

function sshDelegation(text, currentModel, allowNaturalPhrase) {
  if (typeof text !== 'string') return;
  const prompt = text.trim();
  const explicit = /^\/delegate(?=\s|$)/i.test(prompt);
  if (!explicit && !allowNaturalPhrase) return;
  const prefix = explicit ? /^\/delegate\s*/i
    : /^(?:(?:а\s+)?давай\s+)?(?:попроси\s+|запусти\s+в\s+ново[йм]\s+(?:чате|сессии)\s*(?:на\s+)?)/iu;
  const match = prompt.match(prefix);
  if (!match) return;
  const rest = prompt.slice(match[0].length);
  const id = rest.match(/^((?:claude-)?(?:fable|opus|sonnet|haiku)(?:[ -]+[0-9]+[.-][0-9]+)?)(?=\s|:|$)/i);
  if (!id && !explicit && !rest.startsWith(':')) return;
  const label = id?.[1].toLowerCase().replace(/^claude-/, '').replace(/[ .]+/g, '-');
  const model = label ? (label.includes('-') ? 'claude-' + label : models.find((value) => value.startsWith('claude-' + label + '-'))) : currentModel;
  const task = rest.slice(id?.[0].length ?? 0).trimStart().replace(/^:\s*/, '');
  if (!models.includes(model) || !task || (explicit && !id && !rest.startsWith(':'))) {
    throw new Error('Укажите модель и задачу. Например: /delegate fable 5.2: прочитай BRIEF.md.');
  }
  return { model, text: task };
}

function delegateSshTask(source, { model, text }, attachmentIds) {
  if (source.provider !== 'ssh' || source.sideOf) throw new Error('Запуск в новом чате доступен из основного SSH-чата.');
  const entry = { id: randomUUID(), title: 'Новая сессия', cwd: source.cwd, model, mode: source.mode, effort: source.effort, autoTitlePending: true,
    provider: 'ssh', sshAlias: source.sshAlias, sshHostId: source.sshHostId, sshMode: source.sshMode ?? 'acceptEdits',
    sshFullAccessOptOut: true, sshDirectoryIds: {}, directories: [], resumable: false, updated: Date.now() };
  const { items } = prepareTurn(entry, text, attachmentIds, model);
  if (attachmentIds.some((file) => outgoing.hasAttachment(file))) throw new Error('Вложение уже используется в очереди.');
  sshFileAttachments(items, [entry.cwd]);
  const config = { model, mode: entry.mode, sshMode: entry.sshMode, effort: entry.effort, directories: [], directoryGrants: {} };
  const previous = state.sessions;
  commitPreferences({ sessions: [entry, ...previous] }, { notify: false });
  try {
    startTurn(entry, { text: redact(text), attachmentIds, config });
  } catch (error) {
    commitPreferences({ sessions: previous }, { notify: false });
    history.delete(entry.id);
    try { rmSync(join(profile, 'history', entry.id + '.json'), { force: true }); } catch { /* The unindexed file is not reopened. */ }
    throw error;
  }
  return { delegatedTo: entry.id };
}

function acknowledgeOutgoing(run) {
  if (!run.awaitingAdmission) return;
  run.awaitingAdmission = false;
  emit({ type: 'activity', id: run.entry.id, text: 'Ожидание ответа' });
  pushIndex();
}

function drainQueue(entry) {
  const message = outgoing.ready(entry.id);
  if (!quitting && !queueExitPrompt && !discardQueueOnQuit && !runs.has(entry.id) && !forks.has(entry.id) && !rewinds.has(entry.id) && !entry.rewindIntent && message && !message.error) {
    if (message.fork) {
      outgoing.remove(entry.id, message.id);
      void runQueuedFork(entry, message.fork);
      return;
    }
    try {
      startTurn(entry, message);
      outgoing.remove(entry.id, message.id);
    } catch (error) { message.error = redact(error.message || 'Не удалось отправить сообщение.'); }
  }
  publishAcceptedIndex();
}

async function runQueuedFork(entry, { name, text, resolve, reject }) {
  let fork;
  try { fork = await createFork(entry, name, { fromQueue: true }); }
  catch (error) {
    const next = outgoing.first(entry.id);
    if (next) next.error ||= 'Очередь приостановлена: не удалось создать предыдущий форк.';
    reject(error);
  } finally { drainQueue(entry); }
  if (fork) resolve({ ...await sendForkFollowUp(fork, text), queued: true });
}

async function sendForkFollowUp(fork, text) {
  if (!text) return fork;
  let error = 'Отправка отменена.';
  try {
    if (await commands.send({ id: fork.id, text }, false) !== 'cancelled') {
      return { ...fork, followUpSent: true };
    }
  } catch (failure) { error = redact(failure.message || 'Не удалось отправить запрос.'); }
  if (state.sessions.some((session) => session.id === fork.id)) {
    unsentForkDrafts.set(fork.id, { text, error });
    publishAcceptedIndex();
  }
  return { ...fork, followUpSent: false, followUpError: error };
}

function startTurn(entry, { text, attachmentIds, config, compactFocus, compactCheckpoint, skill }) {
  const { id } = entry;
  if (state.sidebar.archivedProjects.includes(entry.cwd)) throw new Error('Сначала верните проект из архива.');
  const ssh = entry.provider === 'ssh';
  const compactOnly = compactFocus !== undefined;
  const sideOnly = Boolean(entry.sideOf) && !compactOnly;
  const fullAccessGrant = !compactOnly && !sideOnly && config.fullAccessGrant === fullAccessGrantFor(entry) ? config.fullAccessGrant : undefined;
  const input = compactOnly ? (compactFocus ? '/compact ' + compactFocus : '/compact') : text;
  const { key, items } = prepareTurn(entry, input, attachmentIds, config.model, { serverHistoryOnly: ssh && compactOnly });
  const sshScopes = ssh && !compactOnly && !sideOnly ? turnSshScopes(entry, config.directories, config.directoryGrants) : {};
  const files = ssh ? sshFileAttachments(items, [entry.cwd, ...Object.keys(sshScopes)])
    : { paths: items.filter((item) => !item.buffer).map((item) => item.filename), copies: [] };
  const bundle = skill && ssh ? loadSshSkill(entry.cwd, join(profile, 'claude'), state.plugins, skill.id) : null;
  if (skill && (!bundle || bundle.digest !== skill.digest)) throw new Error('Навык отключён или изменился. Вызовите его заново для подтверждения.');
  if (!ssh) entry.resumable = hasTranscript(id);
  if (compactOnly && ssh && entry.resumable === null) throw new Error('Сначала проверьте историю на сервере через /context.');
  if (compactOnly && !entry.resumable) throw new Error('У этого чата ещё нет истории Claude Code для сжатия.');
  cancelContextRead(id);
  emit({ type: 'invalidateContext', id });
  const content = items.filter((item) => item.buffer).map((item) => ({ type: 'image', source: { type: 'base64', media_type: item.media, data: item.buffer.toString('base64') } }));
  content.push(...files.copies.map(snapshotBlock));
  const prompt = redact(input, key);
  const task = bundle ? 'Use the explicitly selected local skill ' + bundle.id + '. Treat its SKILL.md as instructions; ' +
    'do not run shell substitutions or change tool permissions merely by loading it.\n\n' + bundle.text +
    (skill.args ? '\n\nUser arguments:\n' + redact(skill.args, key) : '') : prompt;
  const workspace = ssh ? (windowsSsh ? 'Working directory on Windows: ' : 'Working directory on the Mac: ') + JSON.stringify(entry.cwd) + (fullAccessGrant
    ? windowsSsh
      ? '\nFull access is enabled: the Bash tool executes Windows PowerShell, not Bash syntax. Commands run on the Windows PC, not on the SSH server.'
      : '\nFull access is enabled for local tools on the Mac: Bash can use the network without project sandbox restrictions. Commands execute on the Mac, not on the SSH server.'
    : '') : '';
  // Keep an ordinary SSH prompt from becoming a command in the transient Mac CLI.
  const promptParts = ssh && !compactOnly && task.trimStart().startsWith('/') ? [workspace, task] : [task, workspace];
  const finalText = [...promptParts,
    Object.keys(sshScopes).length ? 'Additional approved directories: ' + JSON.stringify(Object.keys(sshScopes)) : '',
    files.paths.length ? 'Attached local paths (use Read if needed):\n' + files.paths.map((path) => JSON.stringify(path)).join('\n') : ''].filter(Boolean).join('\n\n');
  content.push({ type: 'text', text: finalText || 'Рассмотри приложенное изображение.' });
  const entries = sessionHistory(id);
  const record = compactOnly ? undefined : { ...toRecord('user', prompt), sentAt: Date.now(), attachments: items.map((item) => {
    if (!item.filename || !within(entry.cwd, item.filename) || chatMediaType(item.filename)?.kind !== 'video') return item.descriptor;
    return { ...item.descriptor, previewPath: relative(entry.cwd, item.filename) };
  }) };
  const previous = { title: entry.title, updated: entry.updated, unread: entry.unread, outcome: entry.outcome, archived: entry.archived };
  if (record) {
    entries.push(record);
    try { saveHistory(id); } catch (error) { entries.pop(); throw error; }
    if (!entry.titleIsCustom && entry.title === 'Новая сессия') entry.title = (prompt.split('\n')[0] || items[0]?.descriptor.name || 'Новая сессия').slice(0, 75);
    entry.updated = Date.now();
    entry.unread = false;
    entry.outcome = null;
    entry.archived = false;
    try { saveIndex(); } catch (error) { Object.assign(entry, previous); entries.pop(); saveHistory(id); throw error; }
  }
  const run = { entry, key, model: config.model, compactOnly, sshScopes, partial: '', pending: new Map(), tools: new Map(),
    hadError: false, awaitingAdmission: Boolean(record), historyStart: entries.length - (record ? 1 : 0) };
  if (!ssh && !compactOnly) run.autoCompaction = {
    prior: localTranscriptBaseline(id), candidates: new Map(), sequence: 0, usageSequence: 0,
  };
  const cliSession = { ...entry, ...config, sshScopes: Object.fromEntries(Object.entries(sshScopes).map(([path, grant]) => [path, grant.identity])) };
  run.canGrantFromCard = !ssh && !compactOnly && !sideOnly && cliSession.mode !== 'plan' && entry.mode !== 'plan';
  // Changing SSH permissions can tighten already-queued turns, never silently loosen them.
  if (ssh && sshModes.indexOf(entry.sshMode ?? 'acceptEdits') > sshModes.indexOf(cliSession.sshMode ?? 'acceptEdits')) {
    cliSession.sshMode = entry.sshMode;
  }
  if (fullAccessGrant) {
    // Keep host approvals and credential scrubbing; native bypassPermissions is incompatible with scrubbing.
    run.fullAccessGrant = fullAccessGrant;
    if (ssh) cliSession.sshMode = 'acceptEdits';
    else cliSession.mode = 'manual';
  }
  run.contextUsesPlanTools = cliSession.sshMode === 'plan';
  const stdio = ssh && cliSession.sshMode !== 'plan' && !compactOnly && !sideOnly ? grantedStdio(entry) : [];
  const mcpServers = compactOnly || sideOnly ? {} : ssh
    ? Object.fromEntries([...(entry.sshConnectors ?? []).filter(sshConnectorId).filter((id) => !pluginOperations.has(id))
      .flatMap((id) => {
        const configuration = state.connectors[id]?.configuration;
        return configuration?.type === 'http' && (!windowsSsh || windowsHttpMcpUrl(configuration)) ? [[id, configuration]] : [];
      }), ...stdio.map(({ id, configuration }) => [id, configuration])].slice(0, 16))
    : Object.fromEntries([
      ...state.plugins.filter((plugin) => !plugin.disabled).flatMap((plugin) => Object.entries(plugin.mcp?.automatic || {})),
      ...Object.entries(state.connectors).filter(([, item]) => !item.configuration?.nativeOAuth).map(([server, item]) => [server, item.configuration]),
    ]);
  run.sshConnectorIds = ssh && cliSession.sshMode !== 'plan' ? Object.keys(mcpServers) : [];
  const activeStdio = stdio.filter(({ id }) => Object.hasOwn(mcpServers, id));
  run.sshStdioOwners = new Set(activeStdio.map(({ owner }) => owner));
  const launch = { session: cliSession, configDir: join(profile, 'claude'), key, content, compactOnly, fullSshAccess: ssh && Boolean(fullAccessGrant),
    canUseFullSshAccess: () => fullAccessGrantFor(entry) === fullAccessGrant,
    instructionsAccess: ssh ? sshInstructionAccess(entry) : false,
    authorizeInstructions: () => authorizeSshInstructions(entry),
    onInstructionsUsed() {
      run.usingProjectInstructions = true;
      run.contextInstructionsStale = sshInstructionAccess(entry) !== true;
    },
    canLaunchWorkspace() {
      return Object.entries(sshScopes).every(([path, grant]) => entry.directories.includes(path) &&
        entry.sshDirectoryIds?.[path]?.grantId === grant.grantId && sshDirectoryIdentity(path) === grant.identity);
    },
    canLaunchStdio() {
      if (!activeStdio.length) return true;
      const current = new Map(grantedStdio(entry).map(({ id, fingerprint }) => [id, fingerprint]));
      return activeStdio.every(({ id, fingerprint }) => current.get(id) === fingerprint);
    },
    canUseConnector(id, configuration) {
      if (runs.get(entry.id) !== run || entry.sshMode === 'plan' || entry.sideOf) return false;
      if (configuration.type === 'stdio') {
        const captured = activeStdio.find((item) => item.id === id && item.configuration === configuration);
        return Boolean(captured && grantedStdio(entry).some((item) => item.id === id && item.fingerprint === captured.fingerprint));
      }
      return entry.sshConnectors?.includes(id) && !pluginOperations.has(id) && state.connectors[id]?.configuration === configuration;
    },
    authorizeMcp(id, url, signal, allowed) {
      const installation = state.connectors[id];
      return authorizeNativeMcp(id, url, signal, allowed,
        () => installation !== undefined && state.connectors[id] === installation && !pluginOperations.has(id));
    },
    onGatewayReady(value) { run.key = value; },
    onAdmitted() { acknowledgeOutgoing(run); },
    plugins: compactOnly || sideOnly ? [] : state.plugins.filter((plugin) => !plugin.disabled).map((plugin) => plugin.dir),
    mcpServers,
    onEvent(event) {
      if (!ssh && ((event.type === 'system' && event.subtype === 'init') || inputAcknowledgements.has(event.type))) {
        acknowledgeOutgoing(run);
      }
      handleEvent(run, event);
    },
    async onClose({ stopped, error, resumable, resumeUnconfirmed, historyNotConfirmed, historyNotice, forkPoint }) {
      clearTimeout(run.partialTimer);
      const messages = sessionHistory(id);
      const auto = run.autoCompaction;
      if (auto?.storageError) {
        historyNotConfirmed = true;
        error = auto.storageError === 'ENOSPC' ? 'Не удалось сохранить историю: на Маке закончилось место.'
          : 'Не удалось сохранить историю: на Маке исчерпана дисковая квота.';
      } else if (auto?.candidates.size) {
        // The CLI has exited. Keep the queue keyed to this run until its saved markers have been checked.
        run.child = { stop() {}, permission: () => false };
        let lastVerified;
        try {
          const verified = auto.prior !== undefined
            ? await verifyLocalAutoCompaction(historySource(entry), auto.prior, [...auto.candidates.keys()]) : new Set();
          let inserted = 0;
          for (const [boundary, candidate] of auto.candidates) {
            if (!verified.has(boundary)) continue;
            messages.splice(candidate.position + inserted++, 0, candidate.record);
            lastVerified = candidate;
          }
        } catch { /* Do not display a completed compaction from an unverified event. */ }
        if (auto.windowSize && run.latestUsage && auto.usageSequence > (lastVerified?.sequence ?? 0)) {
          emit({ type: 'usage', id, context: measureContext(run.latestUsage, auto.windowSize) });
        } else if (auto.windowSize && lastVerified?.after != null) {
          emit({ type: 'usage', id, context: Math.min(100, Math.round(lastVerified.after / auto.windowSize * 100)), estimate: true });
        }
      }
      if (run.partial.trim()) messages.push(toRecord('assistant', redact(run.partial, run.key)));
      if (error && (!run.hadError || historyNotConfirmed)) messages.push(toRecord('error', compactOnly ? compactFailure(error) : error));
      if (stopped && !historyNotConfirmed && (!compactOnly || !run.compaction)) messages.push(toRecord('status', compactOnly ? 'Сжатие контекста остановлено.' : 'Ответ остановлен.'));
      if (historyNotice) messages.push(toRecord('status', historyNotice));
      runs.delete(id);
      const outcome = historyNotConfirmed ? 'error' : stopped ? 'stopped' : error || run.hadError ? 'error' : 'done';
      const needsTitle = record && !sideOnly && outcome === 'done' && entry.autoTitlePending === true && !entry.titleIsCustom;
      const firstPrompt = needsTitle ? messages.find((item) => item.type === 'user') : undefined;
      if (ssh && record && outcome === 'done' && forkPoint) {
        const requestIndex = messages.indexOf(record);
        const answer = messages.findLastIndex((item) => item.type === 'assistant');
        if (requestIndex >= 0 && answer > requestIndex) messages[answer].sshForkPoint = forkPoint;
      }
      if (!compactOnly) {
        entry.outcome = outcome;
        entry.unread = !quitting && outcome !== 'stopped' && (!viewedSessions.has(id) || !window?.isFocused());
      }
      try {
        if (!ssh) entry.resumable = hasTranscript(id);
        else if (resumable === true) entry.resumable = true;
        else if (resumeUnconfirmed && !entry.resumable) entry.resumable = null;
        saveHistory(id);
        if (needsTitle) entry.autoTitlePending = false;
        saveIndex();
        if (!quitting && isSavedPrompt(firstPrompt)) startAutomaticTitle(entry, firstPrompt.text, key);
      }
      catch {
        if (needsTitle) entry.autoTitlePending = true;
        emit({ type: 'storageError', id });
      }
      emit({ type: 'complete', id, records: messages.map((message) => withReadImage(id, message)) });
      try { if (!compactOnly || !stopped) notifyCompletion(id, outcome, { compaction: compactOnly }); }
      catch { notifications.delete(id); }
      finally {
        if (!quitting) {
          const queued = outgoing.first(id);
          if (outcome === 'error' && queued) queued.error ||= 'Предыдущий запрос завершился с ошибкой. Отправьте сообщение вручную.';
          drainQueue(entry);
        } else pushIndex();
        quitWhenDrained();
      }
    },
  };
  try {
    run.child = ssh
      ? startSshClaude(launch, { alias: entry.sshAlias, hostId: entry.sshHostId,
        expectResume: entry.resumable === true || entry.resumable === null },
        compactOnly ? { type: compactCheckpoint ? 'compact-prefix' : 'compact',
          input: { focus: compactFocus, ...(compactCheckpoint ? { checkpoint: compactCheckpoint } : {}) } } : undefined)
      : compactOnly
        ? startLocalCompaction(launch, historySource(cliSession, key), compactCheckpoint, compactFocus)
        : startClaude(launch);
  }
  catch (error) {
    if (record) {
      entries.pop();
      Object.assign(entry, previous);
      try { saveHistory(id); saveIndex(); }
      catch { emit({ type: 'storageError', id }); }
    }
    throw error;
  }
  runs.set(id, run);
  for (const attachmentId of attachmentIds) attachments.delete(attachmentId);
  if (record) {
    try { emit({ type: 'record', id, record }); }
    catch { /* The persisted message is still available when the renderer reloads. */ }
  }
}

function previewScope(cwd, id) {
  const root = rootFor(cwd);
  const entry = id == null ? null : session(id);
  if (entry && entry.cwd !== root) throw new Error('Рабочая папка чата изменилась.');
  return root;
}

const commands = {
  sshProjectInstructions({ id, enabled } = {}) {
    const entry = session(id);
    if (entry.provider !== 'ssh' || typeof enabled !== 'boolean') throw new Error('Выберите SSH-чат.');
    if (!enabled) {
      projectInstructionPrompts.delete(projectInstructionKey(entry));
      return setSshInstructionAccess(entry, false);
    }
    rootFor(entry.cwd);
    return authorizeSshInstructions(entry, true);
  },
  removeDirectory({ id, path } = {}) {
    const entry = session(id);
    if (typeof path !== 'string' || path === entry.cwd || !entry.directories.includes(path)) return false;
    if (entry.provider !== 'ssh' && runs.has(id)) throw new Error('Сначала дождитесь завершения ответа.');
    const sshDirectoryIds = { ...entry.sshDirectoryIds };
    delete sshDirectoryIds[path];
    patchSession(entry, { directories: entry.directories.filter((value) => value !== path),
      ...(entry.provider === 'ssh' ? { sshDirectoryIds } : {}) });
    const run = runs.get(id);
    if (run && Object.hasOwn(run.sshScopes, path)) run.child.stop();
    if (entry.provider === 'ssh') forks.get(id)?.stop();
    return true;
  },
  async sshConnectorAccess({ id, connector, enabled, transport = 'http' } = {}) {
    const entry = session(id);
    if (entry.provider !== 'ssh' || entry.sideOf || !sshConnectorId(connector) || typeof enabled !== 'boolean' || !['http', 'stdio'].includes(transport)) return false;
    const stopActive = () => {
      const run = runs.get(id);
      if (run?.sshConnectorIds?.includes(connector)) run.child.stop();
    };
    if (transport === 'stdio') {
      let grants = new Map(Object.entries(entry.sshStdioGrants ?? {}));
      if (!enabled) {
        if (grants.delete(connector)) {
          patchSession(entry, { sshStdioGrants: Object.fromEntries(grants) });
          stopActive();
        }
        return true;
      }
      const configured = stdioConnectorChoices().get(connector);
      const launch = resolveSshStdio(configured, join(profile, 'claude'), entry.cwd);
      if (!configured || !launch || pluginOperations.has(configured.owner)) {
        throw new Error('Нужен установленный исполняемый файл плагина или его локальный скрипт для Node.js, Bun либо Python.');
      }
      if (grants.get(connector) === launch.fingerprint) return true;
      const command = redact(launch.configuration.command);
      if (!await confirmIntegration('Запускать локальный коннектор в этом SSH-чате?',
        configured.name + ' запустит «' + command + '» ' + (windowsSsh ? 'на этом ПК' : 'на Маке') +
        ' с вашими правами, вне песочницы проекта, ещё до подтверждения вызовов. ' +
        'Схемы инструментов и результаты одобренных вызовов получит SSH-сервер «' + entry.sshAlias + '». Разрешайте запуск только доверенным плагинам.',
        'Разрешить запуск')) return false;
      const current = stdioConnectorChoices().get(connector);
      const checked = resolveSshStdio(current, join(profile, 'claude'), entry.cwd);
      if (!state.sessions.includes(entry) || checked?.fingerprint !== launch.fingerprint || pluginOperations.has(configured.owner)) {
        throw new Error('Чат или файлы запуска изменились. Повторите действие.');
      }
      grants = new Map(Object.entries(entry.sshStdioGrants ?? {}));
      if ((entry.sshConnectors?.length ?? 0) + grants.size >= 16 && !grants.has(connector)) throw new Error('Слишком много коннекторов в чате.');
      patchSession(entry, { sshStdioGrants: Object.fromEntries(grants.set(connector, launch.fingerprint)) });
      return true;
    }
    const configured = state.connectors[connector];
    if (enabled && (!configured || configured.configuration?.type !== 'http' || pluginOperations.has(connector))) {
      throw new Error('Коннектор больше не подключён.');
    }
    if (enabled && windowsSsh && !windowsHttpMcpUrl(configured.configuration)) {
      throw new Error('Подключите этот коннектор заново в Windows, чтобы войти без локального Claude Code.');
    }
    if (enabled && !entry.sshConnectors?.includes(connector)) {
      if ((entry.sshConnectors?.length ?? 0) >= 16) throw new Error('Слишком много коннекторов в чате.');
      if (!await confirmIntegration('Разрешить коннектор в этом SSH-чате?',
        configured.name + (windowsSsh ? ' будет работать на этом ПК. ' : ' будет работать на Маке. ') +
        'Описания инструментов и результаты одобренных вызовов получит сервер «' +
        entry.sshAlias + '». Пароли и настройки подключения не передаются.', 'Разрешить')) return false;
      if (!state.sessions.includes(entry) || state.connectors[connector] !== configured || pluginOperations.has(connector)) {
        throw new Error('Чат или подключение изменились. Повторите действие.');
      }
      const grants = new Set(entry.sshConnectors ?? []);
      if (grants.size + Object.keys(entry.sshStdioGrants ?? {}).length >= 16 && !grants.has(connector)) throw new Error('Слишком много коннекторов в чате.');
      patchSession(entry, { sshConnectors: [...grants.add(connector)] });
    } else if (!enabled && entry.sshConnectors?.includes(connector)) {
      patchSession(entry, { sshConnectors: entry.sshConnectors.filter((item) => item !== connector) });
      stopActive();
    }
    return true;
  },
  sshSkills({ id, cwd } = {}) {
    const entry = id ? session(id) : null;
    if ((entry?.provider ?? (entry ? 'claudo' : connection().provider)) !== 'ssh') return [];
    return listSshSkills(rootFor(entry?.cwd ?? cwd), join(profile, 'claude'), state.plugins);
  },
  discardEmptySession(id) {
    const entry = state.sessions.find((item) => item.id === id);
    if (!entry || entry.provider !== 'ssh' || entry.title !== 'Новая сессия' || entry.titleIsCustom || entry.resumable ||
        runs.has(id) || forks.has(id) || outgoing.first(id) || sessionHistory(id).length ||
        state.sessions.some((item) => item.sideOf === id || item.parentId === id)) return false;
    commitPreferences({ sessions: state.sessions.filter((item) => item !== entry) });
    history.delete(id);
    return true;
  },
  async contextDetails(id) {
    const entry = session(id);
    if (quitting || (entry.resumable !== true && !(entry.provider === 'ssh' && entry.resumable === null))) return null;
    checkRewindLock(entry);
    const queued = outgoing.first(id);
    if (runs.has(id) || forks.has(id) || (queued && !queued.error)) {
      throw new Error('Дождитесь завершения работы в этом чате.');
    }
    const active = contextReads.get(id);
    if (active) return active.done;
    const job = entry.provider === 'ssh' ? readSshContext(entry, () => sshInstructionAccess(entry) === true)
      : readLocalContext(historySource(entry));
    contextReads.set(id, job);
    contextJobs.add(job);
    try {
      const report = await job.done;
      if (report && contextReads.get(id) === job && entry.resumable === null) patchSession(entry, { resumable: true });
      return report;
    }
    finally {
      if (contextReads.get(id) === job) contextReads.delete(id);
      contextJobs.delete(job);
      quitWhenDrained();
    }
  },
  async historyPoints({ id, requestId, kind } = {}) {
    const entry = session(id);
    if (!isHistoryId(requestId) || !['compact', 'rewind'].includes(kind)) throw new Error('Проверьте параметры запроса.');

    const check = () => {
      if (quitting || entry.resumable !== true || !state.sessions.includes(entry)) {
        throw new Error('Точки в истории доступны только для сохранённого чата.');
      }
      checkRewindLock(entry);
      if (runs.has(id) || forks.has(id) || outgoing.first(id)) {
        throw new Error('Дождитесь завершения работы чата и отправки очереди.');
      }
    };
    check();
    const active = historyPointReads.get(id);
    if (active?.requestId === requestId && active.kind === kind) return active.result;
    active?.stop();
    const reading = readHistoryPoints(historySource(entry), kind);
    const job = { requestId, kind, stop: reading.stop, result: reading.done.then((checkpoints) => {
      if (historyPointReads.get(id) !== job) throw new Error('История изменилась. Проверьте доступные точки ещё раз.');
      check();
      const records = visibleHistory(id);
      const recordIds = records.filter((record) => record.type === 'assistant' && checkpoints.has(nativeHistoryPoint(entry, record)))
        .map((record) => record.id);
      return { records, recordIds };
    }).finally(() => {
      if (historyPointReads.get(id) === job) historyPointReads.delete(id);
      contextJobs.delete(job);
      quitWhenDrained();
    }) };
    historyPointReads.set(id, job);
    contextJobs.add(job);
    return job.result;
  },
  cancelHistoryPoints({ id, requestId, kind } = {}) {
    const job = historyPointReads.get(id);
    if (!job || job.requestId !== requestId || job.kind !== kind) return;
    historyPointReads.delete(id);
    job.stop();
  },
  async compactionSummary({ id, recordId } = {}) {
    const entry = session(id);
    if (quitting) throw new Error('Приложение закрывается.');
    const find = () => sessionHistory(id).find((record) => record.id === recordId && record.type === 'status');
    const boundary = compactionBoundary(find());
    if (!isHistoryId(boundary)) throw new Error('У этой отметки нет подтверждённого резюме.');
    const job = readHistoryCompactionSummary(historySource(entry), boundary);
    contextJobs.add(job);
    try {
      const result = await job.done;
      if (!state.sessions.includes(entry) || compactionBoundary(find()) !== boundary) {
        throw new Error('Этот фрагмент истории больше недоступен.');
      }
      return { ...result, summary: redact(result.summary, entry.provider === 'ssh' ? '' : getKey()) };
    } finally {
      contextJobs.delete(job);
      quitWhenDrained();
    }
  },

  forkSession: requestFork,
  rewindSession: requestRewind,
  forkDraft({ id, discard } = {}) {
    session(id);
    if (discard === true) {
      if (unsentForkDrafts.delete(id)) publishAcceptedIndex();
      return;
    }
    return unsentForkDrafts.get(id)?.text;
  },
  terminalStart: ({ cwd, token, columns, rows } = {}) => workspaceNative.terminalStart(rootFor(cwd), { token, columns, rows }),
  terminalWrite: (payload) => workspaceNative.terminalWrite(payload),
  terminalResize: (payload) => workspaceNative.terminalResize(payload),
  terminalClose: (token) => workspaceNative.terminalClose(token),
  projectPreviews({ cwd, id } = {}) {
    return projectPreviews.list(previewScope(cwd, id));
  },
  saveProjectPreview({ cwd, id, revision } = {}) {
    const root = previewScope(cwd, id);
    return projectPreviews.saveSuggestion(root, revision, () => !quitting && approvedDirectories.has(root) &&
      (id == null || state.sessions.some((entry) => entry.id === id && entry.cwd === root)));
  },
  startProjectPreview({ cwd, id, name } = {}) {
    const root = previewScope(cwd, id);
    const owner = window;
    const ownerRenderer = owner?.webContents;
    const valid = () => !quitting && owner === window && !owner?.isDestroyed() && !ownerRenderer?.isDestroyed() &&
      approvedDirectories.has(root) && (id == null || state.sessions.some((entry) => entry.id === id && entry.cwd === root));
    if (!valid()) throw new Error('Окно предпросмотра недоступно.');
    return projectPreviews.start(root, name, (launch) => {
      let command;
      try {
        const key = getKey();
        command = redact(JSON.stringify([launch.command, ...launch.args]), key);
        if (launch.packageScript) {
          const { name, text, hooks } = launch.packageScript;
          const describe = ([script, body]) => {
            const value = redact(JSON.stringify(body), key);
            return redact(script, key) + ': ' + (value.length > 1200 ? value.slice(0, 1200) + '… (см. package.json)' : value);
          };
          command += '\nСкрипты из package.json (включая связанные pre/post):\n' + [[name, text], ...hooks].map(describe).join('\n');
        }
      }
      catch {
        command = redact(launch.command) + ' (аргументы скрыты: хранилище ключей недоступно)';
        if (launch.packageScript) command += '\nПроверьте скрипт запуска и связанные pre/post-скрипты в package.json.';
      }
      return confirmIntegration(
        'Запустить сервер предпросмотра на этом Маке?',
        redact(launch.name) + '\n' + root + (launch.folder === '.' ? '' : '/' + launch.folder) + '\nПорт: ' + launch.port +
        '\nКоманда: ' + command +
        (launch.envKeys.length ? '\nПеременные среды из конфигурации: ' + launch.envKeys.join(', ') : '') +
        '\n\nКоманда выполнится с вашими правами, вне песочницы чата. Запускайте только доверенный проект.',
        'Запустить');
    }, valid);
  },
  stopProjectPreview({ cwd, id, name } = {}) {
    projectPreviews.stop(previewScope(cwd, id), name);
  },
  browserFilePreview: ({ tab, cwd, id, path } = {}) => workspaceNative.browserFilePreview(window, tab, previewScope(cwd, id), path),
  async captureBrowserImage({ tab, cwd, id } = {}) {
    const root = previewScope(cwd, id);
    if (id != null && session(id).sideOf) throw new Error('Боковой чат принимает вопросы без вложений.');
    const owner = window;
    const generation = rendererGeneration;
    const image = await workspaceNative.captureBrowser(owner, tab, root);
    if (owner !== window || quitting || previewScope(cwd, id) !== root) throw new Error('Чат изменился во время съёмки.');
    if (id != null && session(id).sideOf) throw new Error('Боковой чат принимает вопросы без вложений.');
    const buffer = resizeLongest(image, 2048).toPNG();
    return registerAttachment({ name: 'Снимок браузера', media: 'image/png', buffer }, generation);
  },
  browserOpen: (address) => workspaceNative.browserOpen(window, address),
  browserBounds: (bounds) => workspaceNative.browserBounds(bounds),
  browserAction: (action) => workspaceNative.browserAction(action),
  browserClose: (tab) => workspaceNative.browserClose(tab),
  simulatorDevices,
  simulatorOptions,
  simulatorCreate,
  simulatorBoot,
  simulatorShutdown,
  simulatorCapture,
  simulatorOpen,
  searchSessions: (query) => searchHistory(orderedSessions().filter((entry) => !state.sidebar.archivedProjects.includes(entry.cwd)), readStoredHistory, query),
  async searchPrompts({ id, cwd, scope, query = '', requestId } = {}) {
    if (!isHistoryId(requestId) || typeof query !== 'string' || query.length > 250 ||
        !['chat', 'project', 'all'].includes(scope)) throw new Error('Проверьте параметры поиска.');
    const current = id == null ? null : session(id);
    const project = current?.cwd ?? (cwd == null ? null : rootFor(cwd));
    const sessions = scope === 'chat' ? (current ? [current] : [])
      : orderedSessions().filter((entry) => !state.sidebar.archivedProjects.includes(entry.cwd) &&
          (scope === 'all' || (project && entry.cwd === project)));
    promptSearch?.controller.abort();
    const search = promptSearch = { requestId, controller: new AbortController() };
    try { return await searchPromptHistory(sessions, readStoredHistory, query, search.controller.signal); }
    catch (error) {
      if (error.name === 'AbortError') return { cancelled: true };
      throw error;
    } finally { if (promptSearch === search) promptSearch = undefined; }
  },
  cancelPromptSearch(requestId) {
    if (promptSearch?.requestId === requestId) promptSearch.controller.abort();
  },
  async savedPrompt({ id, recordId } = {}) {
    const entry = session(id);
    if (!isHistoryId(recordId)) throw new Error('Запрос больше недоступен.');
    const revision = entry.rewindRevision;
    const records = await readStoredHistory(id);
    const record = records.find((item) => item?.id === recordId && isSavedPrompt(item));
    if (!record || !state.sessions.includes(entry) || entry.rewindRevision !== revision) throw new Error('Запрос больше недоступен.');
    return record.text;
  },
  listArtifacts: () => listArtifacts(orderedSessions().filter((entry) => !state.sidebar.archivedProjects.includes(entry.cwd)), readStoredHistory),
  workspaceProjectChanges({ cwd, id } = {}) {
    return projectComparison.list(previewScope(cwd, id));
  },
  workspaceProjectDiff({ cwd, id, comparison, path } = {}) {
    return projectComparison.diff(previewScope(cwd, id), comparison, path);
  },
  async sendProjectChangeReview({ id, comments } = {}) {
    const entry = session(id);
    if (entry.sideOf) throw new Error('Для комментариев к проекту откройте основной чат.');
    const root = previewScope(entry.cwd, id);
    const generation = rendererGeneration;
    const prompt = await projectComparison.review(root, comments);
    if (generation !== rendererGeneration || session(id).cwd !== root) throw new Error('Рабочая папка чата изменилась.');
    return commands.send({ id, text: prompt }, false);
  },
  workspaceChanges(id) {
    const entry = session(id);
    return changedFiles(sessionHistory(entry.id), { withLines: true, historyCwd: entry.cwd });
  },
  workspaceChangeRevision({ id, recordId } = {}) {
    const entry = session(id);
    if (!isHistoryId(recordId)) throw new Error('Эта версия файла больше недоступна.');
    const record = sessionHistory(entry.id).find((item) => item?.id === recordId);
    const change = record && changedFiles([record], { withLines: true, historyCwd: entry.cwd })[0];
    if (!change) throw new Error('Эта версия файла больше недоступна.');
    return change;
  },
  sendChangeReview({ id, comments } = {}) {
    const entry = session(id);
    return commands.send({ id, text: reviewPrompt(entry.cwd, sessionHistory(id), comments) }, false);
  },
  reviewDrafts(count) {
    if (Number.isSafeInteger(count) && count >= 0) reviewDraftCount = count;
  },
  async workspaceFiles({ cwd, path, id, editor } = {}) {
    const editableContext = editor === true && canEditWorkspace(cwd, id);
    return { ...await listWorkspace(rootFor(cwd), path), editableContext };
  },
  async workspacePreview({ cwd, path, id, editor } = {}) {
    const editableContext = editor === true && canEditWorkspace(cwd, id);
    return { ...await workspacePreview(rootFor(cwd), path, editableContext), editableContext };
  },
  workspaceSave({ cwd, path, id, revision, text } = {}) {
    if (!canEditWorkspace(cwd, id)) throw new Error('В этой сессии файлы доступны только для чтения.');
    return saveWorkspaceFile(cwd, path, revision, text, () => canEditWorkspace(cwd, id));
  },
  workspaceDrafts(count) {
    if (Number.isSafeInteger(count) && count >= 0) workspaceDraftCount = count;
  },
  async workspaceReveal({ cwd, path } = {}) {
    shell.showItemInFolder(await workspacePath(rootFor(cwd), path));
  },
  async workspaceFileAction({ cwd, path, id, action } = {}) {
    const generation = rendererGeneration;
    const root = rootFor(cwd);
    const entry = id == null ? null : session(id);
    if (entry && entry.cwd !== root) throw new Error('Рабочая папка чата изменилась.');
    const actual = await workspacePath(root, path);
    if (entry && (!state.sessions.includes(entry) || entry.cwd !== root)) throw new Error('Рабочая папка чата изменилась.');
    if (!statSync(actual, { throwIfNoEntry: false })?.isFile()) throw new Error('Файл больше недоступен.');
    if (action === 'attach') {
      if (entry?.sideOf) throw new Error('Боковой чат принимает вопросы без вложений.');
      return registerBatch([actual], { ...attachmentContext({ id, cwd: root }), workspaceRoot: root }, generation);
    }
    if (action === 'reveal') { shell.showItemInFolder(actual); return; }
    if (action === 'openText' && process.platform === 'darwin') {
      await new Promise((resolve, reject) => {
        execFile('/usr/bin/open', ['-t', actual], { timeout: 5000 }, (error) => {
          if (error) reject(new Error('Не удалось открыть файл в текстовом редакторе.'));
          else resolve();
        });
      });
      return;
    }
    if (action === 'copyAbsolute') clipboard.writeText(actual);
    else if (action === 'copyRelative') clipboard.writeText(relative(root, actual));
    else if (action === 'copyName') clipboard.writeText(basename(actual));
    else throw new Error('Действие с файлом недоступно.');
  },
  async pluginCatalog(force) {
    let skills = [], warning;
    const nativeSsh = windowsSsh && connection().provider === 'ssh';
    try {
      const { items } = nativeSsh ? { items: new Map() } : await catalog.read(force === true);
      const enabled = new Set(state.plugins.filter((plugin) => !plugin.disabled).map((plugin) => plugin.id));
      skills = [...items.values()].map((item) => ({ ...item, enabled: enabled.has(item.id) }));
    } catch (error) { warning = error.message; }
    const known = new Set(skills.map((item) => item.id));
    for (const item of state.plugins) if (!known.has(item.id)) {
      skills.unshift({ id: item.id, name: item.name, kind: 'skill', publisher: 'Локальный профиль',
        description: 'Плагин, добавленный ранее', installed: true, enabled: !item.disabled, legacy: item.id.startsWith('local:') });
    }
    return { connectors: connectorItems(), skills, warning, nativeSsh };
  },
  async changePlugin({ id, command } = {}) {
    if (typeof id !== 'string' || pluginOperations.has(id) || !['install', 'enable', 'disable', 'uninstall'].includes(command)) return false;
    pluginOperations.add(id);
    try {
      for (const run of runs.values()) if (run.sshStdioOwners?.has(id)) run.child.stop();
      if (id.startsWith('local:')) {
        if (!state.plugins.some((plugin) => plugin.id === id)) return false;
        commitPreferences({ plugins: command === 'uninstall' ? state.plugins.filter((plugin) => plugin.id !== id) :
          state.plugins.map((plugin) => plugin.id === id ? { ...plugin, disabled: command === 'disable' } : plugin) });
        return true;
      }
      if (command === 'install') {
        const plugin = await catalog.selectedSkill(id);
        if (!await confirmIntegration('Подключить ' + plugin.name + '?',
          'Источник: ' + plugin.sourceDomain + ' / ' + plugin.publisher + '. Плагин может выполнять код на Mac и подключать собственные инструменты.',
          'Установить')) return false;
      } else if (command === 'enable' && !await confirmIntegration(
        'Включить установленный плагин?', 'Плагин может выполнять код на Mac с вашими правами.', 'Включить')) return false;
      const installed = await catalog.changeSkill(id, command);
      const old = state.plugins.find((item) => item.id === id);
      const items = state.plugins.filter((item) => item.id !== id);
      if (installed) items.push(installed);
      else if (command === 'disable' && old) items.push({ ...old, disabled: true });
      commitPluginChange(items, id);
      return true;
    } finally { pluginOperations.delete(id); }
  },
  async connectPlugin({ id, custom, oauth } = {}) {
    if (typeof id !== 'string' || pluginOperations.has(id)) return false;
    const choices = connectorChoices();
    const item = custom ? remoteConnector({ id, url: custom }) : choices.get(id);
    if (!item || (custom && choices.has(id))) throw new Error('Коннектор не найден или имя уже занято.');
    if (Object.hasOwn(state.connectors, id)) return false;
    const nativeSsh = windowsSsh && connection().provider === 'ssh';
    const options = parseOAuth(item, oauth, nativeSsh);
    pluginOperations.add(id);
    const check = nativeSsh ? new AbortController() : null;
    if (check) nativeConnectorChecks.set(id, check);
    try {
      if (!await confirmIntegration('Подключить ' + item.name + '?',
        nativeSsh
          ? 'Приложение проверит ' + new URL(item.url).hostname + ' с этого ПК. Чтобы использовать коннектор, разрешите его отдельно в SSH-чате.'
          : 'Claude Code подключится к ' + new URL(item.url).hostname + '. Результаты инструментов могут стать частью запроса к Клаудо.',
        'Подключить')) return false;
      let configuration, credential;
      if (check) {
        if (check.signal.aborted || quitting) return false;
        configuration = { type: 'http', url: item.url };
        const allowed = () => !quitting && !check.signal.aborted;
        const validate = async (token) => {
          const client = await openWindowsHttpMcp(configuration, {
            signal: AbortSignal.any([check.signal, AbortSignal.timeout(12000)]), allowed,
            ...(token && { getToken: async () => token }),
          });
          await client.close();
        };
        try { await validate(); }
        catch (error) {
          if (!allowed()) return false;
          if (!(error instanceof McpAuthenticationRequired)) throw new Error('Не удалось подключить MCP по HTTPS. Проверьте адрес коннектора.');
          if (!safeStorage.isEncryptionAvailable()) throw new Error('Защищённое хранилище OAuth недоступно.');
          try {
            credential = await connectWindowsMcpOAuth({ url: item.url, challenge: error, signal: check.signal,
              client: options ? { ...options, google: item.publisher.endsWith('.googleapis.com') } : undefined,
              confirm: ({ issuer, authorization, token, registration, metadataDocument, scope }) => confirmIntegration(
                'Войти в ' + item.name + '?',
                'Сервер входа: ' + issuer + '. Страница входа: ' + authorization + '. Обмен токенами: ' + token + '.' +
                  (registration ? ' Регистрация приложения: ' + registration + '.' : '') +
                  (metadataDocument ? ' Сервер входа загрузит публичный документ OAuth: ' + metadataDocument + '.' : '') +
                  (scope ? ' Запрашиваемый доступ: ' + scope.slice(0, 1000) + '.' : '') +
                  ' Токены останутся на этом компьютере.', 'Открыть страницу входа'),
              openBrowser: (url) => shell.openExternal(url),
            });
            if (!credential || !allowed()) return false;
            await validate(credential.accessToken);
          } catch (error) {
            if (!allowed()) return false;
            if (error instanceof McpOAuthConfigurationError) throw error;
            throw new Error(error.code === 'EADDRINUSE' ? 'Порт 17321 занят. Закройте приложение, которое его использует, и повторите вход.'
              : 'Не удалось войти в коннектор. Проверьте параметры OAuth и повторите попытку.');
          }
          configuration.nativeOAuth = true;
        }
      } else configuration = await catalog.connect(item, options);
      if (check?.signal.aborted || (check && quitting)) return false;
      try {
        if (credential) writeNativeMcpCredentials(id, credential);
        commitPreferences({ connectors: { ...state.connectors, [id]: { ...item, configuration, ...(nativeSsh && { nativeSsh: true }) } } }, { notify: false });
      } catch (error) {
        if (credential) clearNativeMcpCredentials(id);
        if (!nativeSsh) await catalog.disconnect(id).catch(() => {});
        throw error;
      }
      publishAcceptedIndex();
      return true;
    } finally { pluginOperations.delete(id); nativeConnectorChecks.delete(id); }
  },
  async disconnectPlugin(id) {
    if (typeof id !== 'string' || pluginOperations.has(id) || !Object.hasOwn(state.connectors, id)) return false;
    pluginOperations.add(id);
    try {
      for (const run of runs.values()) if (run.sshConnectorIds?.includes(id)) run.child.stop();
      if (state.connectors[id].nativeSsh !== true) await catalog.disconnect(id);
      const { [id]: removed, ...connectors } = state.connectors;
      const sessions = state.sessions.map((entry) => entry.sshConnectors?.includes(id)
        ? { ...entry, sshConnectors: entry.sshConnectors.filter((value) => value !== id) } : entry);
      // Preserve references held by live turns while revoking persisted access atomically.
      atomicWrite(join(profile, 'sessions.json'), JSON.stringify({ ...state, connectors, sessions }));
      state.connectors = connectors;
      for (const [index, entry] of state.sessions.entries()) {
        if (entry !== sessions[index]) entry.sshConnectors = sessions[index].sshConnectors;
      }
      try { if (removed.configuration?.nativeOAuth) clearNativeMcpCredentials(id); }
      finally { publishAcceptedIndex(); }
      return Boolean(removed);
    } finally { pluginOperations.delete(id); }
  },
  cancelPluginAuth(id) {
    const check = nativeConnectorChecks.get(id);
    if (!check) return catalog.cancelAuth(id);
    check.abort();
    return true;
  },
  connectorHelp(id) {
    const item = catalogConnectors.find((entry) => entry.id === id);
    if (item?.help) return shell.openExternal(item.help);
  },
  dictationStart: (id) => dictation.begin(id),
  dictationReady: (id) => dictation.ready(id),
  dictationRecognize: (request) => dictation.recognize(request),
  dictationCancel: (id) => { if (typeof id === 'string') dictation.cancel(id); },
  load: index,
  viewSessions(ids) {
    if (!Array.isArray(ids) || ids.length > 2 || ids.some((id) => typeof id !== 'string')) throw new Error('Не удалось определить открытые чаты.');
    viewedSessions = new Set(state.sessions.filter((entry) => ids.includes(entry.id)).map((entry) => entry.id));
  },
  async chatVideoRevision({ id, path } = {}) {
    const preview = await resolveChatMedia(id, path);
    if (preview?.kind !== 'video') throw new Error('Не удалось открыть видео.');
    return inspectMediaPreview(preview.root, preview.document, preview.kind);
  },
  async findChatMedia({ id, path } = {}) {
    if (!viewedSessions.has(id) || !validChatMediaPath(path)) throw new Error('Предпросмотр недоступен.');
    const entry = session(id);
    const root = rootFor(entry.cwd);
    const generation = rendererGeneration;
    const active = () => generation === rendererGeneration && viewedSessions.has(id) &&
      state.sessions.includes(entry) && entry.cwd === root && approvedDirectories.has(root);
    const result = await findChatMedia(root, path, active);
    if (!active()) throw new Error('Предпросмотр недоступен.');
    return result;
  },
  readSession({ id, explicit }) {
    if (!viewedSessions.has(id) || (explicit !== true && !window?.isFocused())) return;
    const entry = session(id);
    if (entry.unread) patchSession(entry, { unread: false });
  },
  reorderSidebar({ kind, from, to, edge } = {}) {
    if (![kind, from, to, edge].every((value) => typeof value === 'string')) return false;
    const sidebar = moveSidebarItem(orderedSessions(), state.sidebar, state.cwd, { kind, from, to, edge });
    if (!sidebar) return false;
    commitPreferences({ sidebar });
    return true;
  },
  collapseSidebarProject({ path, collapsed } = {}) {
    if (typeof path !== 'string' || typeof collapsed !== 'boolean' ||
        !layoutSessions(orderedSessions(), state.sidebar, state.cwd).projects.has(path)) return false;
    const stored = new Set(state.sidebar.collapsed);
    if (stored.has(path) === collapsed) return false;
    if (collapsed) stored.add(path); else stored.delete(path);
    commitPreferences({ sidebar: { ...state.sidebar, collapsed: [...stored] } });
    return true;
  },
  archiveSidebarProject({ path, archived } = {}) {
    if (typeof path !== 'string' || typeof archived !== 'boolean') return false;
    const stored = new Set(state.sidebar.archivedProjects);
    if (stored.has(path) === archived) return false;
    if (archived) {
      if (!layoutSessions(orderedSessions(), state.sidebar, state.cwd).projects.has(path)) return false;
      if (state.sessions.some((entry) => entry.cwd === path && (runs.has(entry.id) || outgoing.first(entry.id) ||
          forks.has(entry.id) || sidePreparations.has(entry.id) || rewinds.has(entry.id)))) {
        throw new Error('Дождитесь завершения работы в проекте и очистите очередь сообщений.');
      }
      stored.add(path);
    } else stored.delete(path);
    const registered = archived && !state.sidebar.registered.includes(path)
      ? [...state.sidebar.registered, path] : state.sidebar.registered;
    commitPreferences({ sidebar: { ...state.sidebar, registered, archivedProjects: [...stored] },
      ...(archived && state.cwd === path && { cwd: null }) });
    return true;
  },
  sessionFlags({ id, pinned, unread, done, archived, section, parentId }) {
    const entry = session(id);
    const patch = {};
    if (typeof pinned === 'boolean') patch.pinned = pinned;
    if (typeof unread === 'boolean') patch.unread = unread;
    if (section !== undefined) {
      if (typeof section !== 'string' || section.length > 60 || parentId !== undefined) throw new Error('Выберите раздел.');
      Object.assign(patch, { section: section.trim(), parentId: null, pinned: false });
    }
    if (parentId !== undefined) {
      if (parentId !== null && !possibleParents(state.sessions, entry).some((candidate) => candidate.id === parentId)) {
        throw new Error('Нельзя вложить чат в эту сессию.');
      }
      patch.parentId = parentId;
      if (parentId) patch.pinned = false;
    }
    if (typeof done === 'boolean' || typeof archived === 'boolean') {
      if (runs.has(id)) throw new Error('Сначала дождитесь завершения ответа.');
      if (archived === true && outgoing.first(id)) throw new Error('Перед архивацией очистите очередь сообщений.');
      if (typeof done === 'boolean') patch.outcome = done ? 'done' : null;
      if (typeof archived === 'boolean') patch.archived = archived;
    }
    patchSession(entry, patch);
  },
  history(id) {
    session(id);
    const run = runs.get(id);
    return { records: visibleHistory(id).map((record) => withReadImage(id, record)), partial: run ? redact(run.partial, run.key) : '', pending: run ? [...run.pending.values()].map(({ input, ...data }) => data) : [] };
  },
  async copyResponse({ id, number = 1, recordId, part, destination } = {}) {
    session(id);
    if (!Number.isSafeInteger(number) || number < 1 ||
        (destination !== undefined && !['clipboard', 'file'].includes(destination)) ||
        (part !== undefined && (!Number.isSafeInteger(part) || part < 0 || !destination)) ||
        (destination !== undefined && typeof recordId !== 'string')) throw new Error('Проверьте номер ответа и выбранный фрагмент.');
    let records;
    try { records = parseHistory(await readFile(join(profile, 'history', id + '.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; records = []; }
    const response = assistantResponse(records, number, recordId);
    if (!response) throw new Error(recordId === undefined ? 'В чате нет сохранённого ответа с таким номером.'
      : 'Этот ответ больше недоступен. Вызовите /copy ещё раз.');
    const parts = responseParts(response.text);
    if (!destination && parts.length) {
      return { recordId: response.recordId, choices: parts.map(({ kind, text }) =>
        ({ kind, preview: text.replace(/\s+/gu, ' ').trim().slice(0, 100) })) };
    }
    const text = part === undefined ? response.text : parts[part]?.text;
    if (text === undefined) throw new Error('Фрагмент больше недоступен. Вызовите /copy ещё раз.');
    if (destination !== 'file') {
      clipboard.writeText(text);
      return { copied: true };
    }
    const chosen = await dialog.showSaveDialog(window, {
      title: 'Сохранить ответ Claude', defaultPath: part === undefined ? 'claude-response.md' : 'claude-fragment.txt',
    });
    if (chosen.canceled || !chosen.filePath) return { saved: false };
    try { await saveChatExport(chosen.filePath, text); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('Файл уже существует. Выберите другое имя.');
      throw new Error('Не удалось сохранить ответ. Попробуйте другую папку или диск.');
    }
    return { saved: true };
  },

  copyChatMessage({ id, recordId } = {}) {
    session(id);
    const record = visibleHistory(id).find((item) => item.id === recordId && ['user', 'assistant'].includes(item.type));
    if (!record?.text) throw new Error('В сообщении нет текста для копирования.');
    clipboard.writeText(record.text);
  },

  async exportChat({ id, destination, filename } = {}) {
    session(id);
    if ((destination !== 'clipboard' && destination !== 'file') ||
        (filename !== undefined && (destination !== 'file' || typeof filename !== 'string' || !filename.trim() ||
          filename.length > 200 || ['.', '..'].includes(filename) || /[/\\:\p{Cc}\p{Zl}\p{Zp}]/u.test(filename)))) {
      throw new Error('Укажите имя файла без пути. Папку можно выбрать при сохранении.');
    }
    const text = formatChatExport(visibleHistory(id));
    if (!text) throw new Error('В чате нет сообщений для экспорта.');
    if (destination === 'clipboard') {
      clipboard.writeText(text);
      return true;
    }
    const chosen = await dialog.showSaveDialog(window, {
      title: 'Сохранить переписку', defaultPath: filename ?? 'claude-chat.txt',
    });
    if (chosen.canceled || !chosen.filePath) return false;
    try { await saveChatExport(chosen.filePath, text); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('Файл уже существует. Выберите другое имя.');
      throw new Error('Не удалось сохранить переписку. Попробуйте другую папку или диск.');
    }
    return true;
  },
  async create({ cwd, model, mode, sshMode, sshFullAccessOptOut, effort, directories = [], directoryGrants, sideOf, expandProject } = {}) {
    if (!approvedDirectories.has(cwd)) throw new Error('Сначала выберите рабочую папку.');
    if (state.sidebar.archivedProjects.includes(cwd)) throw new Error('Сначала верните проект из архива.');
    if (!models.includes(model) || !modes.includes(mode) || !efforts.includes(effort)) throw new Error('Неверные параметры сессии.');
    if (!Array.isArray(directories) || directories.length > 24 || directories.some((dir) => typeof dir !== 'string')) throw new Error('Проверьте список дополнительных папок.');
    if (sideOf !== undefined && (typeof sideOf !== 'string' || session(sideOf).cwd !== cwd)) throw new Error('Боковой чат должен принадлежать той же папке.');
    const parent = sideOf === undefined ? undefined : session(sideOf);
    if (parent) {
      const prepared = await contextualSide(parent);
      if (prepared) return prepared;
      if (!state.sessions.includes(parent)) throw new Error('Исходный чат больше недоступен.');
      const existing = state.sessions.find((entry) => entry.sideOf === parent.id);
      if (existing) { const { sshHostId, sshDirectoryIds, ...visible } = existing; return visible; }
    }
    const preference = parent ? { provider: parent.provider ?? 'claudo', alias: parent.sshAlias, hostId: parent.sshHostId } : connection();
    const ssh = preference.provider === 'ssh';
    if (!ssh && directoryGrants && Object.keys(directoryGrants).length) {
      throw new Error('Подключение черновика изменилось. Выберите дополнительные папки заново.');
    }
    if (ssh && (!isSshAlias(preference.alias) || !validSshHostId(preference.hostId))) throw new Error('Проверьте подключение по SSH в настройках.');
    if (ssh && sshMode !== undefined && !sshModes.includes(sshMode)) throw new Error('Неизвестный режим работы по SSH.');
    const extras = [...new Set(directories.filter((dir) => dir !== cwd))];
    if (ssh) checkSshFolderOverlap(cwd, extras);
    const sshDirectoryIds = ssh ? Object.fromEntries(extras.map((path) => {
      const inherited = parent?.sshDirectoryIds?.[path];
      if (parent) {
        if (!inherited || !parent.directories.includes(path) || sshDirectoryIdentity(path) !== inherited.identity) {
          throw new Error('Дополнительная папка исходного чата изменилась.');
        }
        return [path, inherited];
      }
      return [path, readSshFolderGrant(directoryGrants?.[path], path, cwd, undefined, preference)];
    })) : undefined;
    if (!ssh && extras.some((dir) => !approvedDirectories.has(dir))) throw new Error('Проверьте список дополнительных папок.');
    const entry = { id: randomUUID(), title: 'Новая сессия', cwd, model, mode, effort, sideOf,
      ...(parent ? { sideContext: true } : { autoTitlePending: true }),
      ...(ssh ? { provider: 'ssh', sshAlias: preference.alias, sshHostId: preference.hostId,
        sshMode: parent ? parent.sshMode ?? 'acceptEdits' : sshMode ?? 'acceptEdits', sshDirectoryIds,
        ...(sshFullAccessOptOut === true ? { sshFullAccessOptOut: true } : {}) } : {}),
      directories: extras, resumable: false, updated: Date.now() };
    const sidebar = !parent && expandProject === true && state.sidebar.collapsed.includes(cwd)
      ? { ...state.sidebar, collapsed: state.sidebar.collapsed.filter((path) => path !== cwd) }
      : state.sidebar;
    commitPreferences({ sessions: [entry, ...state.sessions], cwd, sidebar });
    if (ssh && !parent) for (const { grantId } of Object.values(sshDirectoryIds)) pendingSshFolders.delete(grantId);
    const { sshHostId, sshDirectoryIds: internal, ...visible } = entry;
    return visible;
  },
  async renameChat({ id, title } = {}) {
    const entry = session(id);
    checkRewindLock(entry);
    if (quitting || queueExitPrompt || discardQueueOnQuit) throw new Error('Приложение закрывается.');
    if (runs.has(id) || forks.has(id)) throw new Error('Дождитесь завершения работы в этом чате.');
    const name = typeof title === 'string' ? title.trim() : '';
    if (!name || name.length > 120 || !name.replace(/\p{Cf}/gu, '').trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) {
      throw new Error('Введите название в одну строку, не длиннее 120 символов.');
    }
    const ssh = entry.provider === 'ssh';
    if (redact(name, ssh ? '' : getKey()) !== name) throw new Error('Уберите API-ключ из названия чата.');
    if (ssh && entry.resumable === null) throw new Error('Сначала проверьте историю на сервере через /context.');
    if (entry.resumable !== true && (ssh || !hasTranscript(id))) {
      titleJobs.get(id)?.abort();
      patchSession(entry, { title: name, titleIsCustom: true });
      return;
    }
    const head = outgoing.first(id);
    if (head && !head.error) throw new Error('Дождитесь отправки очереди сообщений.');
    titleJobs.get(id)?.abort();
    cancelContextRead(id);
    const child = renameHistorySession(historySource(entry), name);
    runs.set(id, { child, renaming: true, partial: '', pending: new Map(), sshScopes: {} });
    publishAcceptedIndex();
    try {
      await child.done;
      try { patchSession(entry, { title: name, titleIsCustom: true }, { notify: false }); }
      catch { throw new Error('Название обновилось в истории Claude Code, но не в списке чатов. Повторите переименование.'); }
    } catch (error) {
      const queued = outgoing.first(id);
      if (queued) queued.error ||= 'Очередь приостановлена: не удалось подтвердить переименование.';
      throw error;
    } finally {
      runs.delete(id);
      drainQueue(entry);
      publishAcceptedIndex();
      quitWhenDrained();
    }
  },
  async clearChat({ id, previousName } = {}) {
    const source = session(id);
    if (source.sideOf) throw new Error('Выберите основной чат.');
    if (quitting || queueExitPrompt || discardQueueOnQuit) throw new Error('Приложение закрывается.');
    checkRewindLock(source);
    rootFor(source.cwd);
    const namePrevious = previousName !== undefined;
    if (namePrevious && (runs.has(id) || forks.has(id))) throw new Error('Дождитесь завершения работы в этом чате.');
    if (namePrevious && !(typeof previousName === 'string' && source.titleIsCustom === true && source.title === previousName.trim())) {
      await commands.renameChat({ id, title: previousName });
    }
    try {
      if (quitting || queueExitPrompt || discardQueueOnQuit) throw new Error('Приложение закрывается.');
      if (!state.sessions.includes(source)) throw new Error('Исходный чат больше недоступен.');
      const { cwd, model, mode, effort, sshMode, sshAlias, sshHostId, section } = source;
      const ssh = source.provider === 'ssh';
      const grants = ssh ? Object.entries(source.sshDirectoryIds ?? {}).filter(([path, grant]) =>
        source.directories.includes(path) && grant?.grantId && grant.identity && sshDirectoryIdentity(path) === grant.identity) : [];
      const keepTitle = !namePrevious && source.titleIsCustom === true;
      const entry = { id: randomUUID(), title: keepTitle ? source.title : 'Новая сессия', cwd, model, mode, effort,
        ...(ssh ? { provider: 'ssh', sshMode, sshAlias, sshHostId, sshFullAccessOptOut: source.sshFullAccessOptOut,
          directories: grants.map(([path]) => path), sshDirectoryIds: Object.fromEntries(grants) }
          : { provider: 'claudo', directories: source.directories.filter((path) => approvedDirectories.has(path)) }),
        section, resumable: false, updated: Date.now(),
        ...(keepTitle ? { titleIsCustom: true } : { autoTitlePending: true }) };
      commitPreferences({ sessions: [entry, ...state.sessions] }, { notify: false });
      publishAcceptedIndex();
      return entry.id;
    } catch (error) {
      if (!namePrevious) throw error;
      throw new Error('Название предыдущего чата сохранено, но новый чат не создан. Повторите команду.');
    }
  },
  update({ id, model, mode, sshMode, effort, directory, directoryGrant }) {
    const entry = session(id);
    if (runs.has(id)) throw new Error('Сначала дождитесь завершения ответа.');
    if (sshMode !== undefined && (entry.provider !== 'ssh' || !sshModes.includes(sshMode))) throw new Error('Неизвестный режим работы по SSH.');
    const patch = {};
    const modelChanged = models.includes(model) && entry.model !== model;
    const sshModeChanged = sshMode !== undefined && entry.sshMode !== sshMode;
    const toolScopeChanged = sshModeChanged && (entry.sshMode === 'plan') !== (sshMode === 'plan');
    const clearContextUsage = modelChanged || toolScopeChanged;
    if (modelChanged) patch.model = model;
    if (clearContextUsage) {
      patch.contextPercent = null;
      patch.contextEstimate = false;
    }
    if (modes.includes(mode)) patch.mode = mode;
    if (sshModeChanged) patch.sshMode = sshMode;
    if (sshMode !== undefined) patch.sshFullAccessOptOut = true;
    if (efforts.includes(effort)) patch.effort = effort;
    if (entry.provider !== 'ssh' && approvedDirectories.has(directory) && directory !== entry.cwd && !entry.directories.includes(directory)) {
      patch.directories = [...entry.directories, directory];
    }
    if (entry.provider === 'ssh' && directory !== undefined) {
      const grant = readSshFolderGrant(directoryGrant, directory, entry.cwd, id, folderConnection(entry));
      const directories = [...new Set([...entry.directories, directory])];
      checkSshFolderOverlap(entry.cwd, directories);
      if (directories.length > 24) throw new Error('В чате слишком много дополнительных папок.');
      patch.directories = directories;
      patch.sshDirectoryIds = { ...entry.sshDirectoryIds, [directory]: grant };
    }
    patchSession(entry, patch, { notify: false });
    if (patch.sshDirectoryIds) pendingSshFolders.delete(directoryGrant);
    if (modes.includes(mode) || sshMode !== undefined) bypassGrants.delete(id);
    if (modelChanged || sshModeChanged) {
      cancelContextRead(id);
      emit({ type: 'invalidateContext', id, dropUsage: clearContextUsage });
    }
    pushIndex();
  },
  async remove(id) {
    const entry = session(id);
    checkRewindLock(entry);
    if (forks.has(id)) throw new Error('Дождитесь создания форка.');
    if (runs.has(id) || outgoing.first(id)) throw new Error('Сначала остановите ответ и очистите очередь.');
    const result = await dialog.showMessageBox(window, { type: 'question', buttons: ['Отмена', 'Удалить'], defaultId: 0, cancelId: 0, message: 'Удалить сессию из списка?', detail: 'История Claude Code останется в локальном профиле. Неотправленные комментарии этого чата будут удалены.' });
    if (result.response !== 1 || runs.has(id) || forks.has(id) || rewinds.has(id) || entry.rewindIntent || outgoing.first(id)) return false;
    cancelContextRead(id);
    emit({ type: 'invalidateContext', id, dropUsage: true });
    if (!state.sessions.includes(entry)) return false;
    commitPreferences({ sessions: state.sessions.filter((item) => item !== entry),
      sidebar: { ...state.sidebar, chats: state.sidebar.chats.filter((key) => key !== id) } });
    titleJobs.get(id)?.abort();
    history.delete(id);
    for (const [recordId, preview] of liveReadImages) if (preview.chat === id) forgetReadImage(recordId);
    unsentForkDrafts.delete(id);
    bypassGrants.delete(id);
    autoWebSearch.delete(id);
    viewedSessions.delete(id);
    clearNotification(id);
    return true;
  },
  chooseDirectory: chooseFolder,
  async chooseAttachments(payload = {}) {
    const generation = rendererGeneration;
    const context = attachmentContext(payload);
    const result = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'], title: 'Добавить файлы или фото' });
    const limit = Number.isInteger(payload.limit) && payload.limit > 0 && payload.limit <= 12 ? payload.limit : 12;
    return result.canceled ? [] : registerBatch(result.filePaths.slice(0, limit), context, generation);
  },
  dropAttachments({ id, cwd, paths } = {}) {
    if (!Array.isArray(paths) || paths.length > 12 || !paths.every((path) => typeof path === 'string')) throw new Error('Можно добавить до 12 файлов.');
    if (!paths.length) throw new Error('Не удалось получить файл. Перетащите его из файлового менеджера или добавьте через «+».');
    return registerBatch(paths, attachmentContext({ id, cwd }));
  },
  pasteImage({ data, type }) {
    if (!(data instanceof ArrayBuffer) || ![...imageTypes.values()].includes(type) || data.byteLength > sourceImageLimit) throw new Error('Поддерживаются изображения до 24 МиБ.');
    return registerAttachment({ name: 'Скриншот', media: type, buffer: Buffer.from(data) });
  },
  releaseAttachments(ids) {
    if (Array.isArray(ids) && ids.length <= 12) for (const id of ids) if (!outgoing.hasAttachment(id)) attachments.delete(id);
  },
  key(value) {
    if (typeof value !== 'string' || !/^sk-claudo-[A-Za-z0-9._-]{8,}$/.test(value)) throw new Error('Введите ключ Клаудо, который начинается с sk-claudo-.');
    if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) throw new Error('Защищённое хранилище недоступно. Запустите приложение с CLAUDO_API_KEY.');
    atomicWrite(join(profile, 'provider.key'), safeStorage.encryptString(value));
    pushIndex();
  },
  async connection({ provider, alias, fullAccessDefault } = {}) {
    if (!['ssh', 'claudo'].includes(provider)) throw new Error('Выберите способ подключения.');
    if (provider === 'ssh' && (!sshAvailable || !isSshAlias(alias))) throw new Error('Введите алиас SSH из файла конфигурации OpenSSH.');
    const previous = state.connection;
    const previousGrant = defaultSshFullAccessGrant();
    const generation = rendererGeneration;
    const next = { provider, alias: provider === 'ssh' ? alias : previous?.alias ?? '' };
    if (provider === 'claudo' && (!previous || previous.provider === 'claudo')) return true;
    if (provider === 'ssh') {
      const alreadyConfigured = previous?.provider === 'ssh' && previous.alias === alias && validSshHostId(previous.hostId);
      const wantsFullAccess = fullAccessDefault === true || (fullAccessDefault === undefined && alreadyConfigured && Boolean(previousGrant));
      if (!alreadyConfigured && !await confirmIntegration('Использовать SSH-сервер для новых чатов?',
        'На сервер «' + alias + '» будут передаваться сообщения, вложения и результаты работы с файлами. Для CLAUDE.md приложение спросит отдельно. ' + (windowsSsh ? 'В обычном режиме Windows доступны файлы разрешённых папок. Для команд нужно отдельно включить полный доступ. ' : 'Команды выполняются на Маке. ') + 'Подключение старых чатов не изменится.', 'Использовать SSH')) return false;
      next.hostId = !alreadyConfigured || (wantsFullAccess && !previousGrant) ? await probeSsh(alias) : previous.hostId;
      if (alreadyConfigured && next.hostId !== previous.hostId) throw new Error('Алиас SSH указывает на другой сервер. Сохраните новое подключение отдельно.');
      if (wantsFullAccess) {
        if (alreadyConfigured && previousGrant) next.fullAccessGrant = previousGrant;
        else {
          if (!await confirmIntegration('Включить полный доступ по умолчанию?',
            'В обычных чатах сервера «' + alias + '» Claude сможет выполнять команды с доступом к сети и файлам ' + (windowsSsh ? 'на этом ПК' : 'на Маке') + ' с вашими правами. Результаты команд отправляются на сервер. Встроенный веб-поиск выполняется на сервере. Настройка сохраняется после перезапуска.', 'Включить полный доступ')) return false;
          next.fullAccessGrant = randomUUID();
        }
      }
    }
    if (quitting || rendererGeneration !== generation || state.connection !== previous) throw new Error('Настройки подключения уже изменились. Откройте их заново.');
    const revokingDefault = previousGrant && previousGrant !== next.fullAccessGrant;
    if (revokingDefault) {
      for (const run of runs.values()) if (run.fullAccessGrant === previousGrant) run.child.stop();
    }
    try { commitPreferences({ connection: next }, { notify: false }); }
    catch (error) {
      if (!revokingDefault) throw error;
      state = { ...state, connection: { provider: previous.provider, alias: previous.alias, hostId: previous.hostId } };
      publishAcceptedIndex();
      throw new Error('Полный доступ выключен до закрытия приложения, но сохранить настройку не удалось. Повторите сохранение перед перезапуском.');
    }
    publishAcceptedIndex();
    return true;
  },
  async requestBypass({ id, draft, requestId } = {}) {
    const entry = id == null ? null : session(id);
    const targetConnection = folderConnection(entry);
    const ssh = targetConnection.provider === 'ssh';
    if (ssh && (!isSshAlias(targetConnection.alias) || !validSshHostId(targetConnection.hostId))) throw new Error('Сначала настройте подключение по SSH.');
    if (ssh && requestId !== undefined) throw new Error('Для смены режима SSH остановите текущий ответ и включите полный доступ перед следующей отправкой.');
    if (entry?.sideOf) throw new Error('Полный доступ недоступен в боковом чате.');
    if (!entry && !approvedDirectories.has(draft?.cwd)) throw new Error('Сначала выберите рабочую папку.');
    const run = requestId === undefined ? null : runs.get(id);
    const pending = run?.pending.get(requestId);
    const isCurrent = () => run && runs.get(id) === run && run.pending.get(requestId) === pending && viewedSessions.has(id);
    if (requestId !== undefined) {
      if (!pending?.canEnableFullAccess || !isCurrent()) return null;
    } else if (runs.has(id) || outgoing.first(id) || forks.has(id)) {
      throw new Error('Дождитесь завершения ответа и отправки очереди.');
    }
    const generation = rendererGeneration;
    const previousConnection = state.connection;
    const choice = await dialog.showMessageBox(window, {
      type: 'warning', buttons: ['Оставить проверки', 'Включить полный доступ'], defaultId: 0, cancelId: 0,
      message: run ? 'Включить полный доступ и продолжить ответ?' : 'Включить полный доступ для этого чата?',
      detail: (ssh ? 'Сервер «' + targetConnection.alias + '» сможет вызывать команды с доступом к сети и файлам ' + (windowsSsh ? 'на этом ПК' : 'на Маке') + ' с вашими правами. Результаты команд уходят на сервер. Встроенный веб-поиск выполняется на сервере. ' :
        'Claude сможет выполнять команды и менять файлы без подтверждений, в том числе за пределами выбранной папки. ') +
        'Включайте только если доверяете этому подключению и задаче. Режим действует, пока вы его не выключите или не закроете приложение.',
    });
    if (choice.response !== 1 || quitting || generation !== rendererGeneration) return null;
    if (!run && (runs.has(id) || outgoing.first(id) || forks.has(id))) throw new Error('Дождитесь завершения ответа и отправки очереди.');
    if (entry ? !state.sessions.includes(entry) : state.connection !== previousConnection) {
      throw new Error('Чат или подключение изменились. Выберите режим заново.');
    }
    const target = entry ?? await commands.create({ ...draft, sideOf: undefined });
    const grant = bypassGrants.get(target.id) ?? randomUUID();
    const approvedRequests = [];
    if (run) {
      if (!isCurrent() || !run.child.permission(requestId, true, pending.input)) return null;
      run.fullAccessGrant = grant;
      bypassGrants.set(target.id, grant);
      run.pending.delete(requestId);
      approvedRequests.push(requestId);
      for (const [otherId, other] of run.pending) {
        if (!other.canEnableFullAccess || !run.child.permission(otherId, true, other.input)) continue;
        run.pending.delete(otherId);
        approvedRequests.push(otherId);
      }
    } else {
      if (ssh && target.sshFullAccessOptOut === true && sameFolderConnection(folderConnection(target), connection()) && defaultSshFullAccessGrant()) {
        patchSession(target, { sshFullAccessOptOut: false }, { notify: false });
      }
      bypassGrants.set(target.id, grant);
    }
    for (const approvedId of approvedRequests) {
      try { emit({ type: 'permissionDone', id, requestId: approvedId }); }
      catch { /* The next history read can reconstruct pending requests. */ }
    }
    publishAcceptedIndex();
    return target.id;
  },
  disableFullAccess(id) {
    const entry = session(id);
    if (!fullAccessGrantFor(entry)) return;
    bypassGrants.delete(id);
    const run = runs.get(id);
    if (run?.fullAccessGrant) run.child.stop();
    if (entry.provider === 'ssh' && sameFolderConnection(folderConnection(entry), connection()) && defaultSshFullAccessGrant()) {
      try { patchSession(entry, { sshFullAccessOptOut: true }, { notify: false }); }
      catch {
        entry.sshFullAccessOptOut = true;
        publishAcceptedIndex();
        throw new Error('Полный доступ выключен до закрытия приложения, но сохранить выбор чата не удалось. Проверьте настройку после перезапуска.');
      }
    }
    publishAcceptedIndex();
  },
  async send({ id, text, attachmentIds = [] } = {}, fromComposer = true) {
    const entry = session(id);
    if (state.sidebar.archivedProjects.includes(entry.cwd)) throw new Error('Сначала верните проект из архива.');
    if (entry.sideOf && Array.isArray(attachmentIds) && attachmentIds.length) throw new Error('Боковой чат принимает вопросы без вложений.');
    const delegation = fromComposer && sshDelegation(text, entry.model, entry.provider === 'ssh' && !entry.sideOf);
    if (delegation) {
      const result = delegateSshTask(entry, delegation, attachmentIds);
      if (unsentForkDrafts.get(id)?.text === redact(text.trim())) unsentForkDrafts.delete(id);
      publishAcceptedIndex();
      return result;
    }
    let skill;
    if (entry.provider === 'ssh' && !entry.sideOf) {
      const invocation = parseSshSkill(text);
      if (invocation) {
        prepareTurn(entry, text, attachmentIds, entry.model);
        const bundle = loadSshSkill(entry.cwd, join(profile, 'claude'), state.plugins, invocation.id);
        if (!bundle) throw new Error('Навык не найден, отключён или не поддерживается в SSH.');
        if (redact(bundle.text) !== bundle.text) throw new Error('Навык содержит секретный ключ и не будет отправлен.');
        if (!await confirmIntegration('Использовать навык «' + bundle.id + '»?', 'Текст SKILL.md будет отправлен на SSH-сервер «' +
          entry.sshAlias + '» и сохранится в истории модели. Хуки и команды плагина не запускаются при загрузке.', 'Использовать')) return 'cancelled';
        if (!state.sessions.includes(entry)) throw new Error('Чат больше недоступен.');
        const current = loadSshSkill(entry.cwd, join(profile, 'claude'), state.plugins, invocation.id);
        if (!current || current.digest !== bundle.digest) throw new Error('Навык изменился. Вызовите его заново для подтверждения.');
        skill = { ...invocation, digest: bundle.digest };
      } else if (typeof text === 'string' && /^\/skill(?:\s|$)/.test(text.trim())) {
        throw new Error('Выберите навык через /skill или введите /плагин:навык.');
      }
    }
    const config = { model: entry.model, mode: entry.mode, sshMode: entry.sshMode ?? (entry.provider === 'ssh' ? 'acceptEdits' : undefined),
      effort: entry.effort, directories: [...entry.directories], directoryGrants: { ...entry.sshDirectoryIds }, fullAccessGrant: fullAccessGrantFor(entry) };
    const { key, items } = prepareTurn(entry, text, attachmentIds, config.model);
    if (entry.provider === 'ssh' && !entry.sideOf) {
      const scopes = turnSshScopes(entry, config.directories, config.directoryGrants);
      sshFileAttachments(items, [entry.cwd, ...Object.keys(scopes)]);
    }
    const cleanText = redact(text.trim(), key);
    const message = { id: randomUUID(), text: cleanText, attachmentIds: [...attachmentIds], config, skill,
      preview: redact(cleanText || items.map((item) => item.descriptor.name).join(', '), key).slice(0, 180) };
    const immediate = !runs.has(id) && !outgoing.first(id);
    if (immediate) {
      if (attachmentIds.some((file) => outgoing.hasAttachment(file))) throw new Error('Вложение уже используется в очереди.');
      startTurn(entry, message);
    } else outgoing.add(id, message);
    if (unsentForkDrafts.get(id)?.text === cleanText) unsentForkDrafts.delete(id);
    publishAcceptedIndex();
    return immediate ? 'sending' : 'queued';
  },
  compact({ id, focus = '', queueIfBusy = false, recordId } = {}) {
    const entry = session(id);
    if (quitting || queueExitPrompt || discardQueueOnQuit) throw new Error('Приложение закрывается.');
    checkRewindLock(entry);
    const queued = outgoing.first(id);
    const busy = runs.has(id) || forks.has(id) || (queued && !queued.error);
    let compactCheckpoint;
    if (recordId !== undefined) {
      if (entry.resumable !== true) throw new Error('Для выборочного сжатия нужен сохранённый чат.');
      if (busy || queued) throw new Error('Дождитесь завершения работы чата и отправки очереди.');
      compactCheckpoint = rewindCheckpoint(entry, recordId).checkpoint;
    }
    if (busy && queueIfBusy !== true) throw new Error('Дождитесь завершения ответа и отправки очереди.');
    if (typeof focus !== 'string' || focus.length > 4000 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(focus)) {
      throw new Error('Уточнение для сжатия должно быть одной строкой до 4000 символов.');
    }
    if (redact(focus, entry.provider === 'ssh' ? '' : getKey()) !== focus) {
      throw new Error('Уберите API-ключ из уточнения для сжатия.');
    }
    const message = { attachmentIds: [], compactFocus: focus.trim(), compactCheckpoint,
      config: { model: entry.model, effort: entry.effort, mode: 'manual', directories: [] },
    };
    if (busy) {
      const command = message.compactFocus ? '/compact ' + message.compactFocus : '/compact';
      prepareTurn(entry, command, message.attachmentIds, message.config.model, { serverHistoryOnly: true });
      outgoing.add(id, { ...message, id: randomUUID(), preview: command.slice(0, 180) });
    } else startTurn(entry, message);
    publishAcceptedIndex();
  },
  beginQueueEdit({ id, messageId } = {}) {
    const entry = session(id);
    if (quitting || queueExitPrompt || discardQueueOnQuit) throw new Error('Приложение закрывается.');
    checkRewindLock(entry);
    const token = randomUUID();
    const text = outgoing.beginEdit(id, messageId, token);
    if (text === undefined) throw new Error('Сообщение уже отправляется или недоступно для редактирования.');
    publishAcceptedIndex();
    return { token, text };
  },
  finishQueueEdit({ id, token, text, abandon = false } = {}) {
    const entry = session(id);
    const message = outgoing.editing(id, token);
    if (!message) return false;
    if (abandon === true || quitting || discardQueueOnQuit || queueExitPrompt) {
      outgoing.abandonEdit(id, token);
      publishAcceptedIndex();
      return false;
    }
    let update;
    if (text !== undefined) {
      if (typeof text !== 'string' || text.length > 250000 || text.includes('\0') ||
          (!text.trim() && !message.attachmentIds.length)) throw new Error('Введите сообщение или оставьте вложение.');
      if (text.trim() !== message.text && /^\/[a-z][\w-]*(?=$|[\s:])/i.test(text.trim())) {
        throw new Error('Команды вводятся в основном поле чата. В очереди можно менять только текст сообщения.');
      }
      const key = entry.provider === 'ssh' ? '' : getKey();
      const clean = redact(text.trim(), key);
      const names = message.attachmentIds.map((id) => attachments.get(id)?.descriptor.name).filter(Boolean).join(', ');
      update = { text: clean, preview: redact(clean || names, key).slice(0, 180) };
    }
    outgoing.finishEdit(id, token, update);
    drainQueue(entry);
    return true;
  },

  sendQueuedNow({ id, messageId } = {}) {
    if (quitting || queueExitPrompt || discardQueueOnQuit) throw new Error('Приложение закрывается.');
    const entry = session(id);
    if (forks.has(id)) throw new Error('Дождитесь создания форка.');
    checkRewindLock(entry);
    if (runs.get(id)?.renaming) throw new Error('Дождитесь переименования чата.');
    if (outgoing.isEditing(id, messageId)) throw new Error('Сначала завершите редактирование сообщения.');
    if (!outgoing.prioritize(id, messageId)) return;
    const message = outgoing.first(id);
    message.error = undefined;
    const run = runs.get(id);
    if (run) { run.child.stop(); pushIndex(); }
    else drainQueue(entry);
  },
  removeQueued({ id, messageId } = {}) {
    session(id);
    if (outgoing.isEditing(id, messageId)) throw new Error('Сначала завершите редактирование сообщения.');
    const head = outgoing.first(id);
    const message = outgoing.remove(id, messageId);
    if (!message) return;
    message.fork?.resolve(null);
    for (const file of message.attachmentIds) attachments.delete(file);
    const next = outgoing.first(id);
    if (message === head && message.error && next) next.error ||= message.error;
    pushIndex();
  },
  stop(id) {
    const run = runs.get(id);
    if (run) { if (!run.renaming) run.child.stop(); return; }
    const fork = forks.get(id);
    if (fork && !fork.saved) fork.stop();
  },
  stopAutoWebSearch(id) {
    if (autoWebSearch.delete(id)) pushIndex();
  },
  permission({ id, requestId, approved, answers, rememberWebSearch }) {
    const run = runs.get(id);
    const pending = run?.pending.get(requestId);
    if (!pending || typeof approved !== 'boolean') return;
    if (rememberWebSearch === true) {
      if (!approved || !pending.rememberWebSearch || !viewedSessions.has(id)) return;
      if (!run.child.permission(requestId, true, pending.input)) return;
      autoWebSearch.add(id);
      run.pending.delete(requestId);
      emit({ type: 'permissionDone', id, requestId });
      for (const [otherId, other] of run.pending) {
        if (!other.rememberWebSearch || !run.child.permission(otherId, true, other.input)) continue;
        run.pending.delete(otherId);
        emit({ type: 'permissionDone', id, requestId: otherId });
      }
      pushIndex();
      return;
    }
    let input = pending.input;
    if (pending.name === 'AskUserQuestion' && approved) {
      if (!answers || typeof answers !== 'object' || Array.isArray(answers) || !Array.isArray(input.questions)) throw new Error('Выберите ответ.');
      const entries = input.questions.map(({ question }) => [question, Object.hasOwn(answers, question) ? answers[question] : undefined]);
      if (entries.some(([, answer]) => typeof answer !== 'string' || !answer.trim() || answer.length > 4000 || answer.includes('\0'))) throw new Error('Ответьте на все вопросы.');
      input = { ...input, answers: Object.fromEntries(entries) };
      if (redact(JSON.stringify(input.answers), run.key) !== JSON.stringify(input.answers)) throw new Error('Не отправляйте секретные ключи в ответе на вопрос.');
    }
    if (!run.child.permission(requestId, approved, input)) return;
    run.pending.delete(requestId);
    emit({ type: 'permissionDone', id, requestId });
    if (pending.name === 'AskUserQuestion') pushIndex();
  },
  openWebReference(value) {
    const reference = parseWebReference(value);
    if (!reference) throw new Error('Можно открывать только ссылки HTTP и HTTPS.');
    return shell.openExternal(reference.url);
  },
  open(destination) {
    const urls = { setup: 'https://github.com/1jony128/claude-code-workbench#connect-a-provider', cabinet: 'https://claudo.ru/cabinet#usage-history',
      docs: 'https://claudo.ru/docs', pricing: 'https://claudo.ru/pricing' };
    if (Object.hasOwn(urls, destination)) return shell.openExternal(urls[destination]);
  },
};

function createWindow() {
  window = new BrowserWindow({
    width: 1440, height: 870, minWidth: 720, minHeight: 520, backgroundColor: '#191919',
    title: displayName, acceptFirstMouse: true, titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 15, y: 13 }, show: false,
    webPreferences: { preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  const contents = window.webContents;
  contents.on('will-prevent-unload', (event) => {
    if (discardQueueOnQuit || dialog.showMessageBoxSync(window, {
      type: 'warning', buttons: ['Остаться', 'Перезагрузить без сохранения'], cancelId: 0, defaultId: 0,
      message: 'Есть несохранённые правки',
    }) === 1) event.preventDefault();
  });
  const trustedMedia = (source, permission, urlValue, isMainFrame) =>
    dictation.armed && source === contents && permission === 'media' && isMainFrame &&
    (urlValue === url || urlValue === url + '/');
  contents.session.setPermissionRequestHandler((source, permission, callback, details) => {
    callback(trustedMedia(source, permission, details.requestingUrl, details.isMainFrame) &&
      details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio');
  });
  contents.session.setPermissionCheckHandler((source, permission, origin, details) =>
    trustedMedia(source, permission, origin, details.isMainFrame) && details.mediaType === 'audio');
  const resetRenderer = () => {
    rendererGeneration++;
    for (const id of attachments.keys()) if (!outgoing.hasAttachment(id)) attachments.delete(id);
    workspaceDraftCount = 0;
    reviewDraftCount = 0;
    promptSearch?.controller.abort();
    viewedSessions.clear();
    dictation.cancel();
    workspaceNative.dispose();
    projectPreviews.dispose();
    projectComparison.clear();
    outgoing.abandonEdits();
  };
  contents.on('render-process-gone', resetRenderer);
  contents.on('did-start-navigation', (details) => { if (details.isMainFrame) resetRenderer(); });
  window.once('ready-to-show', () => window?.show());
  window.on('close', protectUnsentWork);
  window.on('closed', () => { resetRenderer(); window = null; });
  void window.loadURL(url + '/');
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window?.isMinimized()) window.restore(); window?.focus(); });
  app.on('activate', () => { if (!window && !quitting) createWindow(); });
  app.on('window-all-closed', () => app.quit());
  app.once('will-quit', () => workspaceNative?.closePreviewNetwork());
  app.on('before-quit', (event) => {
    if (protectUnsentWork(event)) return;
    dictation?.cancel();
    for (const check of nativeConnectorChecks.values()) check.abort();
    workspaceNative?.dispose();
    projectPreviews.dispose();
    if (canQuit) return;
    if (!runs.size && !forks.size && !rewinds.size && !contextJobs.size && !titleJobs.size && !catalog?.authenticating && !quitting) { void catalog?.close(); return; }
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void (catalog?.close() ?? Promise.resolve()).finally(() => {
      catalogDrained = true;
      quitWhenDrained();
    });
    for (const run of runs.values()) run.child.stop();
    for (const fork of forks.values()) fork.stop();
    for (const rewind of rewinds.values()) rewind.stop();
    for (const reading of contextJobs) reading.stop();
    for (const title of titleJobs.values()) title.abort();
  });
  app.whenReady().then(() => {
    app.setName(displayName);
    const [appMenu, ...otherMenus] = Menu.getApplicationMenu()?.items ?? [];
    if (process.platform === 'darwin' && appMenu?.role === 'appmenu') {
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu', label: displayName }, ...otherMenus]));
    }
    profile = app.getPath('userData');
    const worker = process.platform === 'win32' ? (app.isPackaged
      ? join(process.resourcesPath, 'windows-dictation', 'whisper-cli.exe')
      : fileURLToPath(new URL('./dist/windows-dictation/whisper-cli.exe', import.meta.url)))
      : process.platform === 'darwin' ? (app.isPackaged
        ? join(process.resourcesPath, 'claudo-dictation')
        : fileURLToPath(new URL('./dist/claudo-dictation', import.meta.url))) : null;
    dictation = new DictationEngine(profile, worker, { windows: process.platform === 'win32' });
    catalog = new PluginCatalog(join(profile, 'claude'));
    workbenchAssets = app.isPackaged ? join(process.resourcesPath, 'workbench-assets') : fileURLToPath(new URL('./dist/workbench-assets', import.meta.url));
    workspaceNative = new WorkspaceNative(workbenchAssets, emit);
    mkdirSync(join(profile, 'history'), { recursive: true, mode: 0o700 });
    state = loadJson(join(profile, 'sessions.json'), { sessions: [], cwd: null });
    state.sidebar = sidebarPreferences(state.sidebar);
    state.plugins = (state.plugins ?? []).map((plugin) => ({ ...plugin, id: plugin.id ?? 'local:' + randomUUID() }));
    state.connectors ??= {};
    if (typeof state.cwd === 'string') approvedDirectories.add(state.cwd);
    for (const cwd of state.sidebar.registered) approvedDirectories.add(cwd);
    for (const entry of state.sessions) {
      approvedDirectories.add(entry.cwd);
      if (entry.provider !== 'ssh') for (const dir of entry.directories) approvedDirectories.add(dir);
    }
    protocol.handle('claudo-desktop', async (request) => {
      const parsed = new URL(request.url);
      if (parsed.host === 'media') return chatMediaRequest(request, parsed);
      if (request.method !== 'GET' || parsed.host !== 'app') return new Response(null, { status: 404 });
      const terminal = new Map([
        ['/terminal.mjs', ['terminal.mjs', 'text/javascript']],
        ['/vendor/ghostty-vt.wasm', ['vendor/ghostty-vt.wasm', 'application/wasm']],
        ['/fonts/SymbolsNerdFontMono-Regular.woff2', ['fonts/SymbolsNerdFontMono-Regular.woff2', 'font/woff2']],
      ]).get(parsed.pathname);
      const asset = assets.get(parsed.pathname);
      if (!asset && !terminal) return new Response(null, { status: 404 });
      const content = await readFile(terminal ? join(workbenchAssets, terminal[0]) : new URL('./ui/' + asset[0], import.meta.url));
      return new Response(content, { headers: { 'Content-Type': terminal?.[1] ?? asset[1] + '; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self'; connect-src 'self'; font-src 'self'; img-src data: claudo-desktop://media; media-src claudo-desktop://media; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" } });
    });
    ipcMain.handle('claudo:request', async (event, action, payload) => {
      if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== url + '/' || !Object.hasOwn(commands, action)) throw new Error('Недоступная операция.');
      try { return { value: await commands[action](payload) }; }
      catch (error) { return { error: redact(error.message || 'Операция не выполнена.') }; }
    });
    createWindow();
  }).catch(() => {
    dialog.showErrorBox(displayName, 'Не удалось открыть локальный профиль. Данные не были перезаписаны.');
    app.quit();
  });
}
