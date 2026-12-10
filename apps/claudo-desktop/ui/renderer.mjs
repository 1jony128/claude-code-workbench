import { previewType } from './preview-kind.mjs';
import { createWorkbench, tools as workbenchTools } from './workbench-view.mjs';
import { commandShortcutKey, shortcutCaption, workbenchShortcut } from './workbench-keys.mjs';
import { createCatalogView } from './catalog-view.mjs';
import { createDictation } from './dictation.mjs';
import { layoutSessions, maxNesting, possibleParents, projectSections } from './session-layout.mjs';
import { createPaneResizers } from './pane-resizers.mjs';
import { createSidebarReorder } from './sidebar-reorder.mjs';
import { $, el, row, action, icon, attachmentView, recordView } from './view.mjs';

const bridge = window.claudo;
const prefs = { model: 'claude-opus-5-5', mode: 'manual', effort: 'medium' };
const models = new Map([
  ['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5'],
  ['claude-fable-5-2', 'Fable 5.2'], ['claude-fable-5-1', 'Fable 5.1'], ['claude-haiku-5-5', 'Haiku 5.5'],
]);
const sshModelAliases = new Map([
  ['opus', 'claude-opus-5-5'], ['best', 'claude-opus-5-5'],
  ['sonnet', 'claude-sonnet-5-5'], ['haiku', 'claude-haiku-5-5'], ['fable', 'claude-fable-5-2'],
]);
const efforts = new Map([['low', 'Низкий'], ['medium', 'Средний'], ['high', 'Высокий'], ['xhigh', 'Очень высокий'], ['max', 'Максимальный']]);
const modes = new Map([
  ['auto', ['Авто', 'Claude принимает решения о разрешениях']],
  ['manual', ['Вручную', 'Спрашивать перед правками и командами']],
  ['acceptEdits', ['Принимать правки', 'Разрешать правки файлов автоматически']],
  ['plan', ['Планирование', 'Сначала подготовить план изменений']],
]);
const sshModes = new Map([
  ['acceptEdits', ['Песочница', 'Править файлы и запускать команды в выбранном проекте без дополнительных запросов']],
  ['manual', ['Вручную', 'Подтверждать каждую правку и команду на Маке']],
  ['plan', ['Планирование', 'Читать файлы и искать по проекту без правок и команд']],
]);
const app = $('app');
const prompt = $('prompt');
const scroller = $('scroll');
const composer = $('composer');
const popover = $('popover');
const dialog = $('dialog');
const recordsHost = $('records');
const permissionHost = $('permission');
const savedDrafts = new Map();
let creatingProjectChat = false;
const mirroredForkDrafts = new Map();
const chatActionErrors = new Map();
const questionDrafts = new Map();
const usage = new Map();
const contextReports = new Map();
let rewindRevisions = new Map();
const contextRequests = new Set();
const instructionChanges = new Set();
const compactRequests = new Map();
const caps = new Map();
const composerCommands = ['compact', 'context', 'clear', 'help', 'model', 'effort', 'permissions', 'status', 'export', 'copy', 'btw', 'rewind', 'branch', 'fork', 'undo', 'resume', 'continue', 'rename', 'reset', 'new', 'plan'];
const sshComposerCommands = [...composerCommands, 'delegate', 'skill', 'mcp'];
const unavailableSshHistoryCommands = new Set(['checkpoint']);
const local = { cwd: null, directories: [], directoryGrants: {}, ...prefs };
let snapshot = { sessions: [], sidebar: { chats: [], projects: [], collapsed: [], registered: [], archivedProjects: [] }, active: [], sending: [], compacting: [], renaming: [], autoCompacting: [], thinking: [], searching: [], reconnecting: [], waitingInput: [], forking: [], rewinding: [], savedForks: [], queues: {}, connected: false, connection: { provider: 'claudo', alias: '' }, plugins: [], bypass: [] };
let observedIndex = false;
let selected = null;
let recordMap = new Map();
const forkPointButtons = new Set();
let forkPointRestriction;
let pendingPermissions = new Map();
let draftFiles = [];
let anchor;
let sidebarMenuSignature;
let dialogFocusReturn;
let refreshDialog;
let queueEditor;
let cancelPromptRecall;
let cancelHistoryPointRead;
let submitting = false;
let submittingView = -1;
let queueSignature = '';
let viewSequence = 0;
let streamFrame = 0;
let pendingStream = '';
let dragDepth = 0;
let slashOpen = false;
let historyState = 'ready';
let historyJumpRecord;
let rewindEscape;
let loadingEvents = [];

const dictation = createDictation({
  invoke, button: $('dictation'), editor: prompt, meter: $('dictation-wave'), status: $('dictation-status'),
  onChange: updateComposer, onError: notice,
  beforeStart() {
    if (submitting || snapshot.rewinding.includes(selected)) return false;
    closeMenu();
    notice();
    return true;
  },
});
window.addEventListener('pagehide', () => dictation.cancel());
const catalogView = createCatalogView({
  host: $('catalog-page'), invoke, openDialog, closeDialog: () => dialog.close(), onNotice: notice, onClose: () => closeCatalog(true),
});
const workbench = createWorkbench({
  isWindows: () => snapshot.windowsSsh,
  host: $('workbench'), invoke, session: current, active: () => snapshot.active, sessions: () => snapshot.sessions,
  showFileMenu, openReference: openChatReference, showProjectPreview, captureBrowserAttachment,
  chooseProject, openSession: (id) => { workbench.hide(); return select(id); },
  onSideVisibility: () => void guarded(syncViewedSession)(),
  onVisibility(open) {
    $('context').setAttribute('aria-pressed', String(open));
    app.classList.toggle('has-workbench', open);
    if (open) showContextPanel(false);
  },
});
let workbenchContext = '';
function openWorkbench(tool) {
  closeCatalog();
  closeMenu();
  workbench.open(tool);
}

function showProjectPreview() {
  const { cwd, id = null } = current();
  if (!cwd) return;
  const origin = viewSequence;
  const scope = { cwd, id };
  const body = openDialog('Предпросмотр проекта');
  const list = el('div', 'workbench-list');
  const suggestion = el('div', 'workbench-tools');
  const status = el('p', 'dialog-body-text');
  status.setAttribute('role', 'status');
  body.append(el('p', 'dialog-body-text', 'Настройки берутся из .claude/launch.json или обнаруживаются в package.json выбранной папки. Серверы запускаются на этом Маке, в том числе в SSH-чатах.'), list, suggestion, status);
  const isCurrent = () => origin === viewSequence && dialog.open && list.isConnected;
  let revision = 0;
  let pending;
  let saving = false;
  let refreshTimer;
  let rendered;
  const refresh = async (keepStatus = false) => {
    clearTimeout(refreshTimer);
    const request = ++revision;
    if (!keepStatus) status.textContent = 'Читаю конфигурацию…';
    try {
      const result = await invoke('projectPreviews', scope);
      if (!isCurrent() || revision !== request) return;
      if (!keepStatus) status.textContent = result.error || (result.configured
        ? (result.entries.length ? '' : 'Добавьте конфигурацию запуска в .claude/launch.json.')
        : result.suggestion ? '' : 'Не нашёл поддерживаемый скрипт запуска. Добавьте .claude/launch.json или откройте сайт по адресу.');
      const signature = JSON.stringify([result.entries, result.suggestion, pending?.name, saving]);
      if (result.entries.some((entry) => ['starting', 'stopping', 'ready'].includes(entry.state))) {
        refreshTimer = setTimeout(() => { if (isCurrent()) void refresh(true); }, 1000);
      }
      if (rendered === signature) return;
      rendered = signature;
      list.replaceChildren();
      suggestion.replaceChildren();
      if (result.suggestion) {
        const save = action('Сохранить launch.json', async () => {
          if (!isCurrent() || pending || saving) return;
          saving = true;
          save.disabled = true;
          try {
            await invoke('saveProjectPreview', { ...scope, revision: result.suggestion });
            if (isCurrent()) status.textContent = 'Настройки сохранены в .claude/launch.json.';
          } catch (error) {
            if (isCurrent()) status.textContent = error.message;
          } finally {
            saving = false;
            if (isCurrent()) void refresh(true);
          }
        });
        save.disabled = Boolean(pending) || saving;
        suggestion.append(el('span', 'muted', 'Обнаружен скрипт запуска в package.json.'), save);
      }
      for (const entry of result.entries) {
        const controls = el('div', 'workbench-tools');
        const busy = pending?.name === entry.name;
        controls.append(el('span', 'workbench-path', entry.name));
        if (entry.state === 'starting' || busy) controls.append(el('span', 'muted', 'Запускаю…'));
        if (entry.state === 'stopping') controls.append(el('span', 'muted', 'Останавливаю…'));
        if (entry.state === 'ready') controls.append(el('span', 'muted', entry.url));
        if (!['starting', 'stopping'].includes(entry.state)) {
          const start = action(entry.state === 'ready' || entry.attach ? 'Открыть' : 'Запустить и открыть', async () => {
            if (pending || saving || !isCurrent()) return;
            const operation = { name: entry.name, stopped: false };
            pending = operation;
            const resultPromise = invoke('startProjectPreview', { ...scope, name: entry.name });
            void refresh(true);
            status.textContent = 'Ожидаю сервер…';
            try {
              const launch = await resultPromise;
              if (!isCurrent() || operation.stopped) return;
              if (launch.cancelled) { status.textContent = 'Запуск отменён.'; return; }
              if (!workbench.openAddress(launch.url)) { status.textContent = 'Закройте одну из вкладок браузера, чтобы открыть предпросмотр.'; return; }
              dialog.close();
            } catch (error) {
              if (isCurrent() && !operation.stopped) status.textContent = error.message;
            } finally {
              if (pending === operation) pending = undefined;
              if (isCurrent()) void refresh(true);
            }
          }, !entry.state && !entry.attach);
          start.disabled = Boolean(pending) || saving;
          controls.append(start);
        }
        if (entry.state === 'ready' || entry.state === 'starting') {
          controls.append(action('Остановить', async () => {
            if (!isCurrent()) return;
            if (pending?.name === entry.name) pending.stopped = true;
            try {
              await invoke('stopProjectPreview', { ...scope, name: entry.name });
              if (isCurrent()) { status.textContent = ''; await refresh(true); }
            } catch (error) {
              if (isCurrent()) status.textContent = error.message;
            }
          }));
        }
        list.append(controls);
      }
    } catch (error) {
      if (isCurrent() && revision === request) status.textContent = error.message;
    }
  };
  void refresh();
}

const linkPreferenceKey = 'chat-web-browser';
function linkPreference(value) {
  try {
    if (value) localStorage.setItem(linkPreferenceKey, value);
    else return localStorage.getItem(linkPreferenceKey);
  } catch { /* Links can still be opened when preferences cannot be stored. */ }
}

function openProjectFilePreview(cwd, path, id) {
  closeCatalog();
  closeMenu();
  if (!workbench.openFilePreview(cwd, path, id)) notice('Закройте одну из вкладок браузера, чтобы открыть предпросмотр.');
}

function openChatReference(reference, event) {
  const origin = viewSequence;
  if (reference.kind === 'file') {
    if (event.type !== 'click') {
      const trigger = event.currentTarget;
      const { cwd } = current();
      if (cwd && trigger?.isConnected) showFileMenu(trigger, cwd, reference.path, { allowAttach: !trigger.closest('.workbench-side') });
      return;
    }
    const { cwd, id } = current();
    if (cwd && !reference.line && previewType(reference.path)) {
      openProjectFilePreview(cwd, reference.path, id);
      return;
    }
    closeCatalog();
    closeMenu();
    workbench.open('files', { fileReference: reference });
    return;
  }
  function openIn(browser) {
    if (origin !== viewSequence) return;
    if (browser === 'system') void guarded(invoke)('openWebReference', reference.url);
    else {
      closeCatalog();
      closeMenu();
      if (!workbench.openAddress(reference.url)) notice('Закройте одну из вкладок браузера, чтобы открыть ссылку.');
    }
  }
  if (event.metaKey || event.ctrlKey) { openIn('system'); return; }
  const preference = linkPreference();
  if (preference === 'embedded' || preference === 'system') { openIn(preference); return; }
  const body = openDialog('Где открывать ссылки из чата?');
  const address = el('p', 'dialog-body-text chat-link-address', reference.url);
  address.dir = 'ltr';
  const actions = el('div', 'actions');
  for (const [value, label] of [['embedded', 'Встроенный браузер'], ['system', 'Системный браузер']]) {
    actions.append(action(label, () => {
      dialog.close();
      if (origin === viewSequence) {
        linkPreference(value);
        openIn(value);
      }
    }, value === 'embedded'));
  }
  actions.append(action('Отмена', () => dialog.close()));
  body.append(address, actions);
}



document.querySelectorAll('[data-icon]').forEach((node) => node.prepend(icon(node.dataset.icon)));

function projectName(path) { return path?.split(/[/\\]/).filter(Boolean).at(-1) || path; }
function current() { return snapshot.sessions.find((item) => item.id === selected) || local; }
function usingSsh() { return (selected ? current().provider : snapshot.connection.provider) === 'ssh'; }
function sshAlias() { return selected ? current().sshAlias : snapshot.connection.alias; }
function fullAccessEnabled() {
  if (selected) return snapshot.bypass.includes(selected);
  return usingSsh() && Boolean(snapshot.connection.fullAccessDefault) && local.sshMode !== 'plan' && !local.sshFullAccessOptOut;
}

function disableCurrentFullAccess() {
  if (selected) return invoke('disableFullAccess', selected);
  local.sshFullAccessOptOut = true;
  showState();
}

const contextCategoryNames = new Map([
  ['system prompt', 'Системный промпт'], ['system tools', 'Системные инструменты'],
  ['mcp tools', 'Инструменты MCP'], ['custom agents', 'Пользовательские агенты'],
  ['memory files', 'Файлы памяти'], ['skills', 'Навыки'], ['messages', 'Сообщения'],
  ['free space', 'Свободное место'], ['autocompact buffer', 'Буфер автосжатия'],
  ['deferred mcp tools', 'Отложенные инструменты MCP'], ['deferred system tools', 'Отложенные системные инструменты'],
  ['mcp tools (deferred)', 'Отложенные инструменты MCP'], ['system tools (deferred)', 'Отложенные системные инструменты'],
]);
const contextFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
function contextTokens(value) {
  const suffix = value.at(-1).toLowerCase();
  return suffix === 'k' || suffix === 'm' ? contextFormat.format(Number(value.slice(0, -1))) + (suffix === 'k' ? ' тыс.' : ' млн')
    : contextFormat.format(Number(value));
}

function contextReadBlocked() {
  const queued = snapshot.queues[selected]?.[0];
  return running() || snapshot.forking.includes(selected) || snapshot.rewinding.includes(selected) || current().rewindPending || Boolean(queued && !queued.error);
}

function showContext(entry = current()) {
  const instructions = $('context-instructions');
  instructions.hidden = !usingSsh() || !selected;
  instructions.disabled = instructionChanges.has(selected);
  instructions.setAttribute('aria-pressed', String(entry.projectInstructions === true));
  instructions.title = entry.projectInstructions === true
    ? 'Выключить передачу CLAUDE.md. Запросы, использующие файл, остановятся.' : 'Разрешить передачу CLAUDE.md для этого проекта и сервера';
  $('context-instructions-state').textContent = entry.projectInstructions === true ? 'Включено'
    : entry.projectInstructions === false ? 'Выключено' : 'Не настроено';
  const view = contextReports.get(selected);
  const waiting = contextRequests.has(selected);
  const report = view?.report;
  const latest = usage.get(selected);
  const percent = report?.percent ?? (latest ? latest.percent : entry.contextPercent);
  const estimated = !report && (latest ? latest.estimate : entry.contextEstimate === true);
  const percentText = percent == null ? '' : contextFormat.format(percent) + ' %';
  const displayPercent = Math.min(100, percent ?? 0);
  const stale = report && (waiting || view.pending || view.error);
  const overLimit = report?.overLimit === true && !stale;
  const meterLabel = (percentText ? 'Контекст: ' + percentText : 'Контекст') +
    (overLimit ? '. Лимит превышен.' : stale ? '. Предыдущие данные.' : percentText && estimated ? '. Оценка после сжатия.' : '');
  const meter = $('meter');
  meter.title = meterLabel;
  meter.setAttribute('aria-label', meterLabel);
  meter.classList.toggle('over-limit', overLimit);
  $('context-ring-value').setAttribute('stroke-dasharray', displayPercent + ' 100');
  $('context-value').textContent = percentText ? (estimated ? '≈ ' : '') + percentText : '—';
  $('context-progress').value = displayPercent;
  $('context-breakdown').hidden = !selected;
  const canInspect = entry.resumable === true || entry.resumable === null;
  const ready = canInspect && !contextReadBlocked();
  $('context-refresh').disabled = !ready || Boolean(view?.pending);
  $('context-details-status').textContent = view?.pending ? 'Считаю контекст…'
    : waiting ? 'Разбивка обновится после завершения работы в этом чате.'
    : view?.error ? view.error + (report ? ' Ниже — предыдущие данные.' : '')
      : (report ? contextTokens(report.used) + ' / ' + contextTokens(report.limit) + ' токенов'
      : entry.resumable ? 'Разбивка от Claude Code.'
        : entry.resumable === null ? 'История не подтверждена. Нажмите «Обновить разбивку», чтобы проверить её на сервере.'
          : 'Разбивка появится после первого ответа.');
  if (overLimit) {
    const excess = report.overBy ? ': ' + contextTokens(report.overBy) + ' ток.' : '.';
    $('context-details-status').append(' Лимит превышен' + excess + ' Сожмите контекст, чтобы продолжить.');
  }
  if (report && entry.sshMode !== 'plan' && (entry.sshConnectors?.length || entry.sshStdioConnectors?.length)) {
    $('context-details-status').append(' Схемы локальных коннекторов в разбивку не входят.');
  }
  const table = $('context-details');
  table.hidden = !report?.categories.length;
  const categories = $('context-categories');
  if (categories.renderedReport !== report) {
    categories.renderedReport = report;
    categories.replaceChildren(...(report?.categories ?? []).map(({ label, tokens, percent: part }) => {
      const row = el('tr');
      const name = el('th', '', contextCategoryNames.get(label.toLowerCase()) ?? label);
      name.scope = 'row';
      row.append(name, el('td', '', contextTokens(tokens)), el('td', '', part === null ? '—' : contextFormat.format(Number(part)) + ' %'));
      return row;
    }));
  }
}

async function refreshContext() {
  const id = selected;
  if (!id || $('context-refresh').disabled) return false;
  const request = { pending: true, report: contextReports.get(id)?.report };
  contextReports.set(id, request);
  showContext();
  try {
    const report = await invoke('contextDetails', id);
    if (contextReports.get(id) === request && report) request.report = report;
  } catch (error) { request.error = error.message; }
  finally {
    request.pending = false;
    if (id === selected && contextReports.get(id) === request) showContext();
  }
  return true;
}

function maybeRefreshContext() {
  if ($('context-panel').hidden || !selected) return;
  if (contextRequests.has(selected)) {
    if (contextReadBlocked()) return;
    contextRequests.delete(selected);
    showContext();
    void refreshContext();
    return;
  }
  if (current().resumable === true && !contextReports.has(selected)) void refreshContext();
}

function showContextPanel(open = true, { refresh = false } = {}) {
  if (open && workbench.visible) workbench.hide();
  $('context-panel').hidden = !open;
  $('meter').setAttribute('aria-expanded', String(open));
  if (!open) {
    if (contextRequests.delete(selected)) showContext();
    return;
  }
  if (refresh && selected && usingSsh()) contextRequests.add(selected);
  if (contextRequests.has(selected)) {
    showContext();
    maybeRefreshContext();
  } else if (contextReports.get(selected)?.error) void refreshContext();
  else maybeRefreshContext();
}
function running() { return snapshot.active.includes(selected); }
function isCompacting(id) { return snapshot.compacting.includes(id) || snapshot.autoCompacting.includes(id); }

async function invoke(method, payload) {
  const result = await bridge[method](payload);
  if (result.error) throw new Error(result.error);
  return result.value;
}

function notice(message = '') {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

function chatActionError(id, error, originView) {
  const message = error.message || 'Не удалось выполнить операцию.';
  if (selected === id || originView === viewSequence) notice(message);
  else if (snapshot.sessions.some((entry) => entry.id === id)) chatActionErrors.set(id, message);
}

function guarded(fn) {
  return async (...args) => {
    try { return await fn(...args); }
    catch (error) { notice(error.message || 'Не удалось выполнить операцию.'); }
  };
}

function showState() {
  const entry = current();
  const hasThread = recordMap.size > 0 || running() || historyState !== 'ready';
  app.classList.toggle('has-thread', hasThread);
  $('thread').hidden = !hasThread;
  $('empty').hidden = hasThread;
  const title = entry.title || 'Новая сессия';
  $('session-title').replaceChildren(el('span', '', title));
  $('session-title').disabled = !selected;
  if (selected) $('session-title').append(icon('chevron'));
  $('welcome-project').textContent = projectName(entry.cwd) || 'Выбрать папку проекта';
  $('project-check').replaceChildren(icon(entry.cwd ? 'check' : 'chevron'));
  $('project-name').textContent = projectName(entry.cwd) || 'Выбрать папку';
  $('context-folder').textContent = projectName(entry.cwd) || 'Рабочая папка';
  $('context-project').title = entry.cwd || 'Выбрать рабочую папку';
  const originButton = $('context-fork-origin');
  originButton.hidden = !entry.forkOrigin;
  if (entry.forkOrigin) {
    const source = forkSource(entry);
    originButton.disabled = !source;
    originButton.title = source ? 'Перейти к исходному чату' : 'Исходный чат больше недоступен.';
    originButton.querySelector('span').textContent = source ? 'Исходный чат: ' + source.title : 'Исходный чат недоступен';
  }
  $('extra-directories').replaceChildren(...entry.directories.map((path) => {
    const line = el('div', 'row');
    line.title = path;
    line.append(icon('folder'), el('span', '', projectName(path)));
    const id = selected;
    const remove = el('button', 'icon push');
    remove.type = 'button';
    remove.title = 'Убрать доступ к папке';
    remove.ariaLabel = 'Убрать доступ к папке ' + projectName(path);
    remove.append(icon('close'));
    remove.onclick = guarded(async () => {
      if (id) await invoke('removeDirectory', { id, path });
      else {
        local.directories = local.directories.filter((value) => value !== path);
        delete local.directoryGrants[path];
        showState();
      }
    });
    line.append(remove);
    return line;
  }));
  $('started').textContent = (usingSsh() ? 'SSH: ' + sshAlias() : 'Запущено: этот компьютер') + ' · ' + (projectName(entry.cwd) || 'Рабочая папка');
  $('model-name').textContent = models.get(entry.model);
  $('effort-name').textContent = efforts.get(entry.effort);
  const fullAccess = fullAccessEnabled();
  const fullAccessButton = $('full-access');
  fullAccessButton.hidden = Boolean(entry.sideOf);
  fullAccessButton.setAttribute('aria-pressed', String(fullAccess));
  fullAccessButton.title = fullAccess
    ? (running() ? 'Выключить полный доступ и остановить ответ' : 'Выключить полный доступ')
    : running() ? (usingSsh() ? 'Остановите ответ или дождитесь его завершения' : 'Полный доступ можно включить, когда Claude ждёт разрешения')
      : 'Включить полный доступ для этого чата';
  $('mode').textContent = fullAccess ? 'Режим' : usingSsh()
    ? (snapshot.windowsSsh && (entry.sshMode ?? 'acceptEdits') === 'acceptEdits' ? 'Файлы проекта' : (sshModes.get(entry.sshMode) ?? sshModes.get('acceptEdits'))[0]) : modes.get(entry.mode)[0];
  $('mode').disabled = running() && !fullAccess && (usingSsh() || !snapshot.autoWebSearch?.includes(selected));
  $('model').disabled = running();
  const last = !selected && snapshot.sessions.find((item) => !item.archived && item.cwd === entry.cwd);
  $('resume').hidden = !last;
  if (last) {
    const [state, label] = sessionStatus(last);
    const live = state === 'running' || state === 'waiting';
    $('resume').replaceChildren(el('span', 'resume-label', live ? label : 'Недавняя'), el('span', '', last.title));
    $('resume').onclick = guarded(() => select(last.id));
  }
  const status = $('session-status');
  const [state, label] = sessionStatus(entry);
  if (status.textContent !== label) status.textContent = label;
  status.dataset.state = state;
  status.hidden = !label;
  showContext(entry);
  $('meter').classList.toggle('running', running());
  updateComposer();
  const key = JSON.stringify([entry.cwd, entry.id, usingSsh()]);
  if (key !== workbenchContext) {
    workbenchContext = key;
    workbench.refreshProject();
  }
}

const sessionOutcomes = new Map([
  ['done', ['done', 'Готово', 'check']],
  ['error', ['error', 'Ошибка', 'warning']],
  ['stopped', ['stopped', 'Остановлено', 'stop']],
]);
const sendingLabel = 'Отправляется сообщение…';
const reconnectingLabel = 'Восстанавливаю связь с SSH…';

function forkActivity(id) {
  return snapshot.savedForks.includes(id) ? 'saved' : snapshot.forking.includes(id) ? 'creating' : null;
}

function sessionStatus(entry, {
  active = snapshot.active.includes(entry.id), fork = forkActivity(entry.id), sending = snapshot.sending.includes(entry.id),
  rewinding = snapshot.rewinding.includes(entry.id),
} = {}) {
  if (rewinding) return ['running', 'Возврат в истории'];
  if (entry.rewindPending) return ['waiting', 'Нужно проверить возврат', 'warning'];
  if (fork) return ['running', fork === 'saved' ? 'Форк сохранён' : 'Создание форка'];
  if (active && snapshot.waitingInput.includes(entry.id)) return ['waiting', 'Ждёт ответа', 'chat'];
  if (active && isCompacting(entry.id)) return ['running', 'Сжатие контекста'];
  if (active && snapshot.renaming.includes(entry.id)) return ['running', 'Переименование'];
  if (active && snapshot.reconnecting.includes(entry.id)) return ['running', reconnectingLabel];
  if (active && sending) return ['running', sendingLabel];
  if (active) return ['running', 'В работе'];
  if (snapshot.queues[entry.id]?.[0]?.editing) return ['waiting', 'Редактируется сообщение'];
  if (entry.outcome !== 'error' && snapshot.queues[entry.id]?.[0]?.error) return ['waiting', 'Очередь на паузе', 'warning'];
  return sessionOutcomes.get(entry.outcome) ?? ['', ''];
}

function sortable(element, kind, id, scope) {
  element.dataset.sortKind = kind;
  element.dataset.sortId = id;
  element.dataset.sortScope = scope;
  element.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
  const grip = el('span', 'sort-grip');
  grip.append(icon('grip'));
  grip.title = 'Перетащить выше или ниже';
  element.append(grip);
}

let lastTitleClick;
function sessionRow(entry, status, depth, scope) {
  const slot = el('div', 'session-slot');
  const button = row(entry.title);
  const title = button.firstElementChild;
  title.dir = 'auto';
  button.onclick = guarded((event) => {
    if (event.detail === 2 && title.contains(event.target) && lastTitleClick === entry.id) {
      lastTitleClick = undefined;
      showRenameDialog(entry);
      return;
    }
    lastTitleClick = event.detail === 1 && title.contains(event.target) ? entry.id : undefined;
    return select(entry.id);
  });
  button.classList.add('session-row');
  button.dataset.sessionId = entry.id;
  if (depth) button.dataset.depth = String(Math.min(depth, maxNesting));
  button.classList.toggle('unread', Boolean(entry.unread));
  const [state, label, glyph] = status;
  button.title = [entry.title, label, entry.unread && 'Непрочитано'].filter(Boolean).join(' · ');
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-current', String(selected === entry.id));
  button.setAttribute('aria-haspopup', 'true');
  if (state) {
    const indicator = el('span', 'session-indicator');
    indicator.dataset.state = state;
    indicator.setAttribute('aria-hidden', 'true');
    if (glyph) indicator.append(icon(glyph));
    button.append(indicator);
  }
  if (entry.unread) {
    const dot = el('span', 'unread-dot');
    dot.setAttribute('aria-hidden', 'true');
    button.append(dot);
  }
  button.oncontextmenu = (event) => { event.preventDefault(); sessionMenu(button, entry); };
  button.onkeydown = (event) => {
    if (event.key !== 'F10' || !event.shiftKey) return;
    event.preventDefault();
    sessionMenu(button, entry);
  };
  sortable(button, 'chat', entry.id, scope);
  const pin = el('button', 'icon session-pin');
  pin.type = 'button';
  pin.dataset.sessionPin = entry.id;
  pin.ariaLabel = pin.title = entry.pinned ? 'Открепить чат «' + entry.title + '»' : 'Закрепить чат «' + entry.title + '»';
  pin.setAttribute('aria-pressed', String(Boolean(entry.pinned)));
  pin.append(icon('pin'));
  pin.onclick = guarded(async () => {
    if (pin.getAttribute('aria-disabled') === 'true') return;
    pin.setAttribute('aria-disabled', 'true');
    try { await invoke('sessionFlags', { id: entry.id, pinned: !entry.pinned }); }
    finally { pin.removeAttribute('aria-disabled'); }
  });
  slot.append(button, pin);
  return slot;
}

function setCreatingProjectChat(creating) {
  creatingProjectChat = creating;
  for (const control of $('sessions').querySelectorAll('[data-project-new-chat]')) control.disabled = creating;
}

function projectChatButton(path, label) {
  const button = el('button', 'icon project-new-chat');
  button.type = 'button';
  button.dataset.projectNewChat = path;
  button.ariaLabel = button.title = 'Новый чат в проекте «' + label + '»';
  button.append(icon('plus'));
  button.disabled = creatingProjectChat;
  button.onclick = guarded(async () => {
    if (creatingProjectChat) return;
    const view = viewSequence;
    setCreatingProjectChat(true);
    try {
      const { model, mode, effort, sshMode } = local;
      const entry = await invoke('create', { cwd: path, model, mode, effort, sshMode, expandProject: true });
      if (view === viewSequence) await select(entry.id);
    } finally {
      setCreatingProjectChat(false);
    }
  });
  return button;
}

function projectMenuButton(path, label) {
  const button = el('button', 'icon project-menu');
  button.type = 'button';
  button.dataset.projectMenu = path;
  button.ariaLabel = button.title = 'Действия проекта «' + label + '»';
  button.setAttribute('aria-haspopup', 'true');
  button.append(icon('more'));
  button.onclick = () => menu(button, [item('Архивировать проект', async () => {
    const id = selected;
    const selectedProject = current().cwd;
    const changed = await invoke('archiveSidebarProject', { path, archived: true });
    if (changed && id && selected === id && selectedProject === path) await select(null);
  }, 'archive')], { down: true });
  return button;
}

function showSidebar() {
  if (sidebarSorter.active) return;
  const { pinned, projects, scopes } = layoutSessions(snapshot.sessions, snapshot.sidebar, snapshot.cwd);
  const active = new Set(snapshot.active);
  const sending = new Set(snapshot.sending);
  const rewinding = new Set(snapshot.rewinding);
  const forksBySource = new Map(snapshot.forking.map((id) => [id, 'creating']));
  for (const id of snapshot.savedForks) forksBySource.set(id, 'saved');
  const collapsed = new Set(snapshot.sidebar.collapsed);
  const groupFor = (label, path, isCollapsed) => {
    const group = el('section', 'group');
    const title = path
      ? row(label, guarded(() => invoke('collapseSidebarProject', { path, collapsed: !isCollapsed })), 'chevron')
      : el('div', 'group-label', label);
    if (path) {
      group.dataset.projectGroup = path;
      title.classList.add('group-label', 'project-title');
      title.title = path;
      title.setAttribute('aria-expanded', String(!isCollapsed));
      sortable(title, 'project', path, 'projects');
    }
    group.append(title);
    if (path) group.append(projectChatButton(path, label), projectMenuButton(path, label));
    return group;
  };
  const makeRows = (items) => items.map(({ entry, depth }) =>
    sessionRow(entry, sessionStatus(entry, {
      active: active.has(entry.id), rewinding: rewinding.has(entry.id), fork: forksBySource.get(entry.id) ?? null, sending: sending.has(entry.id),
    }), depth, scopes.get(entry.id)));
  const groups = [];
  if (pinned.length) {
    const group = groupFor('Закреплённые');
    group.append(...makeRows(pinned));
    groups.push(group);
  }
  for (const [path, sections] of projects) {
    const isCollapsed = collapsed.has(path);
    const group = groupFor(projectName(path), path, isCollapsed);
    if (!isCollapsed) {
      group.append(...makeRows(sections.get('') ?? []));
      for (const [name, items] of sections) {
        if (!name) continue;
        group.append(el('div', 'section-label', name), ...makeRows(items));
      }
    }
    groups.push(group);
  }
  if (local.cwd && !projects.has(local.cwd) && !snapshot.sidebar.archivedProjects.includes(local.cwd)) groups.push(groupFor(projectName(local.cwd)));
  const target = $('sessions');
  const focused = target.contains(document.activeElement) ? document.activeElement.dataset : null;
  const sidebarAnchor = anchor && target.contains(anchor) ? anchor : undefined;
  target.replaceChildren(...groups);
  if (sidebarAnchor) {
    const id = sidebarAnchor.dataset.sessionId;
    const entry = id && snapshot.sessions.find((item) => item.id === id);
    const projectPath = sidebarAnchor.dataset.projectMenu;
    const replacement = projectPath ? target.querySelector(`[data-project-menu="${CSS.escape(projectPath)}"]`)
      : entry && target.querySelector(`[data-session-id="${CSS.escape(id)}"]`);
    if (replacement) anchor = replacement;
    if (replacement && (projectPath || sidebarMenuSignature === sessionMenuSignature(entry))) {
      anchor.setAttribute('aria-expanded', 'true');
      positionMenu(anchor, { down: true });
    } else {
      const menuFocused = popover.contains(document.activeElement);
      closeMenu();
      if (menuFocused) {
        const project = sidebarAnchor.closest('[data-project-group]')?.dataset.projectGroup;
        const heading = project && target.querySelector(`[data-project-group="${CSS.escape(project)}"] .project-title`);
        (replacement || heading || target.querySelector('.session-row, .project-title') || $('new')).focus({ preventScroll: true });
      }
    }
  }
  if (focused?.sortId) target.querySelector(`[data-sort-kind="${focused.sortKind}"][data-sort-id="${CSS.escape(focused.sortId)}"]`)?.focus({ preventScroll: true });
  if (focused?.projectNewChat) target.querySelector(`[data-project-new-chat="${CSS.escape(focused.projectNewChat)}"]`)?.focus({ preventScroll: true });
  if (focused?.sessionPin) {
    const cwd = snapshot.sessions.find((entry) => entry.id === focused.sessionPin)?.cwd;
    (target.querySelector(`[data-session-pin="${CSS.escape(focused.sessionPin)}"]`) ??
      (cwd && target.querySelector(`[data-project-group="${CSS.escape(cwd)}"] .project-title`)) ?? $('new')).focus({ preventScroll: true });
  }
  if (focused?.projectMenu) target.querySelector(`[data-project-menu="${CSS.escape(focused.projectMenu)}"]`)?.focus({ preventScroll: true });
}

function updateComposer() {
  const hasDraft = Boolean(prompt.value.trim() || draftFiles.length);
  const voice = dictation.active;
  const busy = running();
  const queued = snapshot.queues[selected]?.[0];
  const fork = forkActivity(selected);
  const forking = fork !== null;
  const renaming = snapshot.renaming.includes(selected);
  const rewinding = snapshot.rewinding.includes(selected);
  const rewindPending = current().rewindPending;
  const send = $('send');
  const sendLabel = busy || queued ? 'Добавить в очередь' : 'Отправить';
  const label = voice ? 'Завершить диктовку и ' + sendLabel.toLocaleLowerCase('ru') : sendLabel;
  send.title = label;
  send.setAttribute('aria-label', label);
  prompt.placeholder = dictation.placeholder || (app.classList.contains('has-thread') ? 'Введите / для вызова команд' : 'Опишите задачу или задайте вопрос');
  prompt.readOnly = voice || submitting;
  send.hidden = !hasDraft && !dictation.canFinish;
  send.disabled = submitting || forking || rewinding || (voice && !dictation.canFinish);
  $('stop').hidden = renaming || (!busy && fork !== 'creating');
  $('dictation').disabled = submitting || rewinding;
  $('add').disabled = submitting;
  const status = $('send-status');
  const submittingHere = submitting && submittingView === viewSequence;
  const compactRequest = compactRequests.get(selected);
  const compacting = isCompacting(selected) || compactRequest === 'start';
  const message = rewinding ? 'Проверяю историю чата…'
    : rewindPending ? 'Проверьте возврат командой /rewind.'
    : forking ? (fork === 'saved' ? 'Форк сохранён' : 'Создаю форк…')
    : renaming ? 'Переименовываю чат…'
    : compacting ? 'Сжимаю контекст…'
    : compactRequest === 'queue' ? 'Добавляю сжатие в очередь…'
    : submittingHere && voice ? 'Завершаю диктовку перед отправкой…'
    : snapshot.reconnecting.includes(selected) ? reconnectingLabel
    : snapshot.sending.includes(selected) ? sendingLabel
    : submittingHere ? (busy ? 'Добавляю сообщение в очередь…' : sendingLabel)
    : snapshot.searching.includes(selected) ? 'Ищу в интернете через SSH-сервер…'
    : snapshot.thinking.includes(selected) && !snapshot.waitingInput.includes(selected) ? 'Размышляет…'
    : '';
  if (status.textContent !== message) status.textContent = message;
  status.hidden = !message;
  const compact = $('compact-context');
  compact.textContent = compacting ? 'Сжимаю контекст…' : 'Сжать контекст';
  const queueBlocksCompact = queued && !queued.error;
  const unavailable = rewinding || rewindPending ? 'Сначала проверьте возврат командой /rewind.'
    : current().resumable === null ? 'Сначала проверьте историю на сервере через /context.'
    : !selected || !current().resumable ? 'Сначала начните разговор в чате.'
    : !usingSsh() && !snapshot.connected ? 'Добавьте ключ Клаудо в настройках.'
    : forking ? 'Дождитесь создания форка.'
    : busy || queueBlocksCompact ? 'Дождитесь завершения ответа и отправки очереди.'
    : voice || submitting ? 'Сначала завершите диктовку или отправку.'
    : '';
  compact.disabled = compacting || Boolean(compactRequest) || Boolean(unavailable);
  compact.title = compacting ? '' : unavailable;
  const focusedCompact = $('compact-context-focus');
  focusedCompact.disabled = compact.disabled;
  focusedCompact.title = compact.title;
  const prefixCompact = $('compact-context-prefix');
  prefixCompact.hidden = !selected;
  prefixCompact.disabled = compact.disabled || Boolean(queued);
  prefixCompact.title = queued ? 'Сначала освободите очередь сообщений.' : compact.title;
  $('stop').title = forking ? 'Отменить создание форка'
    : snapshot.compacting.includes(selected) ? 'Остановить сжатие' : 'Остановить ответ';
  $('stop').setAttribute('aria-label', $('stop').title);
}

async function compactContext(focus = '', { queueIfBusy = false, onError } = {}) {
  const id = selected;
  const head = snapshot.queues[id]?.[0];
  const canQueue = queueIfBusy && (running() || (head && !head.error)) && !compactRequests.has(id);
  const compact = $('compact-context');
  if (compact.disabled && !canQueue) {
    if (onError) onError(new Error(compact.title || 'Сжатие контекста уже выполняется.'));
    else if (!compactRequests.has(id) && !isCompacting(id)) notice(compact.title);
    return false;
  }
  compactRequests.set(id, canQueue ? 'queue' : 'start');
  notice();
  updateComposer();
  try { await invoke('compact', { id, focus, queueIfBusy }); return true; }
  catch (error) {
    if (onError) onError(error);
    else chatActionError(id, error);
    return false;
  }
  finally { compactRequests.delete(id); updateComposer(); }
}

function showCompactFocusDialog() {
  const id = selected;
  const sequence = viewSequence;
  const body = openDialog('Сжать контекст с уточнением');
  const form = el('form');
  const label = el('label', '', 'Что сохранить в кратком изложении?');
  const input = el('input', 'field');
  input.id = 'compact-focus-instruction';
  input.required = true;
  input.maxLength = 4000;
  label.htmlFor = input.id;
  const status = el('p', 'dialog-body-text');
  status.setAttribute('role', 'status');
  status.hidden = true;
  const controls = el('div', 'actions');
  const submit = el('button', 'action primary', 'Сжать контекст');
  controls.append(action('Отмена', () => dialog.close()), submit);
  form.append(label, input, status, controls);
  form.onsubmit = guarded(async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    if (sequence !== viewSequence || selected !== id) { dialog.close(); return; }
    const showError = (error) => {
      if (form.isConnected && dialog.open) {
        status.hidden = false;
        status.textContent = error.message;
      } else chatActionError(id, error);
    };
    const focus = input.value.trim();
    if (!focus) { showError(new Error('Укажите, что сохранить при сжатии.')); return; }
    status.hidden = true;
    submit.disabled = input.disabled = true;
    try {
      const started = await compactContext(focus, { onError: showError });
      if (started && form.isConnected && dialog.open) {
        dialogFocusReturn = () => {
          if (sequence !== viewSequence) return;
          const stop = $('stop');
          return !stop.hidden && !stop.disabled ? stop : prompt;
        };
        dialog.close();
      }
    } finally {
      submit.disabled = input.disabled = false;
      if (form.isConnected && dialog.open) input.focus();
    }
  });
  body.append(form);
  input.focus();
}

async function submitCommandDraft(operation) {
  const id = selected;
  const text = prompt.value;
  prompt.value = '';
  updateComposer();
  try {
    if (await operation() !== false) return;
  } catch (error) {
    chatActionError(id, error);
  }
  restoreDraftText(id, text);
}

function restoreDraftText(id, text) {
  if (selected === id) {
    if (!prompt.value) {
      prompt.value = text;
      updateComposer();
      return true;
    }
    return false;
  }
  const saved = savedDrafts.get(id);
  if (saved?.text || (!saved && !snapshot.sessions.some((entry) => entry.id === id))) return false;
  savedDrafts.set(id, { files: [], ...saved, text });
  return true;
}

function clearForkDraftView(id) {
  mirroredForkDrafts.delete(id);
  if (snapshot.forkDrafts?.[id]) {
    const forkDrafts = { ...snapshot.forkDrafts };
    delete forkDrafts[id];
    snapshot = { ...snapshot, forkDrafts };
  }
}

async function forgetForkDraft(id) {
  await invoke('forkDraft', { id, discard: true });
  clearForkDraftView(id);
}

function dismissQueueEditor(abandon = false) {
  const editor = queueEditor;
  if (!editor) return Promise.resolve();
  queueEditor = undefined;
  return invoke('finishQueueEdit', { id: editor.id, token: editor.token, abandon }).catch((error) =>
    chatActionError(editor.id, error, editor.view));
}

async function editQueuedMessage(id, messageId) {
  const view = viewSequence;
  try {
    const { token, text } = await invoke('beginQueueEdit', { id, messageId });
    if (view !== viewSequence || selected !== id || dialog.open) {
      await invoke('finishQueueEdit', { id, token, abandon: true });
      return;
    }
    const body = openDialog('Скорректировать сообщение');
    const editor = queueEditor = { id, token, view, saving: false };
    dialogFocusReturn = () => {
      const button = $('outbox').querySelector(`[data-queue-control="${CSS.escape(messageId + ':beginQueueEdit')}"]`);
      return button && !button.disabled ? button : prompt;
    };
    const form = el('form');
    const input = el('textarea', 'field queue-edit-text');
    input.value = text;
    input.maxLength = 250000;
    input.rows = 6;
    input.ariaLabel = 'Текст сообщения в очереди';
    const status = el('p', 'dialog-body-text');
    status.setAttribute('role', 'status');
    status.hidden = true;
    const buttons = el('div', 'actions');
    const cancel = action('Оставить как было', () => { if (!editor.saving) dialog.close(); });
    const save = el('button', 'action primary', 'Сохранить');
    save.type = 'submit';
    buttons.append(cancel, save);
    form.append(input, status, buttons);
    body.append(el('p', 'dialog-body-text', 'Пока сообщение открыто, очередь остановится перед ним. Вложения и место в очереди сохранятся.'), form);
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (editor !== queueEditor || editor.saving) return;
      editor.saving = true;
      status.hidden = true;
      save.disabled = cancel.disabled = true;
      input.readOnly = true;
      try {
        const accepted = await invoke('finishQueueEdit', { id, token, text: input.value });
        if (queueEditor !== editor) return;
        queueEditor = undefined;
        dialog.close();
        if (!accepted) chatActionError(id, new Error('Изменения не сохранены. Проверьте сообщение в очереди.'), view);
      } catch (error) {
        if (queueEditor !== editor) { chatActionError(id, error, view); return; }
        status.textContent = error.message;
        status.hidden = false;
        input.focus();
      } finally {
        editor.saving = false;
        save.disabled = cancel.disabled = false;
        input.readOnly = false;
      }
    };
    input.focus();
    input.setSelectionRange(text.length, text.length);
  } catch (error) { chatActionError(id, error, view); }
}

function drawQueue() {
  const id = selected;
  const entries = snapshot.queues[id] ?? [];
  const mainDraft = mirroredForkDrafts.get(id) === prompt.value ? undefined : snapshot.forkDrafts?.[id];
  const active = running();
  const editing = entries.some((item) => item.editing);
  const forking = forkActivity(id) !== null;
  const renaming = snapshot.renaming.includes(id);
  const signature = JSON.stringify([id, entries, active, forking, renaming, Boolean(mainDraft)]);
  if (queueSignature === signature) return;
  queueSignature = signature;
  const host = $('outbox');
  host.hidden = !entries.length && !mainDraft;
  const focused = host.contains(document.activeElement) ? document.activeElement.dataset.queueControl : undefined;
  host.replaceChildren();
  if (mainDraft) {
    const line = el('div', 'outbox-row');
    const content = el('span', 'outbox-content');
    content.append(el('span', 'outbox-preview', 'Неотправленный запрос форка'), el('span', 'outbox-error', mainDraft.preview));
    if (mainDraft.error) content.append(el('span', 'outbox-error', mainDraft.error));
    const restore = action('Вернуть в поле', guarded(async () => {
      if (selected !== id) return;
      const text = await invoke('forkDraft', { id });
      if (selected !== id || typeof text !== 'string') return;
      if (dictation.active || submitting || draftFiles.length || !restoreDraftText(id, text)) {
        notice('Освободите поле сообщения и уберите вложения, чтобы вернуть запрос форка.');
        return;
      }
      await forgetForkDraft(id);
      if (selected !== id) return;
      drawQueue();
      notice();
      prompt.focus();
    }));
    const discard = action('Убрать', guarded(async () => {
      await forgetForkDraft(id);
      if (selected !== id) return;
      drawQueue();
      prompt.focus();
    }));
    line.append(content, restore, discard);
    host.append(line);
  }
  if (!entries.length) {
    if (focused) prompt.focus({ preventScroll: true });
    return;
  }
  host.append(el('div', 'outbox-heading', 'В очереди: ' + entries.length));
  for (const entry of entries) {
    const line = el('div', 'outbox-row');
    const content = el('span', 'outbox-content');
    const preview = el('span', 'outbox-preview', entry.preview);
    preview.dir = 'auto';
    preview.title = entry.preview;
    content.append(preview);
    if (entry.editing) content.append(el('span', 'outbox-error', 'Редактируется'));
    else if (entry.error) content.append(el('span', 'outbox-error', entry.error));
    const control = (method, label, glyph, handler = () => invoke(method, { id, messageId: entry.id })) => {
      const button = action('', guarded(handler));
      button.className = 'icon outbox-control';
      button.dataset.queueControl = entry.id + ':' + method;
      button.title = label;
      button.setAttribute('aria-label', label);
      button.append(icon(glyph));
      return button;
    };
    const sendNow = control('sendQueuedNow', forking ? 'Дождитесь создания форка.'
      : renaming ? 'Дождитесь переименования чата.'
      : active ? 'Отправить сейчас — остановить текущий ответ' : 'Отправить сейчас', 'up');
    sendNow.disabled = forking || renaming || entry.editing;
    const remove = control('removeQueued', 'Убрать сообщение из очереди', 'trash');
    remove.disabled = entry.editing;
    line.append(content);
    if (entry.editable) {
      const edit = control('beginQueueEdit', 'Скорректировать', 'edit', () => editQueuedMessage(id, entry.id));
      edit.disabled = editing;
      line.append(edit);
    }
    line.append(sendNow, remove);
    host.append(line);
  }
  if (focused) (host.querySelector(`[data-queue-control="${CSS.escape(focused)}"]`) ?? prompt).focus({ preventScroll: true });
}

function drawAttachments() {
  $('attachments').hidden = !draftFiles.length;
  $('attachments').replaceChildren(...draftFiles.map((item) => attachmentView(item, () => {
    draftFiles = draftFiles.filter((file) => file.id !== item.id);
    void guarded(() => invoke('releaseAttachments', [item.id]))();
    drawAttachments();
  })));
  updateComposer();
}

async function showCompactionSummary(id, recordId) {
  const view = viewSequence;
  const body = openDialog('Резюме сжатия');
  const status = el('p', 'dialog-body-text', 'Читаю сохранённое резюме…');
  status.setAttribute('role', 'status');
  body.append(status);
  const isCurrent = () => selected === id && view === viewSequence && status.isConnected && dialog.open;
  try {
    const { summary, truncated } = await invoke('compactionSummary', { id, recordId });
    if (!isCurrent()) return;
    if (truncated) status.textContent = 'Показано начало резюме: полный текст не поместился.';
    else status.hidden = true;
    const text = el('pre', 'compact-summary-text', summary);
    text.tabIndex = 0;
    body.append(text);
    text.focus();
  } catch (error) { if (isCurrent()) status.textContent = error.message; }
}

const messageTime = new Intl.DateTimeFormat('ru', { hour: 'numeric', minute: '2-digit' });
const messageDateTime = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });

function messageAction(label, glyph, click) {
  const control = el('button', 'icon message-action');
  control.type = 'button';
  control.ariaLabel = control.title = label;
  control.append(icon(glyph));
  control.onclick = guarded(click);
  return control;
}

function copyMessageAction(record, id) {
  const reply = record.type === 'assistant';
  let feedback;
  const copy = messageAction(reply ? 'Скопировать ответ' : 'Скопировать сообщение', 'layers', async () => {
    await invoke('copyChatMessage', { id, recordId: record.id });
    copy.replaceChildren(icon('check'));
    copy.title = reply ? 'Ответ скопирован' : 'Сообщение скопировано';
    clearTimeout(feedback);
    feedback = setTimeout(() => {
      copy.replaceChildren(icon('layers'));
      copy.title = copy.ariaLabel;
    }, 1400);
  });
  return copy;
}

function messageTimestamp(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return null;
  const time = el('time', '', messageTime.format(date));
  time.dateTime = date.toISOString();
  time.title = messageDateTime.format(date);
  return time;
}

function messageActions(record, id) {
  const bar = el('div', 'message-actions');
  const timestamp = messageTimestamp(record.sentAt);
  if (timestamp) bar.append(timestamp);
  if (record.text) {
    const edit = messageAction('Редактировать сообщение', 'edit', () => {
      if (id !== selected) return;
      if (dictation.active || submitting || draftFiles.length || !restoreDraftText(id, record.text)) {
        notice('Сначала завершите диктовку, отправьте или уберите текущий черновик.');
        return;
      }
      notice(record.attachments?.length ? 'Текст перенесён в черновик. Вложения нужно добавить заново.' : '');
      prompt.focus();
      prompt.setSelectionRange(prompt.value.length, prompt.value.length);
    });
    bar.append(copyMessageAction(record, id), edit);
  }
  return bar.childElementCount ? bar : null;
}

const visibleChatVideos = new IntersectionObserver((entries, observer) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    observer.unobserve(target);
    if (!target.isConnected) continue;
    delete target.dataset.deferred;
    target.dispatchEvent(new Event('chat-media-visible'));
  }
}, { root: scroller, rootMargin: '150px' });

const chatMediaContext = (id) => id && {
  id, videoRevision: (path) => invoke('chatVideoRevision', { id, path }),
  findMedia: (path) => invoke('findChatMedia', { id, path }),
};

function drawRecord(record) {
  const previous = recordMap.get(record.id);
  const forkPoint = record.sshForkPoint || record.nativeForkPoint;
  if (previous && (previous.sshForkPoint || previous.nativeForkPoint || !forkPoint)) return;
  const node = previous ? $('message-' + record.id) : recordView(record, openChatReference, chatMediaContext(selected));
  recordMap.set(record.id, record);
  if (!previous && selected && record.type === 'user') {
    const actions = messageActions(record, selected);
    if (actions) node.append(actions);
  }
  if (node && selected && record.type === 'assistant') {
    const id = selected;
    const actions = (previous && node.querySelector('.message-actions')) || el('div', 'message-actions');
    if (!previous) {
      const timestamp = messageTimestamp(record.receivedAt);
      if (timestamp) actions.append(timestamp);
      if (record.text) actions.append(copyMessageAction(record, id));
    }
    if (forkPoint) {
      const button = messageAction('Создать форк после этого ответа', 'fork', () => forkFromMenu(id, record.id));
      setForkPointAvailability(button, forkRestriction(current()));
      forkPointButtons.add(button);
      actions.append(button);
    }
    if (!actions.parentNode && actions.childElementCount) node.append(actions);
  }
  if (!previous && selected && record.type === 'status' && (record.sshCompactionBoundary || record.localCompactionBoundary)) {
    const id = selected;
    node.append(' ', action('Показать резюме', () => void showCompactionSummary(id, record.id)));
  }
  if (!previous) {
    recordsHost.append(node);
    for (const video of node.querySelectorAll('.chat-media video[data-deferred]')) visibleChatVideos.observe(video);
  }
}

function resetRecords(records) {
  recordMap = new Map();
  forkPointButtons.clear();
  forkPointRestriction = undefined;
  visibleChatVideos.disconnect();
  for (const video of recordsHost.querySelectorAll('.chat-media video[src]')) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  recordsHost.replaceChildren();
  for (const record of records) drawRecord(record);
}

function atBottom() { return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 60; }
function follow(force = false) {
  if (force || atBottom()) scroller.scrollTop = scroller.scrollHeight;
  $('scroll-down').hidden = atBottom();
}

function drawPermissions() {
  const nodes = [];
  for (const pending of pendingPermissions.values()) {
    const permissionSession = selected;
    const card = el('section', 'permission');
    const questionCard = pending.name === 'AskUserQuestion';
    card.setAttribute('aria-label', questionCard ? 'Вопрос от Claude' : 'Запрос разрешения');
    card.append(el('h3', '', questionCard ? 'Claude задаёт вопрос' : 'Разрешить действие: ' + pending.name));
    if (usingSsh() && pending.name.startsWith('mcp__')) {
      card.append(el('p', 'muted', snapshot.windowsSsh
        ? 'Аргументы получит коннектор на этом ПК. Результат будет передан в этот SSH-чат.'
        : 'Аргументы получит коннектор на Маке. Результат будет передан в этот SSH-чат.'));
    }
    const approvals = [];
    if (questionCard) {
      if (usingSsh()) card.append(el('p', 'muted', 'Ответ получит Claude на SSH-сервере. Не вводите пароли или ключи.'));
      let forSession = questionDrafts.get(permissionSession);
      if (!forSession) questionDrafts.set(permissionSession, forSession = new Map());
      let draft = forSession.get(pending.requestId);
      if (!draft) forSession.set(pending.requestId, draft = new Map());
      let questions = [];
      try { questions = JSON.parse(pending.detail).questions ?? []; } catch {}
      for (const question of questions) {
        const container = el('fieldset');
        container.append(el('legend', '', question.question));
        const options = question.options ?? [];
        const initial = draft.get(question.question);
        const controls = [];
        for (const option of options) {
          const input = el('input');
          input.type = question.multiSelect ? 'checkbox' : 'radio';
          input.name = pending.requestId + question.question;
          input.value = option.label;
          input.checked = initial?.choices.includes(option.label) ?? false;
          controls.push(input);
          const label = el('label');
          const text = el('span', 'question-option', option.label);
          if (option.description) text.append(el('small', 'muted', option.description));
          label.append(input, text);
          container.append(label);
        }
        const custom = el('input', 'field');
        custom.type = 'text';
        custom.ariaLabel = 'Свой ответ';
        custom.placeholder = 'Свой ответ';
        custom.maxLength = 4000;
        custom.value = initial?.custom ?? '';
        container.append(custom);
        const choices = () => [...container.querySelectorAll('input:checked')].map((input) => input.value);
        const save = () => draft.set(question.question, { choices: choices(), custom: custom.value });
        for (const control of controls) control.addEventListener('change', () => {
          if (!question.multiSelect) custom.value = '';
          save();
        });
        custom.addEventListener('input', () => {
          if (!question.multiSelect && custom.value.trim()) for (const control of controls) control.checked = false;
          save();
        });
        approvals.push([question.question, () => [...choices(), custom.value.trim()].filter(Boolean).join(', ')]);
        card.append(container);
      }
    } else card.append(el('pre', '', pending.detail));
    const buttons = el('div', 'actions');
    const answer = (approved) => guarded(() => invoke('permission', {
      id: permissionSession, requestId: pending.requestId, approved, answers: Object.fromEntries(approvals.map(([question, value]) => [question, value()])),
    }));
    buttons.append(action(questionCard ? 'Пропустить' : 'Отклонить', answer(false)));
    if (pending.rememberWebSearch) {
      const auto = action('Больше не спрашивать о веб-поиске', guarded(() => invoke('permission', {
        id: permissionSession, requestId: pending.requestId, approved: true, rememberWebSearch: true,
      })));
      card.append(el('p', 'muted', 'Разрешение действует только в этом чате до закрытия приложения.'));
      buttons.append(auto);
    }
    if (pending.canEnableFullAccess) {
      buttons.append(action('Полный доступ для чата…', guarded(() => invoke('requestBypass', {
        id: permissionSession, requestId: pending.requestId,
      }))));
    }
    buttons.append(action(questionCard ? 'Ответить' : 'Разрешить', answer(true), true));
    card.append(buttons);
    nodes.push(card);
  }
  permissionHost.replaceChildren(...nodes);
}

function revealRecord(id) {
  $('message-' + id)?.scrollIntoView({ block: 'center' });
}

async function select(id, { keepDraft = false, discardDraft = false, revealRecordId, refreshHistory = false } = {}) {
  if (!refreshHistory) closeCatalog();
  if (id === selected && id && !keepDraft && historyState !== 'error') {
    const sequence = viewSequence;
    if (revealRecordId) {
      if (historyState === 'loading') historyJumpRecord = revealRecordId;
      else revealRecord(revealRecordId);
    }
    await syncViewedSession(id);
    if (sequence === viewSequence && !dialog.open) prompt.focus({ preventScroll: true });
    return;
  }
  if (cancelPromptRecall && (id !== selected || refreshHistory)) {
    cancelPromptRecall();
    if (dialog.open) dialog.close();
  }
  if (id !== selected && queueEditor) {
    void dismissQueueEditor(true);
    if (dialog.open) dialog.close();
  }
  dictation.cancel();
  if (keepDraft || discardDraft) savedDrafts.delete(selected);
  else savedDrafts.set(selected, { text: prompt.value, files: draftFiles });
  if (keepDraft && id !== selected) {
    const displaced = savedDrafts.get(id)?.files ?? [];
    const held = new Set(draftFiles.map((file) => file.id));
    const unused = displaced.filter((file) => !held.has(file.id));
    if (unused.length) void guarded(() => invoke('releaseAttachments', unused.map((file) => file.id)))();
  }
  selected = id;
  const sequence = ++viewSequence;
  historyJumpRecord = revealRecordId;
  closeMenu();
  if (!refreshHistory) {
    notice(chatActionErrors.get(id));
    chatActionErrors.delete(id);
  }
  $('activity').hidden = true;
  cancelAnimationFrame(streamFrame);
  streamFrame = 0;
  $('stream').textContent = '';
  pendingPermissions = new Map();
  drawPermissions();
  resetRecords([]);
  if (!keepDraft) {
    const draft = savedDrafts.get(id);
    prompt.value = draft?.text ?? '';
    draftFiles = draft?.files ?? [];
  }
  savedDrafts.delete(id);
  drawAttachments();
  historyState = id ? 'loading' : 'ready';
  loadingEvents = [];
  showSidebar();
  showState();
  drawQueue();
  const reportView = syncViewedSession();
  if (id) {
    $('activity').textContent = 'Загрузка истории';
    $('activity').hidden = false;
    try {
      const [result] = await Promise.all([invoke('history', id), reportView]);
      if (sequence !== viewSequence) return;
      resetRecords(result.records);
      $('stream').textContent = result.partial;
      pendingPermissions = new Map(result.pending.map((request) => [request.requestId, request]));
      drawPermissions();
      historyState = 'ready';
      $('activity').hidden = true;
      const queued = loadingEvents;
      loadingEvents = [];
      for (const event of queued) onEvent(event);
    } catch (error) {
      if (sequence !== viewSequence) return;
      historyState = 'error';
      $('activity').textContent = 'Не удалось загрузить локальную историю.';
      notice(error.message);
    }
    if (sequence !== viewSequence) return;
    showState();
    follow(true);
    if (historyState === 'ready' && historyJumpRecord) revealRecord(historyJumpRecord);
    historyJumpRecord = undefined;
    void guarded(() => syncViewedSession(id))();
  } else await reportView;
  if (sequence === viewSequence) { maybeRefreshContext(); if (!dialog.open) prompt.focus(); }
}

async function syncViewedSession(explicitId = null) {
  const ids = new Set();
  if (!dialog.open && !app.classList.contains('shows-catalog')) {
    if (selected && historyState === 'ready') ids.add(selected);
    if (workbench.visibleSideId) ids.add(workbench.visibleSideId);
  }
  await invoke('viewSessions', [...ids]);
  if (!ids.size) return;
  const focused = document.hasFocus();
  await Promise.all(snapshot.sessions
    .filter((entry) => ids.has(entry.id) && entry.unread && (focused || entry.id === explicitId))
    .map((entry) => invoke('readSession', { id: entry.id, explicit: entry.id === explicitId })));
}

function updateIndex(value, initial = false) {
  if (snapshot.connection.provider !== value.connection.provider || snapshot.connection.alias !== value.connection.alias) {
    const grants = local.directoryGrants;
    local.directories = local.directories.filter((path) => !Object.hasOwn(grants, path));
    local.directoryGrants = {};
  }
  const nextRewinds = new Map();
  let selectedRewind;
  for (const { id, rewindRevision } of value.sessions) {
    if (!rewindRevision) continue;
    nextRewinds.set(id, rewindRevision.id);
    if (rewindRevisions.get(id) === rewindRevision.id) continue;
    contextReports.delete(id);
    usage.delete(id);
    if (selected === id) selectedRewind = rewindRevision;
  }
  rewindRevisions = nextRewinds;
  snapshot = value;
  if (snapshot.sidebar.archivedProjects.includes(local.cwd)) local.cwd = null;
  if (selectedRewind) {
    void guarded(() => select(selected, { keepDraft: true, revealRecordId: selectedRewind.recordId, refreshHistory: true }))();
  }
  if (forkPointButtons.size) {
    const reason = forkRestriction(current());
    if (reason !== forkPointRestriction) {
      forkPointRestriction = reason;
      for (const button of forkPointButtons) setForkPointAvailability(button, reason);
    }
  }
  if (dialog.open) refreshDialog?.();
  if (initial && !local.cwd) local.cwd = snapshot.cwd;
  showSidebar();
  showState();
  drawQueue();
  maybeRefreshContext();
}

function onEvent(event) {
  if (event.type === 'workbenchShortcut') {
    if (!dialog.open) openWorkbench(event.pane);
    return;
  }
  if (event.type === 'permissionDone') {
    const drafts = questionDrafts.get(event.id);
    drafts?.delete(event.requestId);
    if (!drafts?.size) questionDrafts.delete(event.id);
  }
  if (event.type === 'complete') questionDrafts.delete(event.id);
  if (event.type === 'openSession') {
    if (queueEditor) void dismissQueueEditor(true);
    if (dialog.open) dialog.close();
    void guarded(() => select(event.id))();
    return;
  }
  if (event.type === 'index') { observedIndex = true; updateIndex(event); workbench.onEvent(event); return; }
  if (event.type === 'invalidateContext') {
    contextReports.delete(event.id);
    if (event.dropUsage) usage.delete(event.id);
    if (event.id === selected) {
      showContext();
      if (event.refresh) maybeRefreshContext();
    }
    return;
  }
  workbench.onEvent(event);
  if (event.type === 'usage') usage.set(event.id, { percent: event.context, estimate: event.estimate === true });
  if (event.type === 'capabilities') caps.set(event.id, event.commands);
  if (event.id !== selected) return;
  if (historyState === 'loading') { loadingEvents.push(event); return; }
  const wasBottom = atBottom();
  if (event.type === 'record') {
    if (event.record.type === 'assistant' || event.record.type === 'error') {
      cancelAnimationFrame(streamFrame); streamFrame = 0;
      $('stream').textContent = '';
      $('activity').hidden = true;
    }
    drawRecord(event.record);
    showState();
  }
  if (event.type === 'recordUpdate' && recordMap.has(event.record.id)) {
    const previous = $('message-' + event.record.id);
    const node = recordView(event.record, openChatReference, chatMediaContext(event.id));
    node.querySelector('details').open = Boolean(previous.querySelector('details')?.open);
    previous.replaceWith(node);
    recordMap.set(event.record.id, event.record);
  }
  if (event.type === 'partial') {
    pendingStream = event.text;
    $('activity').hidden = true;
    if (!streamFrame) streamFrame = requestAnimationFrame(() => {
      streamFrame = 0;
      if (event.id !== selected) return;
      const followText = atBottom();
      $('stream').textContent = pendingStream;
      follow(followText);
    });
  }
  if (event.type === 'activity') {
    $('activity').textContent = event.text;
    $('activity').hidden = false;
  }
  if (event.type === 'permission') {
    pendingPermissions.set(event.pending.requestId, event.pending);
    drawPermissions();
  }
  if (event.type === 'permissionDone') {
    pendingPermissions.delete(event.requestId);
    drawPermissions();
  }
  if (event.type === 'usage') showState();
  if (event.type === 'complete') {
    cancelAnimationFrame(streamFrame); streamFrame = 0;
    $('stream').textContent = '';
    $('activity').hidden = true;
    let next = recordsHost.firstElementChild;
    for (const record of event.records) {
      drawRecord(record);
      const node = $('message-' + record.id);
      if (!node) continue;
      if (node !== next) recordsHost.insertBefore(node, next);
      next = node.nextElementSibling;
    }
    pendingPermissions.clear();
    drawPermissions();
  }
  if (event.type === 'storageError') notice('Не удалось сохранить историю на диске. Текущий ответ остаётся в окне.');
  follow(wasBottom);
}

function closeMenu(restore = false) {
  const previous = anchor;
  previous?.setAttribute('aria-expanded', 'false');
  anchor = undefined;
  sidebarMenuSignature = undefined;
  slashOpen = false;
  popover.hidden = true;
  workbench.setModal(dialog.open || app.classList.contains('shows-catalog'));
  if (restore) previous?.focus();
}

function menu(trigger, items, { align = 'start', down = false, width = 250, moveFocus = true } = {}) {
  if (anchor === trigger && !popover.hidden && !slashOpen) { closeMenu(); return; }
  closeMenu();
  anchor = trigger;
  trigger.setAttribute('aria-expanded', 'true');
  popover.replaceChildren(...items);
  popover.style.width = width + 'px';
  popover.hidden = false;
  workbench.setModal(true);
  positionMenu(trigger, { align, down });
  if (moveFocus) popover.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
}

function positionMenu(trigger, { align = 'start', down = false } = {}) {
  const button = trigger.getBoundingClientRect();
  const panel = popover.getBoundingClientRect();
  const left = align === 'end' ? button.right - panel.width : button.left;
  popover.style.left = Math.max(8, Math.min(left, innerWidth - panel.width - 8)) + 'px';
  let top = down ? button.bottom + 5 : button.top - panel.height - 7;
  if (top < 8 && !down) top = button.bottom + 5;
  popover.style.top = Math.max(8, Math.min(top, innerHeight - panel.height - 8)) + 'px';
}

function unavailable(label, glyph, reason) {
  const button = row(label, null, glyph, reason);
  button.disabled = true;
  return button;
}
const heading = (text) => el('div', 'heading', text);
const split = () => el('hr');
function item(label, fn, iconName, key) {
  return row(label, guarded(async () => { closeMenu(); await fn(); }), iconName, key);
}

function showFileMenu(trigger, cwd, path, { allowAttach = true } = {}) {
  const origin = viewSequence;
  const id = selected;
  const fileAction = (action) => async () => {
    if (origin !== viewSequence || !trigger.isConnected) return;
    const payload = { cwd, path, id, action };
    if (action === 'attach') await collectFiles('workspaceFileAction', payload);
    else {
      await invoke('workspaceFileAction', payload);
      if (origin === viewSequence) trigger.focus({ preventScroll: true });
    }
  };
  menu(trigger, [
    ...(allowAttach && !current().sideOf ? [item('Приложить к запросу', fileAction('attach'), 'file')] : []),
    ...(previewType(path) ? [item('Предпросмотр в браузере', () => {
      if (origin === viewSequence && trigger.isConnected) openProjectFilePreview(cwd, path, id);
    }, 'globe')] : []),
    ...(snapshot.nativeTextEditorAvailable ? [item('Открыть в текстовом редакторе', fileAction('openText'), 'edit')] : []),
    item(revealLabel(), fileAction('reveal'), 'folder'),
    heading('Копировать'),
    item('Абсолютный путь', fileAction('copyAbsolute')),
    item('Относительный путь', fileAction('copyRelative')),
    item('Имя файла', fileAction('copyName')),
  ], { align: 'end', down: true, width: 270 });
}
function selectedRow(label, fn, checked, index, description) {
  const button = item(label, fn, null, index);
  if (description) {
    button.classList.add('option');
    button.firstChild.append(el('span', 'subtext', description));
  }
  if (checked) {
    const mark = el('span', 'check keycap');
    mark.append(icon('check'));
    button.insertBefore(mark, index ? button.lastChild : null);
    button.setAttribute('aria-current', 'true');
  }
  return button;
}

function openDialog(title) {
  cancelPromptRecall?.();
  cancelHistoryPointRead?.();
  if (queueEditor) void dismissQueueEditor(true);
  closeMenu();
  refreshDialog = undefined;
  $('dialog-title').textContent = title;
  $('dialog-body').replaceChildren();
  if (!dialog.open) {
    const opener = document.activeElement;
    dialogFocusReturn = () => opener;
    dialog.showModal();
    workbench.setModal(true);
    void guarded(syncViewedSession)();
  }
  return $('dialog-body');
}
dialog.addEventListener('close', () => {
  if (dialog.open) return;
  cancelPromptRecall?.();
  cancelHistoryPointRead?.();
  if (queueEditor) void dismissQueueEditor(false);
  refreshDialog = undefined;
  void guarded(syncViewedSession)();
  workbench.setModal(!popover.hidden || app.classList.contains('shows-catalog'));
  const target = dialogFocusReturn?.();
  dialogFocusReturn = undefined;
  if (target?.isConnected) target.focus();
});
dialog.addEventListener('cancel', (event) => { if (queueEditor?.saving) event.preventDefault(); });
dialog.addEventListener('keydown', (event) => {
  if (!cancelPromptRecall || event.key !== 'Escape' || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  dialog.close();
});
$('dialog-close').onclick = () => { if (!queueEditor?.saving) dialog.close(); };

function info(title, text, extra) {
  const body = openDialog(title);
  body.append(el('p', 'dialog-body-text', text));
  if (extra) body.append(extra);
}

function settings() {
  const body = openDialog('Настройки');
  body.append(el('p', 'dialog-body-text', 'Выберите подключение для новых чатов. Старые чаты продолжат работу там, где были созданы.'));
  const form = el('form', 'connection-settings');
  const providerLabel = el('label', '', 'Подключение для новых чатов');
  const provider = el('select', 'field');
  provider.id = 'connection-provider';
  providerLabel.htmlFor = provider.id;
  for (const [value, text] of [['ssh', 'Мой сервер по SSH'], ['claudo', 'Клаудо']]) {
    if (value === 'ssh' && !snapshot.sshAvailable) continue;
    const option = el('option', '', text);
    option.value = value;
    provider.append(option);
  }
  provider.value = snapshot.connection.provider;
  const aliasLabel = el('label', '', snapshot.windowsSsh ? 'Алиас из %USERPROFILE%\\.ssh\\config' : 'Алиас SSH из ~/.ssh/config');
  const alias = el('input', 'field');
  alias.id = 'connection-ssh-alias';
  aliasLabel.htmlFor = alias.id;
  alias.value = snapshot.connection.alias;
  alias.placeholder = 'my-claude-server';
  alias.maxLength = 100;
  alias.autocomplete = 'off';
  alias.spellcheck = false;
  const aliasField = el('div', 'connection-field');
  const fullAccess = el('input');
  fullAccess.type = 'checkbox';
  fullAccess.id = 'connection-full-access';
  const fullAccessLabel = el('label');
  fullAccessLabel.append(fullAccess, ' Полный доступ по умолчанию для этого сервера');
  const fullAccessHint = el('p', 'dialog-body-text', snapshot.windowsSsh
    ? 'Команды PowerShell получат доступ к сети и файлам на этом ПК с вашими правами.'
    : 'Команды смогут обращаться к сети и файлам на Маке без песочницы проекта.');
  fullAccessHint.id = 'connection-full-access-hint';
  fullAccess.setAttribute('aria-describedby', fullAccessHint.id);
  aliasField.append(aliasLabel, alias);
  aliasField.append(fullAccessLabel, fullAccessHint);
  const label = el('label', '', 'API-ключ Клаудо');
  const input = el('input', 'field');
  input.id = 'provider-key';
  input.type = 'password';
  input.autocomplete = 'off';
  input.placeholder = snapshot.connected ? 'Ключ настроен' : 'sk-claudo-…';
  label.htmlFor = input.id;
  const errorLine = el('p', 'dialog-body-text');
  errorLine.role = 'alert';
  const save = el('button', 'action primary', 'Сохранить');
  save.type = 'submit';
  const actions = el('div', 'actions');
  actions.append(save);
  const keyField = el('div', 'connection-field');
  keyField.append(label, input);
  const refresh = () => {
    const ssh = provider.value === 'ssh';
    aliasField.hidden = !ssh;
    alias.required = ssh;
    keyField.hidden = ssh;
  };
  provider.onchange = refresh;
  const refreshFullAccess = () => {
    fullAccess.checked = snapshot.connection.fullAccessDefault === true && alias.value.trim() === snapshot.connection.alias;
  };
  alias.oninput = refreshFullAccess;
  refreshFullAccess();
  refresh();
  form.append(providerLabel, provider, aliasField, keyField, errorLine, actions);
  const linkLabel = el('label', '', 'Открывать ссылки из чата');
  const browser = el('select', 'field');
  browser.id = 'chat-browser-preference';
  linkLabel.htmlFor = browser.id;
  for (const [value, label] of [['ask', 'Спросить при открытии'], ['embedded', 'Во встроенном браузере'], ['system', 'В системном браузере']]) {
    const option = el('option', '', label);
    option.value = value;
    browser.append(option);
  }
  browser.value = linkPreference() || 'ask';
  browser.onchange = () => linkPreference(browser.value);
  const links = el('div', 'connection-field');
  links.append(linkLabel, browser);
  body.append(form, links);
  provider.focus();
  form.onsubmit = async (event) => {
    event.preventDefault();
    save.disabled = provider.disabled = alias.disabled = input.disabled = fullAccess.disabled = true;
    errorLine.textContent = '';
    try {
      if (provider.value === 'claudo' && input.value.trim()) await invoke('key', input.value.trim());
      if (!await invoke('connection', { provider: provider.value, alias: alias.value.trim(), fullAccessDefault: fullAccess.checked })) return;
      input.value = '';
      dialog.close();
      notice();
    } catch (error) { errorLine.textContent = error.message; (provider.value === 'ssh' ? alias : input).focus(); }
    finally { save.disabled = provider.disabled = alias.disabled = input.disabled = fullAccess.disabled = false; }
  };
}

async function chooseProject(extra = false) {
  const sequence = viewSequence;
  const target = selected;
  const ssh = extra && usingSsh();
  const base = current().cwd;
  if (ssh && !base) { notice('Сначала выберите основную папку проекта.'); return; }
  const picked = await invoke('chooseDirectory', ssh ? { project: false, sshExtra: { id: target, base } } : { project: !extra });
  if (sequence !== viewSequence) return;
  if (ssh) {
    if (!picked) return;
    if (target) await invoke('update', { id: target, directory: picked.path, directoryGrant: picked.token });
    else {
      local.directories = [...new Set([...local.directories, picked.path])];
      local.directoryGrants[picked.path] = picked.token;
      showState();
    }
    return;
  }
  const cwd = picked;
  if (!cwd) return;
  if (extra && selected) await invoke('update', { id: selected, directory: cwd });
  else if (extra && local.cwd) {
    if (cwd !== local.cwd && !local.directories.includes(cwd)) local.directories.push(cwd);
  } else {
    if (current().cwd !== cwd || selected) {
      local.cwd = cwd;
      local.directories = [];
      local.directoryGrants = {};
      await select(null, { keepDraft: true });
    }
  }
  showSidebar();
  showState();
}

async function changePreferences(patch) {
  if (selected) await invoke('update', { id: selected, ...patch });
  else {
    Object.assign(local, patch);
    if (patch.sshMode !== undefined) local.sshFullAccessOptOut = true;
    showState();
  }
}

function applyChatSetting(command, argument) {
  const value = argument.toLowerCase();
  if (command === 'model') {
    const model = sshModelAliases.get(value) ?? value;
    if (!models.has(model)) throw new Error('Выберите модель из списка /model или укажите opus, sonnet, haiku либо fable.');
    return changePreferences({ model });
  }
  if (value === 'status') {
    notice('Уровень усилий: ' + efforts.get(current().effort) + '.');
    return;
  }
  if (!efforts.has(value)) throw new Error('Укажите уровень усилий: low, medium, high, xhigh или max.');
  return changePreferences({ effort: value });
}

function modelsMenu() {
  const entry = current();
  menu($('model'), [
    ...[...models].map(([id, label], i) => {
      const button = selectedRow(label, () => changePreferences({ model: id }), entry.model === id, String(i + 1));
      if (i === 0) button.firstChild.append(' ', el('span', 'tag', 'По умолчанию'));
      return button;
    }),
    split(), item('Уровень усилий', () => menu($('model'), [heading('Уровень усилий'), ...[...efforts].map(([id, text]) => selectedRow(text, () => changePreferences({ effort: id }), entry.effort === id))], { align: 'end' }), null, efforts.get(entry.effort) + ' ›'),
    split(), item('Другие модели', () => invoke('open', 'pricing'), null, '›'),
    split(), heading('Быстрый режим'), unavailable('Включить быстрый режим', null, 'Недоступен'),
  ], { align: 'end', width: 330 });
}

async function enableFullAccess() {
  const sequence = viewSequence;
  if (selected) { await invoke('requestBypass', { id: selected }); return; }
  if (usingSsh() && snapshot.connection.fullAccessDefault && local.sshMode !== 'plan') {
    delete local.sshFullAccessOptOut;
    showState();
    return;
  }
  const cwd = local.cwd ?? await invoke('chooseDirectory', { project: true });
  if (!cwd || sequence !== viewSequence) return;
  local.cwd = cwd;
  showState();
  const directoryGrants = { ...local.directoryGrants };
  const id = await invoke('requestBypass', { draft: { ...local, directories: [...local.directories], directoryGrants } });
  if (id) for (const [path, token] of Object.entries(directoryGrants)) {
    if (local.directoryGrants[path] !== token) continue;
    delete local.directoryGrants[path];
    local.directories = local.directories.filter((value) => value !== path);
  }
  if (id && sequence === viewSequence) {
    delete local.sshFullAccessOptOut;
    await select(id, { keepDraft: true });
  }
}

function modesMenu() {
  if (usingSsh()) {
    const id = selected;
    const fullAccess = fullAccessEnabled();
    if (running()) {
      if (fullAccess) menu($('mode'), [item('Выключить полный доступ и остановить ответ',
        () => invoke('disableFullAccess', id))], { align: 'end', width: 340 });
      return;
    }
    menu($('mode'), [
      heading('Режим SSH'),
      ...[...sshModes].map(([id, [name, description]], i) => selectedRow(snapshot.windowsSsh && id === 'acceptEdits' ? 'Файлы проекта' : name, () => changePreferences({ sshMode: id }),
        !fullAccess && (current().sshMode ?? 'acceptEdits') === id, String(i + 1), snapshot.windowsSsh
          ? ['Искать и править текстовые файлы в разрешённых папках', 'Подтверждать каждую правку', 'Искать и читать файлы без правок'][i] : description)),
      split(), selectedRow('Полный доступ', () => fullAccess ? disableCurrentFullAccess() : enableFullAccess(),
        fullAccess, null, snapshot.windowsSsh ? 'Команды PowerShell с доступом к сети и файлам на этом ПК.'
          : 'Команды на Маке с доступом к сети и файлам без песочницы проекта.'),
    ], { align: 'end', width: 317 });
    return;
  }
  const sessionId = selected;
  const bypass = snapshot.bypass.includes(sessionId);
  const stopSearch = snapshot.autoWebSearch?.includes(sessionId)
    ? item('Снова спрашивать перед веб-поиском', () => invoke('stopAutoWebSearch', sessionId))
    : null;
  if (running()) {
    const options = [
      ...(bypass ? [item('Выключить полный доступ и остановить ответ', () => invoke('disableFullAccess', sessionId))] : []),
      ...(stopSearch ? [stopSearch] : []),
    ];
    if (options.length) menu($('mode'), options, { align: 'end', width: 340 });
    return;
  }
  menu($('mode'), [
    heading('Режим'),
    ...[...modes].map(([id, [name, description]], i) => selectedRow(name, () => changePreferences({ mode: id }), !bypass && current().mode === id, String(i + 1), description)),
    split(),
    selectedRow('Полный доступ', () => bypass ? invoke('disableFullAccess', sessionId) : enableFullAccess(),
      bypass, null, 'Без запросов разрешений в этом чате до выключения режима или закрытия приложения.'),
    ...(stopSearch ? [stopSearch] : []),
  ], { align: 'end', width: 317 });
}

function foldersMenu(trigger) {
  const distinct = [...new Set([local.cwd, ...snapshot.sidebar.registered, ...snapshot.sessions.map((entry) => entry.cwd)]
    .filter((cwd) => cwd && !snapshot.sidebar.archivedProjects.includes(cwd)))];
  menu(trigger, [
    heading('Рабочие папки'),
    ...distinct.map((cwd) => selectedRow(projectName(cwd), async () => {
      if (cwd === current().cwd) return;
      local.cwd = cwd; local.directories = [];
      await select(null, { keepDraft: true });
    }, current().cwd === cwd)),
    split(), item('Выбрать папку…', () => chooseProject(), 'folder'),
  ], { down: trigger === $('welcome-folder'), width: 246 });
}

function environment(trigger) {
  menu(trigger, [heading('Среда'), selectedRow('Этот компьютер', () => prompt.focus(), true, null, 'Claude Code запускается в выбранной папке')], { down: trigger === $('welcome-env'), width: 285 });
}

const shortcutHint = (key) => shortcutCaption(key, snapshot.windowsSsh);
const revealLabel = (folder = false) => (folder ? 'Показать папку' : 'Показать') +
  (snapshot.windowsSsh ? ' в Проводнике' : ' в Finder');

function shortcuts() {
  info('Комбинации клавиш', 'Enter — отправить · Shift+Enter — новая строка');
  const body = $('dialog-body');
  for (const [label, key] of [['Создать сессию', '⌘ N'], ['Поиск', '⌘ K'], ['Добавить вложение', '⌘ U'], ['Настройки', '⌘ ,'], ['Остановить ответ', 'Esc'], ['История запросов (в поле ввода)', 'Ctrl R'],
    ...(usingSsh() ? [['Восстановить переписку (при пустом поле)', 'Esc Esc']] : [])]) {
    const line = el('div', 'row'); line.append(el('span', '', label), el('span', 'keycap', shortcutHint(key))); body.append(line);
  }
}

function accountMenu() {
  menu($('account'), [
    heading(usingSsh() ? 'SSH · ' + sshAlias() : snapshot.connected ? 'Клаудо · Ключ настроен' : 'Клаудо · Подключение не настроено'),
    item('Настройки', settings, 'settings', shortcutHint('⌘ ,')), item('Комбинации клавиш', shortcuts, 'keyboard', shortcutHint('⌘ /')),
    item('Использование', showUsage, 'use'),
    item('Язык', () => info('Язык', 'Интерфейс приложения отображается на русском. Claude отвечает на языке запроса.'), 'list'),
    item('Помощь', () => invoke('open', 'docs'), 'help'),
    item('О приложении', about, 'info'), split(),
    item('Посмотреть тарифы', () => invoke('open', 'pricing'), 'up'),
    item('Документация по подключению', () => invoke('open', 'docs'), 'file'),
    ...(snapshot.version ? [heading(`Версия ${snapshot.version}`)] : []),
  ], { width: 285 });
}

function showUsage() {
  return usingSsh()
    ? info('Использование API', 'В режиме SSH запросы оплачиваются на аккаунте владельца сервера. Проверяйте расходы в Anthropic Console.')
    : invoke('open', 'cabinet');
}

function about() {
  const body = openDialog('Code Workbench');
  if (snapshot.version) body.append(el('p', 'dialog-body-text', `Версия ${snapshot.version}`));
  body.append(el('p', 'dialog-body-text', 'Локальный клиент Claude Code CLI. Подключается к Клаудо или к вашему серверу по SSH.'),
    action('Открыть документацию', guarded(() => invoke('open', 'docs'))));
}

function search() {
  const body = openDialog('Поиск по чатам');
  const query = el('input', 'field');
  query.placeholder = 'Название, папка или текст сообщения';
  query.ariaLabel = query.placeholder;
  const results = el('div', 'search-results');
  let generation = 0;
  let timer;
  async function render() {
    const ticket = ++generation;
    results.replaceChildren(el('p', 'muted', 'Ищу в локальной истории…'));
    try {
      const { results: found, unreadable } = await invoke('searchSessions', query.value);
      if (ticket !== generation || !results.isConnected || !dialog.open) return;
      results.replaceChildren(...found.map((entry) => {
        const button = row(entry.title, guarded(async () => {
          dialog.close();
          await select(entry.id);
          if (entry.recordId) $('message-' + entry.recordId)?.scrollIntoView({ block: 'center' });
        }), 'history', projectName(entry.cwd));
        if (entry.snippet) {
          const hint = el('span', 'subtext search-hit', entry.snippet);
          button.querySelector('span').append(hint);
        }
        return button;
      }));
      if (!found.length) results.append(el('p', 'dialog-body-text', 'Сессии не найдены.'));
      if (unreadable) results.append(el('p', 'dialog-body-text', 'Не удалось прочитать несколько локальных чатов.'));
    } catch (error) {
      if (ticket === generation) results.replaceChildren(el('p', 'dialog-body-text', error.message));
    }
  }
  query.oninput = () => { ++generation; clearTimeout(timer); timer = setTimeout(render, 160); };
  query.onkeydown = (event) => { if (event.key === 'Enter') results.querySelector('button')?.click(); };
  body.append(query, results);
  void render();
  query.focus();
}

function showPromptRecall() {
  const view = viewSequence;
  const id = selected;
  const cwd = current().cwd;
  const originalDraft = prompt.value;
  const body = openDialog('История запросов');
  const scope = el('select', 'field');
  scope.ariaLabel = 'Область поиска';
  for (const [value, label] of [['chat', 'Этот чат'], ['project', 'Этот проект'], ['all', 'Все проекты']]) {
    const option = el('option', '', label);
    option.value = value;
    option.disabled = value === 'chat' ? !id : value === 'project' && !cwd;
    scope.append(option);
  }
  scope.value = id ? 'chat' : cwd ? 'project' : 'all';
  const query = el('input', 'field');
  query.placeholder = 'Текст ранее отправленного запроса';
  query.ariaLabel = query.placeholder;
  query.maxLength = 250;
  const results = el('div', 'search-results');
  const status = el('p', 'dialog-body-text');
  status.setAttribute('role', 'status');
  status.hidden = true;
  body.append(el('p', 'dialog-body-text', originalDraft
    ? 'Выбранный запрос заменит текст черновика. Вложения останутся. Esc — сохранить черновик как есть.'
    : 'Выбранный запрос появится в поле ввода. Приложение не отправит его автоматически.'),
    scope, query, results, status);
  bindPickerNavigation(query, results);

  let timer;
  let requestId;
  let picking;
  function cancelRequest() {
    clearTimeout(timer);
    const previous = requestId;
    requestId = undefined;
    if (previous) void invoke('cancelPromptSearch', previous).catch(() => {});
  }
  function cleanup() {
    cancelRequest();
    if (cancelPromptRecall === cleanup) cancelPromptRecall = undefined;
  }
  cancelPromptRecall = cleanup;
  const isCurrent = () => cancelPromptRecall === cleanup && view === viewSequence &&
    results.isConnected && dialog.open;
  function showMessage(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  async function pick(candidate, ticket) {
    if (picking === ticket || !isCurrent() || requestId !== ticket) return;
    picking = ticket;
    try {
      const text = await invoke('savedPrompt', { id: candidate.id, recordId: candidate.recordId });
      if (!isCurrent() || requestId !== ticket) return;
      if (prompt.value !== originalDraft || dictation.active || submitting) {
        showMessage('Черновик изменился. Откройте поиск снова, чтобы не потерять новый текст.');
        return;
      }
      cleanup();
      dialog.close();
      prompt.value = text;
      prompt.setSelectionRange(text.length, text.length);
      prompt.dispatchEvent(new Event('input'));
      prompt.focus();
    } catch (error) { if (isCurrent() && requestId === ticket) showMessage(error.message); }
    finally { if (picking === ticket) picking = undefined; }
  }

  async function render() {
    if (!isCurrent()) return;
    const ticket = requestId = crypto.randomUUID();
    try {
      const answer = await invoke('searchPrompts', { id, cwd, scope: scope.value, query: query.value.slice(0, 250), requestId: ticket });
      if (!isCurrent() || requestId !== ticket || answer.cancelled) return;
      results.replaceChildren(...answer.results.map((entry) => {
        const button = row(entry.preview, () => void pick(entry, ticket), 'history');
        button.querySelector('span').append(el('span', 'subtext', entry.title + ' · ' + projectName(entry.cwd)));
        return button;
      }));
      showMessage(answer.unreadable ? 'Не удалось прочитать некоторые чаты.' : answer.results.length ? '' : 'Запросы не найдены.');
    } catch (error) { if (isCurrent() && requestId === ticket) showMessage(error.message); }
  }
  function refresh(delayed = false) {
    cancelRequest();
    results.replaceChildren();
    showMessage('Ищу в локальной истории…');
    if (delayed) timer = setTimeout(render, 150);
    else void render();
  }
  scope.onchange = () => refresh();
  query.oninput = () => refresh(true);
  for (const surface of [query, results]) surface.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || event.shiftKey || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = surface === query ? results.querySelector('button') : document.activeElement;
    if (!target || !results.contains(target)) return;
    event.preventDefault();
    target.click();
  });
  const control = (event) => {
    if (event.code !== 'KeyS' || !event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    const enabled = [...scope.options].filter((option) => !option.disabled);
    scope.value = enabled[(enabled.findIndex((option) => option.value === scope.value) + 1) % enabled.length].value;
    query.focus();
    refresh();
  };
  // Shortcuts stay inside this dialog instead of intercepting the workbench terminal.
  for (const surface of [scope, query, results]) surface.addEventListener('keydown', control);
  query.focus();
  refresh();
}

function resumableChats(ssh) {
  return snapshot.sessions.filter((entry) => (entry.provider === 'ssh') === ssh && !entry.sideOf &&
    (entry.resumable === true || entry.resumable === null || snapshot.active.includes(entry.id)));
}

function bindPickerNavigation(query, results) {
  query.onkeydown = (event) => {
    if (event.isComposing || !['Enter', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const first = results.querySelector('button:not(:disabled)');
    if (event.key === 'Enter') first?.click();
    else first?.focus();
  };
  results.onkeydown = (event) => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const buttons = [...results.querySelectorAll('button:not(:disabled)')];
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next = index + (event.key === 'ArrowDown' ? 1 : -1);
    if (next < 0) query.focus();
    else buttons[next]?.focus();
  };
}

function showResumePicker(project, ssh) {
  const body = openDialog(ssh ? 'Продолжить SSH-чат' : 'Продолжить чат Клаудо');
  const query = el('input', 'field');
  query.placeholder = 'Название чата или ID';
  query.ariaLabel = query.placeholder;
  const results = el('div', 'search-results');
  let allProjects = !project;
  let visibleSignature;
  const inScope = (entry) => !entry.archived && (allProjects || entry.cwd === project);
  const scope = action('Все проекты', () => {
    allProjects = !allProjects;
    scope.setAttribute('aria-pressed', String(allProjects));
    render();
  });
  scope.setAttribute('aria-pressed', String(allProjects));
  function render() {
    const term = query.value.trim().toLowerCase();
    const entries = resumableChats(ssh).filter((entry) => inScope(entry) &&
      (entry.title.toLowerCase().includes(term) || entry.id.includes(term)));
    entries.sort((a, b) => b.updated - a.updated);
    const visible = entries.slice(0, 60);
    const active = new Set(snapshot.active);
    const truncated = entries.length > visible.length;
    const signature = JSON.stringify([truncated, visible.map(({ id, title, cwd, sshAlias }) =>
      [id, title, cwd, sshAlias, active.has(id)])]);
    if (signature === visibleSignature) return;
    visibleSignature = signature;
    const focusedId = results.contains(document.activeElement) ? document.activeElement.title : null;
    const scrollTop = results.scrollTop;
    results.replaceChildren(...visible.map((entry) => {
      const state = active.has(entry.id) ? ' · Работает' : '';
      const button = row(entry.title, guarded(async () => {
        if (!resumableChats(ssh).some((chat) => chat.id === entry.id && inScope(chat))) {
          render();
          return;
        }
        dialog.close();
        await select(entry.id);
      }), 'history', [projectName(entry.cwd), entry.sshAlias, entry.id.slice(0, 8)].filter(Boolean).join(' · ') + state);
      button.title = entry.id;
      return button;
    }));
    if (!entries.length) results.append(el('p', 'dialog-body-text', 'Подходящие чаты не найдены.'));
    else if (truncated) results.append(el('p', 'dialog-body-text', 'Уточните поиск, чтобы увидеть остальные чаты.'));
    if (focusedId) ([...results.querySelectorAll('button')].find((button) => button.title === focusedId) ?? query)
      .focus({ preventScroll: true });
    results.scrollTop = scrollTop;
  }
  query.oninput = render;
  bindPickerNavigation(query, results);
  body.append(query);
  if (project) body.append(scope);
  body.append(results);
  refreshDialog = render;
  render();
  query.focus();
}

async function resumeChat(argument) {
  const project = current().cwd;
  const ssh = usingSsh();
  if (!argument) { showResumePicker(project, ssh); return true; }
  const entries = resumableChats(ssh);
  const byId = entries.find((entry) => entry.id === argument.toLowerCase());
  const matches = byId ? [byId] : entries.filter((entry) => !entry.archived &&
    (!project || entry.cwd === project) && entry.title === argument);
  if (matches.length !== 1) {
    notice(matches.length ? 'Нашлось несколько чатов с таким названием. Выберите нужный через /resume.'
      : 'В этом режиме чат с таким названием или ID не найден. Откройте /resume, чтобы выбрать чат.');
    return false;
  }
  await select(matches[0].id);
  return true;
}

async function requestFork(id, name, command, followUp, recordId) {
  const fork = await invoke('forkSession', { id, name, command, followUp, recordId });
  if (!fork) return null;
  if (!snapshot.sessions.some((entry) => entry.id === fork.id) ||
      (fork.followUpSent === false && !snapshot.forkDrafts?.[fork.id])) {
    const observed = snapshot;
    const latest = await invoke('load').catch(() => null);
    if (latest && snapshot === observed) updateIndex(latest);
  }
  return fork;
}

async function forkSession(id, name, command, recordId) {
  const sequence = viewSequence;
  const fork = await requestFork(id, name, command, undefined, recordId);
  if (!fork || sequence !== viewSequence) return;
  const skippedFolders = fork.skippedDirectories ? ' Недоступные дополнительные папки не перенесены.' : '';
  if (!snapshot.sessions.some((entry) => entry.id === fork.id)) notice('Форк создан, но список чатов не обновился.' + skippedFolders);
  else if (dictation.active) notice('Форк создан. Откройте его в списке чатов.' + skippedFolders);
  else await select(fork.id);
  if (selected === fork.id && skippedFolders) notice('Форк создан.' + skippedFolders);
}

async function forkInBackground(id, text) {
  const originView = viewSequence;
  const fork = await requestFork(id, undefined, 'fork', text);
  if (!fork) return;
  const wasIndexed = snapshot.sessions.some((entry) => entry.id === fork.id);
  const skippedFolders = fork.skippedDirectories ? ' Недоступные дополнительные папки не перенесены.' : '';
  if (!text) {
    if (viewSequence === originView) notice((wasIndexed ? 'Форк создан. Откройте его в списке чатов.'
      : 'Форк создан, но список чатов не обновился.') + skippedFolders);
    return;
  }
  if (fork.followUpSent) {
    if (viewSequence === originView) notice('Форк создан. Запрос добавлен в ветку.' + skippedFolders);
    return;
  }
  if (!fork.queued && snapshot.forkDrafts?.[fork.id]) {
    const draft = await invoke('forkDraft', { id: fork.id }).catch(() => null);
    const occupied = selected === fork.id
      ? dictation.active || submitting || draftFiles.length > 0
      : Boolean(savedDrafts.get(fork.id)?.files.length);
    if (typeof draft === 'string' && !occupied && restoreDraftText(fork.id, draft)) {
      mirroredForkDrafts.set(fork.id, draft);
      if (selected === fork.id) drawQueue();
    }
  }
  chatActionError(fork.id, new Error('Форк создан, но запрос не отправлен. ' + fork.followUpError), originView);
}

async function forkFromMenu(id, recordId) {
  const originView = viewSequence;
  chatActionErrors.delete(id);
  try { await forkSession(id, undefined, undefined, recordId); }
  catch (error) { chatActionError(id, error, originView); }
}

function forkPointChoices(records, eligibleIds) {
  const points = [];
  let question = '';
  function excerpt(text) {
    const line = text.replace(/\s+/gu, ' ').trim();
    return line.length > 120 ? line.slice(0, 119) + '…' : line;
  }
  for (const record of records) {
    if (record.type === 'user') question = record.text ?? '';
    if (record.type !== 'assistant' || !(eligibleIds ? eligibleIds.has(record.id) : record.sshForkPoint || record.nativeForkPoint)) continue;
    const answer = record.text ?? '';
    points.push({ recordId: record.id, number: points.length + 1, question: excerpt(question), answer: excerpt(answer),
      searchText: (question + '\n' + answer).toLowerCase() });
  }
  return points.reverse();
}

async function rewindFromMenu(id, recordId) {
  const originView = viewSequence;
  const prior = snapshot.sessions.find((entry) => entry.id === id)?.rewindRevision?.id;
  try {
    const result = await invoke('rewindSession', { id, recordId });
    if (result === 'cancelled') return;
    if (snapshot.rewinding.includes(id) || snapshot.sessions.find((entry) => entry.id === id)?.rewindPending ||
        (result === 'saved' && snapshot.sessions.find((entry) => entry.id === id)?.rewindRevision?.id === prior)) {
      const observed = snapshot;
      const next = await invoke('load').catch(() => null);
      if (next && snapshot === observed) { updateIndex(next); workbench.onEvent({ type: 'index' }); }
    }
    if (selected === id) notice(result === 'saved' ? 'Переписка восстановлена. Файлы не изменились.' : 'История не изменилась.');
  } catch (error) { chatActionError(id, error, originView); }
}

function openRewind(entry = current()) {
  if (entry.rewindPending) return rewindFromMenu(entry.id);
  showForkPointPicker(entry.id, { rewind: true });
}

async function copyChatResponse(id, number) {
  const view = viewSequence;
  const { copied, choices, recordId } = await invoke('copyResponse', { id, number });
  if (view !== viewSequence || selected !== id) return copied === true;
  if (copied) { notice('Ответ скопирован.'); return; }
  const body = openDialog('Скопировать ответ');
  const results = el('div', 'search-results');
  const status = el('p', 'dialog-body-text');
  status.setAttribute('role', 'status');
  status.hidden = true;
  let saving = false;
  let selectedPart;
  const options = [];
  async function pick(part, destination) {
    if (saving) return;
    saving = true;
    status.hidden = true;
    try {
      const result = await invoke('copyResponse', { id, number, recordId, part, destination });
      if (!result.copied && !result.saved) return;
      if (results.isConnected && dialog.open) dialog.close();
      if (view === viewSequence) notice(result.saved ? 'Файл сохранён.' : 'Скопировано.');
    } catch (error) {
      if (results.isConnected) { status.textContent = error.message; status.hidden = false; }
      else chatActionError(id, error, view);
    } finally { saving = false; }
  }
  function addChoice(label, part, preview) {
    const button = row(label, () => void pick(part, 'clipboard'), part === undefined ? 'chat' : 'file');
    if (preview) button.querySelector('span').append(el('span', 'subtext search-hit', preview));
    button.onfocus = () => { selectedPart = part; };
    options.push({ button, part });
    results.append(button);
  }
  addChoice('Ответ целиком');
  choices.forEach(({ kind, preview }, part) => addChoice((kind === 'code' ? 'Блок кода' : 'Цитата') + ' ' + (part + 1), part, preview));
  results.onkeydown = (event) => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const index = options.findIndex(({ button }) => button === document.activeElement);
    if (index < 0) return;
    if (event.code === 'KeyW') {
      event.preventDefault();
      void pick(options[index].part, 'file');
      return;
    }
    const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: options.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    options[next]?.button.focus();
  };
  body.append(el('p', 'dialog-body-text', 'Выберите, что скопировать. Чтобы сохранить выбранный фрагмент, нажмите W.'),
    results, status, action('Сохранить в файл…', () => void pick(selectedPart, 'file')));
  options[0].button.focus();
}

function showForkPointPicker(id, { rewind = false, prefixCompact = false } = {}) {
  const pointKind = prefixCompact ? 'compact' : rewind ? 'rewind' : null;
  const title = prefixCompact ? 'Сжать до выбранного ответа' : rewind ? 'Восстановить переписку' : 'Форк с выбранного ответа';
  const body = openDialog(title);
  const focus = prefixCompact ? el('input', 'field') : undefined;
  if (focus) {
    focus.placeholder = 'Что сохранить в резюме (необязательно)';
    focus.ariaLabel = focus.placeholder;
    focus.maxLength = 4000;
    focus.id = 'compact-prefix-focus';
  }
  const query = el('input', 'field');
  query.placeholder = 'Поиск по вопросам и ответам';
  query.ariaLabel = query.placeholder;
  const status = el('p', 'dialog-body-text');
  status.setAttribute('role', 'status');
  status.hidden = true;
  const results = el('div', 'search-results');
  if (!pointKind) results.append(el('p', 'muted', 'Загрузка сохранённых ответов…'));
  body.append(el('p', 'dialog-body-text', prefixCompact
    ? 'Claude сожмёт контекст до этого ответа включительно. Поздние сообщения останутся дословно. Файлы не изменятся.'
    : rewind ? 'Выберите ответ, после которого продолжить этот чат. Файлы проекта не изменятся.'
      : 'В ветку попадут сообщения до выбранного ответа включительно.'), ...(focus ? [focus] : []), query, status, results);
  bindPickerNavigation(query, results);
  query.focus();
  const sourceRestriction = () => {
    const source = snapshot.sessions.find((entry) => entry.id === id);
    if (!source) return 'Исходный чат больше недоступен.';
    if (pointKind && source.rewindPending) return 'Сначала проверьте возврат командой /rewind.';
    return pointKind ? rewindRestriction(source) : forkRestriction(source);
  };
  let points;
  let restriction;
  let loadError = '';
  let loadRevision = 0;
  let limit = 60;
  const moreFocus = Symbol();
  let moreButton;
  function updateAvailability(force = false) {
    const reason = sourceRestriction();
    if (!force && reason === restriction) return;
    restriction = reason;
    status.textContent = reason || loadError;
    status.hidden = !status.textContent;
    if (reason && results.contains(document.activeElement) && document.activeElement.dataset.forkPoint) query.focus();
    for (const button of results.querySelectorAll('button[data-fork-point]')) setForkPointAvailability(button, reason);
  }
  function render(focusId, keepScroll = false) {
    if (!points) return;
    const scrollTop = results.scrollTop;
    const term = query.value.trim().toLowerCase();
    const matches = term ? points.filter((point) => point.searchText.includes(term)) : points;
    moreButton = undefined;
    results.replaceChildren(...matches.slice(0, limit).map(({ recordId, number, question, answer }) => {
      const button = row(question || answer || 'Сохранённый ответ', () => {
        if (sourceRestriction()) { updateAvailability(); return; }
        dialog.close();
        if (prefixCompact) {
          const view = viewSequence;
          void invoke('compact', { id, recordId, focus: focus.value.trim() }).catch((error) => chatActionError(id, error, view));
        } else if (rewind) void rewindFromMenu(id, recordId);
        else void forkFromMenu(id, recordId);
      }, pointKind ? 'history' : 'layers', 'Точка ' + number);
      button.dataset.forkPoint = recordId;
      if (question && answer) button.querySelector('span').append(el('span', 'subtext search-hit', answer));
      return button;
    }));
    if (!points.length) results.append(el('p', 'dialog-body-text', prefixCompact ? 'В активном контексте нет ответов, до которых можно сжать историю.'
      : rewind ? 'В активном контексте нет более ранних ответов для возврата.' : 'В этом чате пока нет подтверждённых точек форка.'));
    else if (!matches.length) results.append(el('p', 'dialog-body-text', 'Подходящие ответы не найдены.'));
    else if (matches.length > limit) {
      moreButton = action('Показать ещё', () => {
        const firstNew = matches[limit].recordId;
        limit += 60;
        render(firstNew);
      });
      results.append(moreButton);
    }
    updateAvailability(true);
    if (focusId) {
      const target = focusId === moreFocus ? moreButton
        : [...results.querySelectorAll('button:not(:disabled)')].find((button) => button.dataset.forkPoint === focusId);
      (target ?? query).focus({ preventScroll: keepScroll });
    }
    if (keepScroll) results.scrollTop = scrollTop;
  }
  async function load() {
    if (pointKind && sourceRestriction()) return;
    const revision = ++loadRevision;
    const isCurrent = () => revision === loadRevision && results.isConnected && dialog.open;
    let stop;
    let requestId;
    if (pointKind) {
      cancelHistoryPointRead?.();
      requestId = crypto.randomUUID();
      stop = () => {
        if (cancelHistoryPointRead === stop) cancelHistoryPointRead = undefined;
        void invoke('cancelHistoryPoints', { id, requestId, kind: pointKind }).catch(() => {});
      };
      cancelHistoryPointRead = stop;
      points = undefined;
      loadError = 'Проверяем доступные точки на SSH-сервере…';
      if (results.contains(document.activeElement)) query.focus();
      results.replaceChildren();
      updateAvailability(true);
    }
    try {
      const { records, recordIds } = pointKind ? await invoke('historyPoints', { id, requestId, kind: pointKind }) : await invoke('history', id);
      if (!isCurrent()) return;
      points = forkPointChoices(records, pointKind ? new Set(recordIds) : undefined);
      loadError = '';
      const active = document.activeElement;
      render(active === moreButton ? moreFocus : results.contains(active) ? active.dataset.forkPoint : undefined, true);
    } catch (error) {
      if (!isCurrent()) return;
      if (!points) results.replaceChildren(...(pointKind ? [action('Повторить проверку', () => void load())] : []));
      loadError = error.message || 'Не удалось прочитать сохранённые ответы.';
      updateAvailability(true);
    } finally {
      if (stop && cancelHistoryPointRead === stop) cancelHistoryPointRead = undefined;
    }
  }
  refreshDialog = () => {
    const wasRestricted = Boolean(restriction);
    updateAvailability();
    if (!wasRestricted && restriction && pointKind) {
      loadRevision++;
      cancelHistoryPointRead?.();
      points = undefined;
      loadError = '';
      if (results.contains(document.activeElement)) query.focus();
      results.replaceChildren();
    }
    if (wasRestricted && !restriction) void load();
  };
  query.oninput = () => { limit = 60; render(); };
  updateAvailability();
  void load();
}

function queueBlocksFork(entry) {
  const head = snapshot.queues[entry.id]?.[0];
  return Boolean(head && !head.error);
}

function rewindRestriction(entry) {
  const { id } = entry;
  if (snapshot.rewinding.includes(id)) return 'Дождитесь проверки возврата.';
  if (snapshot.active.includes(id) || snapshot.forking.includes(id) || snapshot.queues[id]?.length) {
    return 'Дождитесь завершения работы чата и очистите очередь.';
  }
  return !entry.resumable ? 'Сначала начните разговор в этом чате.' : '';
}

function forkRestriction(entry) {
  if (snapshot.rewinding.includes(entry.id) || entry.rewindPending) return 'Сначала проверьте возврат командой /rewind.';
  if (entry.resumable === null) return 'Сначала проверьте историю на сервере через /context.';
  if (!entry.resumable) return 'Сначала начните разговор в этом чате.';
  if (snapshot.active.includes(entry.id) || queueBlocksFork(entry) || snapshot.forking.includes(entry.id)) {
    return 'Дождитесь завершения работы чата и отправки очереди.';
  }
  return '';
}

function setForkPointAvailability(button, reason) {
  button.disabled = Boolean(reason);
  button.title = reason || button.ariaLabel;
}

function sessionMenuSignature(entry) {
  const { id, title, cwd, pinned, unread, outcome, archived, parentId, resumable } = entry;
  return JSON.stringify([title, cwd, pinned, unread, outcome, archived, parentId, resumable,
    snapshot.active.includes(id), snapshot.forking.includes(id), snapshot.rewinding.includes(id), entry.rewindPending, Boolean(snapshot.queues[id]?.length), queueBlocksFork(entry), entry.forkOrigin, Boolean(forkSource(entry))]);
}

function forkSource(entry) {
  const sourceId = entry.forkOrigin?.sessionId;
  if (!sourceId || sourceId === entry.id) return;
  return snapshot.sessions.find((item) => item.id === sourceId);
}

async function openForkSource(entry) {
  const source = forkSource(entry);
  if (!source) { notice('Исходный чат больше недоступен.'); return; }
  await select(source.id, { revealRecordId: entry.forkOrigin.recordId });
}

function showRenameDialog(entry) {
  const body = openDialog('Переименовать чат');
  const form = el('form');
  const input = el('input', 'field');
  input.value = entry.title;
  input.required = true;
  input.maxLength = 120;
  input.ariaLabel = 'Название чата';
  const status = el('p', 'dialog-body-text');
  status.setAttribute('role', 'status');
  status.hidden = true;
  const save = el('button', 'action primary', 'Сохранить');
  const buttons = el('div', 'actions');
  buttons.append(save);
  form.append(input, status, buttons);
  form.onsubmit = guarded(async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    status.hidden = false;
    status.textContent = 'Сохраняю название…';
    const title = input.value;
    input.disabled = save.disabled = true;
    try {
      await invoke('renameChat', { id: entry.id, title });
      if (form.isConnected && dialog.open) dialog.close();
    } catch (error) {
      if (!form.isConnected || !dialog.open) chatActionError(entry.id, error);
      else {
        status.textContent = error.message;
        input.disabled = save.disabled = false;
        input.focus();
      }
    }
  });
  body.append(form);
  input.select();
  input.focus();
}

function showChatExport(id) {
  const body = openDialog('Экспортировать чат');
  const description = el('p', 'dialog-body-text', 'Экспортируются сообщения и названия вложений без файлов и журналов инструментов.');
  const status = el('p', 'dialog-body-text');
  status.setAttribute('role', 'status');
  status.hidden = true;
  const controls = el('div', 'actions');
  const save = action('Сохранить в файл', () => void run('file'), true);
  const copy = action('Скопировать текст', () => void run('clipboard'));
  async function run(destination) {
    if (save.disabled) return;
    save.disabled = copy.disabled = true;
    status.hidden = true;
    try {
      if (!await invoke('exportChat', { id, destination })) return;
      if (controls.isConnected && dialog.open) dialog.close();
      if (selected === id) notice(destination === 'file' ? 'Переписка сохранена.' : 'Переписка скопирована.');
    } catch (error) {
      if (controls.isConnected && dialog.open) {
        status.hidden = false;
        status.textContent = error.message;
      } else chatActionError(id, error);
    } finally { save.disabled = copy.disabled = false; }
  }
  controls.append(copy, save);
  body.append(description, status, controls);
  save.focus();
}

function sessionMenu(trigger, entry = current()) {
  if (!entry.id) return;
  const active = snapshot.active.includes(entry.id);
  const forkUnavailable = forkRestriction(entry);
  const rewindUnavailable = rewindRestriction(entry);
  const rewindLabel = entry.rewindPending ? 'Проверить возврат' : 'Восстановить переписку…';
  const flags = (patch) => invoke('sessionFlags', { id: entry.id, ...patch });
  menu(trigger, [
    item(entry.pinned ? 'Открепить' : 'Закрепить', () => flags({ pinned: !entry.pinned }), 'pin'),
    item(entry.unread ? 'Отметить как прочитанное' : 'Отметить как непрочитанное', () => flags({ unread: !entry.unread }), 'chat'),
    ...(!active ? [item(entry.outcome === 'done' ? 'Снять отметку о выполнении' : 'Отметить как выполненное', () => flags({ done: entry.outcome !== 'done' }), 'check')] : []),
    split(),
    item('Переименовать', () => showRenameDialog(entry), 'edit'),
    item('Экспортировать чат', () => showChatExport(entry.id)),
    forkUnavailable ? unavailable('Создать форк', 'layers', forkUnavailable) : item('Создать форк', () => forkFromMenu(entry.id), 'layers'),
    forkUnavailable ? unavailable('Форк с выбранного ответа…', 'history', forkUnavailable)
      : item('Форк с выбранного ответа…', () => showForkPointPicker(entry.id), 'history'),
    rewindUnavailable ? unavailable(rewindLabel, 'history', rewindUnavailable) : item(rewindLabel, () => openRewind(entry), 'history'),
    ...(entry.forkOrigin ? [forkSource(entry)
      ? item('Перейти к исходному чату', () => openForkSource(entry), 'history')
      : unavailable('Исходный чат недоступен', 'history', 'Исходный чат больше недоступен.')] : []),
    item(revealLabel(true), () => invoke('workspaceReveal', { cwd: entry.cwd, path: '' }), 'folder'),
    ...(!entry.archived ? [
      item('Переместить в раздел', () => moveSession(entry, flags), 'list'),
      item('Вложить в чат', () => nestSession(entry, flags), 'layers'),
    ] : []),
    ...(!active ? [item(entry.archived ? 'Вернуть из архива' : 'Архивировать', async () => {
      const archived = !entry.archived;
      await flags({ archived });
      if (archived && selected === entry.id) await select(null);
    }, 'archive')] : []),
    item('Удалить из списка', async () => {
      const removed = await invoke('remove', entry.id);
      if (!removed) return;
      const files = selected === entry.id ? draftFiles : savedDrafts.get(entry.id)?.files ?? [];
      savedDrafts.delete(entry.id);
      mirroredForkDrafts.delete(entry.id);
      contextRequests.delete(entry.id);
      chatActionErrors.delete(entry.id);
      if (selected === entry.id) await select(null, { discardDraft: true });
      if (files.length) await invoke('releaseAttachments', files.map((file) => file.id));
    }, 'trash'),
  ], { down: true });
  if (anchor === trigger && trigger.dataset.sessionId === entry.id) sidebarMenuSignature = sessionMenuSignature(entry);
}

function moveSession(entry, flags) {
  const body = openDialog('Переместить в раздел');
  const move = async (section) => { await flags({ section }); dialog.close(); };
  body.append(row('Без раздела', guarded(() => move('')), 'folder'));
  for (const name of projectSections(snapshot.sessions, entry.cwd)) body.append(row(name, guarded(() => move(name)), 'list'));
  const form = el('form', 'session-section-form');
  const input = el('input', 'field');
  input.placeholder = 'Название нового раздела';
  input.ariaLabel = input.placeholder;
  input.maxLength = 60;
  input.required = true;
  const save = el('button', 'action primary', 'Создать раздел');
  save.type = 'submit';
  form.append(input, save);
  form.onsubmit = guarded(async (event) => {
    event.preventDefault();
    if (input.value.trim()) await move(input.value.trim());
  });
  body.append(form);
  input.focus();
}

function nestSession(entry, flags) {
  const body = openDialog('Вложить в чат');
  const candidates = possibleParents(snapshot.sessions, entry);
  const move = (parentId) => guarded(async () => { await flags({ parentId }); dialog.close(); });
  if (entry.parentId) body.append(row('Убрать вложенность', move(null), 'up'));
  if (!candidates.length) body.append(el('p', 'muted', 'В этом проекте нет других подходящих чатов.'));
  else for (const candidate of candidates) body.append(row(candidate.title, move(candidate.id), 'chat'));
}

function archivedChats() {
  const body = openDialog('Архив чатов');
  const entries = snapshot.sessions.filter((entry) => entry.archived && !snapshot.sidebar.archivedProjects.includes(entry.cwd));
  if (!entries.length) body.append(el('p', 'muted', 'Нет архивных чатов.'));
  for (const entry of entries) {
    body.append(row(entry.title, guarded(async () => { dialog.close(); await select(entry.id); }), 'archive', projectName(entry.cwd)));
  }
}

function archivedProjects() {
  const body = openDialog('Архив проектов');
  const render = () => {
    const hadFocus = body.contains(document.activeElement);
    body.replaceChildren();
    const paths = snapshot.sidebar.archivedProjects;
    if (!paths.length) body.append(el('p', 'muted', 'Нет архивных проектов.'));
    for (const path of paths) {
      const restore = row(projectName(path), guarded(() => invoke('archiveSidebarProject', { path, archived: false })), 'archive', 'Вернуть');
      restore.title = path;
      restore.ariaLabel = 'Вернуть проект «' + projectName(path) + '» из архива';
      body.append(restore);
    }
    if (hadFocus) (body.querySelector('button') ?? $('dialog-close')).focus({ preventScroll: true });
  };
  refreshDialog = render;
  render();
}

function outline() {
  const body = openDialog('Сообщения сессии');
  for (const record of recordMap.values()) {
    if (!['user', 'assistant'].includes(record.type)) continue;
    body.append(row((record.text || 'Вложение').slice(0, 110), () => {
      dialog.close();
      $('message-' + record.id)?.scrollIntoView({ block: 'start' });
    }));
  }
}

async function artifacts() {
  const body = openDialog('Артефакты');
  const holder = el('div', 'search-results');
  holder.append(el('p', 'muted', 'Загружаю артефакты…'));
  body.append(holder);
  try {
    const { results, unreadable } = await invoke('listArtifacts');
    if (!holder.isConnected) return;
    holder.replaceChildren();
    for (const item of results) {
      const button = row(projectName(item.path), guarded(async () => {
        const panel = openDialog(projectName(item.path));
        panel.append(el('p', 'muted', item.path));
        const menu = el('div', 'actions');
        menu.append(action('Все артефакты', () => void artifacts()), action('Открыть в чате', guarded(async () => {
          dialog.close();
          await select(item.id);
          const message = $('message-' + item.recordId);
          if (message) { message.querySelector('details').open = true; message.scrollIntoView({ block: 'center' }); }
        })));
        const preview = el('div', 'artifact-preview');
        panel.append(menu, preview);
        try {
          const result = await invoke('workspacePreview', { cwd: item.cwd, path: item.path });
          if (!preview.isConnected) return;
          if (typeof result.text === 'string') preview.append(el('pre', 'workbench-code', result.text));
          else preview.append(el('p', 'muted', result.binary ? 'Двоичный файл.' : 'Файл слишком большой для предпросмотра.'));
          menu.append(action(revealLabel(), guarded(() => invoke('workspaceReveal', { cwd: item.cwd, path: item.path }))));
        } catch (error) { preview.append(el('p', 'muted', error.message)); }
      }), 'file', item.title);
      button.title = item.path;
      holder.append(button);
    }
    if (!results.length) holder.append(el('p', 'dialog-body-text', 'Здесь появятся файлы, которые Claude создал или изменил в ваших чатах.'));
    if (unreadable) holder.append(el('p', 'muted', 'Некоторые чаты не удалось прочитать.'));
  } catch (error) { holder.replaceChildren(el('p', 'dialog-body-text', error.message)); }
}

function closeCatalog(read = false) {
  const wasOpen = app.classList.contains('shows-catalog');
  $('catalog-page').hidden = true;
  app.classList.remove('shows-catalog');
  $('plugins').removeAttribute('aria-current');
  workbench.setModal(dialog.open || !popover.hidden);
  if (wasOpen) void guarded(() => syncViewedSession(read ? selected : null))();
}

function plugins() {
  closeMenu();
  dictation.cancel();
  $('catalog-page').hidden = false;
  app.classList.add('shows-catalog');
  $('plugins').setAttribute('aria-current', 'page');
  workbench.setModal(true);
  void guarded(syncViewedSession)();
  catalogView.open();
}

async function captureBrowserAttachment(tab) {
  const { cwd, id } = current();
  if (!cwd || current().sideOf) return;
  if (draftFiles.length >= 12) { notice('В черновике уже 12 вложений. Удалите одно перед съёмкой.'); return; }
  const origin = viewSequence;
  try { await collectFiles('captureBrowserImage', { tab, cwd, id }); }
  catch (error) {
    if (viewSequence === origin) notice(error.message || 'Не удалось снять страницу.');
  }
}

let collectingFiles;
async function collectFiles(method, payload) {
  const sequence = viewSequence;
  const limit = 12 - draftFiles.length;
  if (!limit) { notice('В черновике уже 12 вложений. Удалите одно, чтобы добавить файл.'); return; }
  if (collectingFiles === sequence) { notice('Дождитесь добавления предыдущих файлов.'); return; }
  collectingFiles = sequence;
  try {
    if (method === 'chooseAttachments') payload = { id: selected, cwd: current().cwd, limit };
    if (method === 'dropAttachments') {
      if (payload.length > limit) notice('В черновик поместятся только первые файлы: ' + limit + '.');
      payload = { id: selected, cwd: current().cwd, files: payload.slice(0, limit) };
    }
    const result = await invoke(method, payload);
    const files = Array.isArray(result) ? result : [result];
    const available = sequence === viewSequence ? 12 - draftFiles.length : 0;
    if (sequence === viewSequence) {
      draftFiles = [...draftFiles, ...files.slice(0, available)];
      drawAttachments();
      prompt.focus();
    }
    if (files.length > available) await invoke('releaseAttachments', files.slice(available).map((file) => file.id));
  } finally {
    if (collectingFiles === sequence) collectingFiles = undefined;
  }
}

function listCommands() {
  const ssh = usingSsh();
  const available = ssh ? sshComposerCommands : [...new Set([...composerCommands, ...(caps.get(selected) ?? [])])];
  const query = prompt.value.startsWith('/') ? prompt.value.slice(1).trim() : '';
  const matches = available.filter((command) => command.includes(query));
  const entries = ssh ? matches : matches.slice(0, Math.max(14, composerCommands.length));
  if (!entries.length) { closeMenu(); return; }
  if (anchor === prompt) closeMenu();
  menu(prompt, [heading('Команды Claude Code'), ...entries.map((name) => item('/' + name, () => { prompt.value = '/' + name + ' '; updateComposer(); prompt.focus(); }, 'slash'))], { width: 270, moveFocus: false });
  slashOpen = true;
}

async function sshSkills() {
  const sequence = viewSequence;
  const cwd = current().cwd;
  if (!cwd) { notice('Сначала выберите рабочую папку.'); return; }
  const skills = await invoke('sshSkills', { id: selected, cwd });
  if (sequence !== viewSequence) return;
  const body = openDialog('Навыки для SSH');
  body.append(el('p', 'dialog-body-text', 'Выберите навык. Текст отправится на сервер только после подтверждения.'));
  const list = el('div', 'search-results');
  if (!skills.length) list.append(el('p', 'muted', 'Нет доступных SKILL.md. Добавьте навык в проект или включите установленный плагин.'));
  for (const skill of skills) {
    list.append(row('/' + skill.id, () => {
      const draft = prompt.value.trim();
      prompt.value = '/' + skill.id + ' ' + (draft === '/skill' ? '' : draft);
      dialog.close();
      updateComposer();
      prompt.focus();
    }, 'plug', skill.source));
  }
  body.append(list);
}

function sshConnectors() {
  if (!selected) { notice('Сначала откройте SSH-чат.'); return; }
  const id = selected;
  const body = openDialog('Коннекторы SSH-чата');
  const signature = () => JSON.stringify([current().sshConnectors, current().sshStdioConnectors,
    snapshot.connectors, snapshot.stdioConnectors]);
  const rendered = signature();
  refreshDialog = () => { if (selected === id && signature() !== rendered) sshConnectors(); };
  body.append(el('p', 'dialog-body-text', snapshot.windowsSsh
    ? 'Разрешите HTTPS-коннектор или локальный MCP-плагин для этого чата. Каждый вызов нужно подтвердить. В планировании коннекторы выключены.'
    : 'Разрешите коннектор для следующих запросов этого чата. Каждый вызов нужно подтвердить на Маке. В режиме планирования коннекторы выключены.'));
  const list = el('div', 'search-results');
  const options = [...(snapshot.connectors ?? []).filter((item) => !snapshot.windowsSsh || item.windowsSsh).map((item) => ({ ...item, transport: 'http' })),
    ...(snapshot.stdioConnectors ?? []).map((item) => ({ ...item, transport: 'stdio' }))];
  for (const item of options) {
    if (!/^[a-z][a-z0-9_-]{0,48}$/.test(item.id) || item.id.includes('__') || item.id.endsWith('_')) continue;
    const grants = item.transport === 'stdio' ? current().sshStdioConnectors : current().sshConnectors;
    const enabled = (grants ?? []).includes(item.id);
    const button = row(item.name + (item.transport === 'stdio' ? ' (stdio)' : ''), guarded(async () => {
      button.disabled = true;
      try {
        await invoke('sshConnectorAccess', { id, connector: item.id, enabled: !enabled, transport: item.transport });
      } finally { button.disabled = false; }
    }), 'plug', enabled ? 'Отключить' : 'Разрешить');
    list.append(button);
  }
  if (!list.childElementCount) list.append(el('p', 'muted', snapshot.windowsSsh
    ? 'Подключите HTTPS-коннектор или включите плагин с локальным MCP в разделе «Плагины».'
    : 'Подключите коннектор или включите плагин с локальным MCP в разделе «Плагины».'));
  body.append(list);
}

function attachmentsMenu() {
  menu($('add'), [
    item('Добавить файлы или фото', () => collectFiles('chooseAttachments'), 'paperclip', shortcutHint('⌘ U')),
    item('Добавить папку', () => chooseProject(true), 'folder'),
    item('Слеш-команды', () => { prompt.value = '/'; listCommands(); updateComposer(); prompt.focus(); }, 'slash'),
    ...(usingSsh() ? [item('Навыки для SSH', sshSkills, 'plug')] : []),
    ...(usingSsh() ? [item('Коннекторы SSH-чата', sshConnectors, 'plug')] : []),
    item('Плагины', () => menu($('add'), [
      heading('Плагины сессии'),
      unavailable('Claude in Chrome', 'monitor', 'Недоступно'),
      ...[...snapshot.plugins, ...(snapshot.connectors ?? [])].map((plugin) => selectedRow(plugin.name, plugins, true)),
      split(), item('Управление плагинами', plugins, 'plug', '›'),
    ], { width: 300 }), 'plug', '›'),
  ], { width: 286 });
}

$('new').onclick = guarded(() => select(null));
$('search').onclick = search;
$('artifacts').onclick = () => void artifacts();
$('plugins').onclick = plugins;
$('more').onclick = () => menu($('more'), [
  heading('Рабочая область'),
  ...workbenchTools.map(([tool, label, glyph, key]) => item(label, () => openWorkbench(tool), glyph, shortcutHint(key))),
  split(), item('Архив чатов', archivedChats, 'archive'), item('Архив проектов', archivedProjects, 'archive'),
  item('Настройки', settings, 'settings'), item('Использование', showUsage, 'use'),
  item('Комбинации клавиш', shortcuts, 'keyboard'), item('О приложении', about, 'info'),
], { down: true, width: 278 });
$('account').onclick = accountMenu;
$('help').onclick = about;
$('sidebar').onclick = () => app.classList.toggle('sidebar-closed');
$('outline').onclick = outline;
$('session-title').onclick = () => sessionMenu($('session-title'));
$('model').onclick = modelsMenu;
$('mode').onclick = modesMenu;
$('full-access').onclick = guarded(async () => {
  if (current().sideOf) return;
  if (fullAccessEnabled()) return disableCurrentFullAccess();
  if (running()) {
    if (usingSsh()) { notice('Остановите ответ или дождитесь его завершения, затем включите полный доступ.'); return; }
    const pending = [...pendingPermissions.values()].find((item) => item.canEnableFullAccess);
    if (pending) return invoke('requestBypass', { id: selected, requestId: pending.requestId });
    notice('Полный доступ можно включить, когда Claude ждёт разрешения или завершит ответ.');
    return;
  }
  await enableFullAccess();
});
$('welcome-folder').onclick = guarded(() => current().cwd ? foldersMenu($('welcome-folder')) : chooseProject());
$('welcome-env').onclick = () => environment($('welcome-env'));
$('environment').onclick = () => environment($('environment'));
$('project').onclick = guarded(() => current().cwd ? foldersMenu($('project')) : chooseProject());
$('context-project').onclick = guarded(() => chooseProject());
$('context-fork-origin').onclick = guarded(() => openForkSource(current()));
$('add').onclick = attachmentsMenu;
$('scroll-down').onclick = () => follow(true);
$('stop').onclick = guarded(() => invoke('stop', selected));
$('context').onclick = () => { if (workbench.visible) workbench.hide(); else openWorkbench(); };
$('meter').onclick = () => showContextPanel($('context-panel').hidden);
$('context-refresh').onclick = () => void refreshContext();
$('context-instructions').onclick = guarded(async () => {
  const id = selected;
  if (!id || !usingSsh() || instructionChanges.has(id)) return;
  const enabled = current().projectInstructions !== true;
  instructionChanges.add(id);
  showContext();
  try { await invoke('sshProjectInstructions', { id, enabled }); }
  finally {
    instructionChanges.delete(id);
    if (id === selected) showContext();
  }
});
$('compact-context').onclick = guarded(() => compactContext());
$('compact-context-focus').onclick = showCompactFocusDialog;
$('compact-context-prefix').onclick = () => showForkPointPicker(selected, { prefixCompact: true });
document.addEventListener('pointerdown', (event) => {
  if (anchor && !popover.contains(event.target) && !anchor.contains(event.target)) closeMenu();
});
window.addEventListener('resize', () => closeMenu());
scroller.addEventListener('scroll', () => { $('scroll-down').hidden = atBottom(); }, { passive: true });

prompt.addEventListener('input', () => {
  updateComposer();
  if (mirroredForkDrafts.has(selected)) drawQueue();
  if (/^\/[^\s]*$/.test(prompt.value)) listCommands();
  else if (slashOpen) closeMenu();
});
prompt.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.code === 'KeyR' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.repeat &&
      !dialog.open && !dictation.active && !submitting) {
    event.preventDefault();
    event.stopPropagation();
    rewindEscape = undefined;
    showPromptRecall();
    return;
  }
  if (event.key === 'ArrowDown' && slashOpen) {
    event.preventDefault(); popover.querySelector('button')?.focus();
  } else if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    if (event.repeat) return;
    closeMenu();
    if (!dictation.active || dictation.canFinish) composer.requestSubmit();
  }
});

popover.addEventListener('keydown', (event) => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const buttons = [...popover.querySelectorAll('button:not(:disabled)')];
  const i = buttons.indexOf(document.activeElement);
  const next = { ArrowDown: (i + 1) % buttons.length, ArrowUp: (i + buttons.length - 1) % buttons.length, Home: 0, End: buttons.length - 1 }[event.key];
  event.preventDefault();
  buttons[next]?.focus();
});

document.addEventListener('keydown', (event) => {
  const previousEscape = rewindEscape;
  rewindEscape = undefined;
  if (event.key === 'Escape' && !dialog.open) {
    if (event.isComposing || event.repeat) return;
    if (anchor) closeMenu(true);
    else if (dictation.active) dictation.cancel({ keepRecognized: true });
    else if (running() || forkActivity(selected) === 'creating') void guarded(() => invoke('stop', selected))();
    else if (event.target === prompt && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
        !prompt.value && !draftFiles.length && !submitting && selected && !rewindRestriction(current())) {
      event.preventDefault();
      if (previousEscape?.view === viewSequence && event.timeStamp - previousEscape.time <= 550) void openRewind();
      else rewindEscape = { view: viewSequence, time: event.timeStamp };
    }
    return;
  }
  if (!(event.metaKey || event.ctrlKey)) return;
  if (!dialog.open && !event.altKey && !event.isComposing) {
    const tool = workbenchShortcut(event.code, event.shiftKey);
    if (tool) {
      event.preventDefault();
      if (!event.repeat) openWorkbench(tool);
      return;
    }
  }
  const shortcutsByKey = { n: guarded(() => select(null)), k: search, u: guarded(() => collectFiles('chooseAttachments')), ',': settings, '/': shortcuts };
  const shortcut = shortcutsByKey[commandShortcutKey(event, snapshot.windowsSsh)];
  if (typeof shortcut === 'function') { event.preventDefault(); void shortcut(); }
});

const conversation = composer.closest('.conversation');
conversation.ondragenter = (event) => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  dragDepth++;
  composer.classList.add('drag');
};
conversation.ondragover = (event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); };
conversation.ondragleave = (event) => {
  if (event.dataTransfer.types.includes('Files') && --dragDepth <= 0) { dragDepth = 0; composer.classList.remove('drag'); }
};
conversation.ondrop = guarded(async (event) => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault(); dragDepth = 0; composer.classList.remove('drag');
  await collectFiles('dropAttachments', [...event.dataTransfer.files]);
});
document.addEventListener('dragover', (event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); });
document.addEventListener('drop', (event) => { if (event.dataTransfer.files.length) event.preventDefault(); });
prompt.onpaste = guarded(async (event) => {
  const file = [...event.clipboardData.files].find((item) => item.type.startsWith('image/'));
  if (!file) return;
  event.preventDefault();
  if (file.size > 24 * 1024 ** 2) throw new Error('Изображение больше 24 МиБ.');
  await collectFiles('pasteImage', { data: await file.arrayBuffer(), type: file.type });
});

const historyCommand = (text) => /^\/(compact|branch|fork|resume|continue|rename|clear|reset|new|export|copy|rewind|undo|btw)(?=$|\p{White_Space})/u.exec(text.trim())?.[1];
const nativeCommandName = (text) => /^\/([\w-]+)(?=$|\p{White_Space})/u.exec(text.trim())?.[1];

composer.onsubmit = guarded(async (event) => {
  event.preventDefault();
  const voice = dictation.active;
  if (submitting || snapshot.forking.includes(selected) || snapshot.rewinding.includes(selected) || (voice ? !dictation.canFinish : !prompt.value.trim() && !draftFiles.length)) return;
  const typedHistoryCommand = voice ? historyCommand(dictation.originalDraft) : undefined;
  const typedNativeCommand = usingSsh() ? nativeCommandName(voice ? dictation.originalDraft : prompt.value) : undefined;
  const unavailableCommand = typedNativeCommand && !sshComposerCommands.includes(typedNativeCommand) &&
    (unavailableSshHistoryCommands.has(typedNativeCommand) || caps.get(selected)?.includes(typedNativeCommand));
  const finalizeBeforeRouting = voice && (typedHistoryCommand || unavailableCommand);
  if (finalizeBeforeRouting) {
    const origin = viewSequence;
    submitting = true;
    submittingView = origin;
    notice();
    updateComposer();
    try {
      if (!await dictation.finish() || origin !== viewSequence) return;
    } finally { submitting = false; updateComposer(); }
  }
  const draftText = prompt.value.trim();
  if (unavailableCommand && nativeCommandName(draftText) === typedNativeCommand) {
    notice('Команда /' + typedNativeCommand + ' недоступна в SSH-чате. Доступные команды — в меню «/».');
    return;
  }
  const historyAction = historyCommand(draftText);
  const useHistoryCommand = !voice || (typedHistoryCommand !== undefined && typedHistoryCommand === historyAction);
  if (useHistoryCommand && historyAction === 'btw') {
    if (draftFiles.length) { notice('Уберите вложения перед отправкой бокового вопроса.'); return; }
    if (!selected) { notice('Сначала отправьте сообщение в основном чате.'); return; }
    closeCatalog();
    closeMenu();
    if (!workbench.askSide(draftText.slice('/btw'.length).trim())) {
      notice('В боковом чате уже есть черновик или идёт ответ. Команда осталась в поле сообщения.');
      return;
    }
    prompt.value = '';
    updateComposer();
    return;
  }
  if (useHistoryCommand && (historyAction === 'rewind' || historyAction === 'undo')) {
    if (draftFiles.length || draftText !== '/' + historyAction) { notice('Введите /rewind без аргументов и вложений.'); return; }
    const entry = current();
    if (!entry.id) { notice('Откройте чат с сохранённой историей.'); return; }
    const restriction = rewindRestriction(entry);
    if (restriction) { notice(restriction); return; }
    prompt.value = '';
    updateComposer();
    await openRewind(entry);
    return;
  }
  if (useHistoryCommand && historyAction === 'copy') {
    const parsed = /^\/copy(?:[ \t]+([1-9][0-9]*))?$/u.exec(draftText);
    const number = Number(parsed?.[1] ?? 1);
    if (draftFiles.length || !parsed || !Number.isSafeInteger(number)) {
      notice('Введите /copy или /copy 2 без вложений.');
      return;
    }
    if (!selected) { notice('Сначала откройте чат с ответом.'); return; }
    const id = selected;
    await submitCommandDraft(() => copyChatResponse(id, number));
    return;
  }
  if (current().rewindPending && historyAction !== 'export') {
    notice('Сначала проверьте возврат командой /rewind.');
    return;
  }
  if (useHistoryCommand && historyAction === 'export') {
    if (draftFiles.length) { notice('Уберите вложения, чтобы экспортировать чат.'); return; }
    if (!selected) { notice('Откройте чат для экспорта.'); return; }
    const id = selected;
    const filename = draftText.slice('/export'.length).trim();
    notice();
    await submitCommandDraft(async () => {
      if (!filename) { showChatExport(id); return true; }
      const saved = await invoke('exportChat', { id, destination: 'file', filename });
      if (saved && selected === id) notice('Переписка сохранена.');
      return saved;
    });
    return;
  }
  if (useHistoryCommand && ['clear', 'reset', 'new'].includes(historyAction)) {
    if (draftFiles.length) { notice('Уберите вложения, чтобы открыть новый чат.'); return; }
    const previousName = draftText.slice(historyAction.length + 1).trim() || undefined;
    if (!selected && previousName) { notice('Нет открытого чата, которому можно дать название.'); return; }
    const id = selected;
    const sequence = viewSequence;
    notice();
    await submitCommandDraft(async () => {
      if (!id) return;
      const next = await invoke('clearChat', { id, previousName });
      if (sequence === viewSequence) await select(next);
    });
    return;
  }
  if (useHistoryCommand && historyAction === 'rename') {
    if (draftFiles.length) { notice('Уберите вложения, чтобы переименовать чат.'); return; }
    if (!selected) { notice('Сначала начните разговор в чате.'); return; }
    const entry = current();
    const title = draftText.slice('/rename'.length).trim();
    notice();
    await submitCommandDraft(async () => {
      if (!title) showRenameDialog(entry);
      else await invoke('renameChat', { id: entry.id, title });
    });
    return;
  }
  if (useHistoryCommand && (historyAction === 'resume' || historyAction === 'continue')) {
    if (draftFiles.length) { notice('Уберите вложения, чтобы открыть другой чат.'); return; }
    const argument = draftText.slice(historyAction.length + 1).trim();
    await submitCommandDraft(() => resumeChat(argument));
    return;
  }
  if (useHistoryCommand && historyAction === 'compact') {
    if (draftFiles.length) { notice('Уберите вложения, чтобы сжать контекст.'); return; }
    const focus = draftText.slice('/compact'.length).replace(/^[ \t]+/, '');
    await submitCommandDraft(() => compactContext(focus, { queueIfBusy: true }));
    return;
  }
  const chatSetting = !voice && /^\/(model|effort)\p{White_Space}+([\s\S]+)$/u.exec(draftText);
  if (chatSetting) {
    if (draftFiles.length) { notice('Уберите вложения, чтобы выполнить команду.'); return; }
    notice();
    await submitCommandDraft(() => applyChatSetting(chatSetting[1], chatSetting[2]));
    return;
  }
  const command = !voice && draftText.match(/^\/(help|model|effort|permissions|status)$/)?.[1];
  if (!voice && /^\/context(?=$|\p{White_Space})/u.test(draftText)) {
    if (draftFiles.length) { notice('Уберите вложения, чтобы открыть разбивку контекста.'); return; }
    if (!/^\/context(?:\p{White_Space}+all)?$/u.test(draftText)) { notice('Используйте /context или /context all.'); return; }
    notice();
    prompt.value = '';
    updateComposer();
    showContextPanel(true, { refresh: true });
    return;
  }
  if (!voice && !draftFiles.length && usingSsh() && prompt.value.trim() === '/skill') {
    await sshSkills();
    return;
  }
  if (!voice && !draftFiles.length && usingSsh() && prompt.value.trim() === '/mcp') {
    prompt.value = '';
    updateComposer();
    sshConnectors();
    return;
  }
  if (!voice && draftText === '/plan') {
    if (draftFiles.length) { notice('Уберите вложения, чтобы включить режим планирования.'); return; }
    const draft = prompt.value;
    const sequence = viewSequence;
    await changePreferences(usingSsh() ? { sshMode: 'plan' } : { mode: 'plan' });
    if (viewSequence === sequence && prompt.value === draft) { prompt.value = ''; updateComposer(); }
    return;
  }
  if (useHistoryCommand && (historyAction === 'branch' || historyAction === 'fork')) {
    if (draftFiles.length) { notice('Уберите вложения, чтобы создать форк.'); return; }
    if (!selected) { notice('Сначала начните разговор в исходном чате.'); return; }
    const id = selected;
    const argument = draftText.slice(historyAction.length + 1).replace(/^[ \t]+/, '');
    await submitCommandDraft(() => historyAction === 'fork'
      ? forkInBackground(id, argument.trimStart())
      : forkSession(id, argument || undefined, 'branch'));
    return;
  }
  if (command) {
    if (draftFiles.length) { notice('Уберите вложения, чтобы выполнить команду.'); return; }
    prompt.value = '';
    updateComposer();
    if (command === 'help') { shortcuts(); return; }
    if (command === 'model') { modelsMenu(); return; }
    if (command === 'effort') { modelsMenu(); return; }
    if (command === 'permissions') { modesMenu(); return; }
    const entry = current();
    info('Статус', [usingSsh() ? 'SSH-сервер: ' + sshAlias() + '.' : snapshot.connected ? 'Ключ Клаудо настроен.' : 'Добавьте ключ Клаудо в настройках.', entry.cwd ? 'Папка: ' + entry.cwd : 'Рабочая папка не выбрана.', 'Модель: ' + models.get(entry.model) + '.'].join(' '));
    return;
  }
  const options = { ...local, directories: [...local.directories], directoryGrants: { ...local.directoryGrants } };
  let id = selected;
  let created = false;
  let sequence = viewSequence;
  submitting = true;
  submittingView = sequence;
  updateComposer();
  notice();
  try {
    if (voice && !finalizeBeforeRouting && !(await dictation.finish())) return;
    if (sequence !== viewSequence) return;
    if (!prompt.value.trim() && !draftFiles.length) return;
    if (!usingSsh() && !snapshot.connected) { settings(); return; }
    const message = prompt.value;
    const sentFiles = [...draftFiles];
    if (!id) {
      if (!options.cwd) {
        options.cwd = await invoke('chooseDirectory', { project: true });
        if (!options.cwd || sequence !== viewSequence) return;
        local.cwd = options.cwd;
      }
      const entry = await invoke('create', options);
      if (entry.provider === 'ssh') {
        for (const [path, token] of Object.entries(options.directoryGrants)) {
          if (local.directoryGrants[path] !== token) continue;
          delete local.directoryGrants[path];
          local.directories = local.directories.filter((value) => value !== path);
        }
      }
      if (sequence !== viewSequence) return;
      id = entry.id;
      created = true;
      delete local.sshFullAccessOptOut;
      const selection = select(id, { keepDraft: true });
      sequence = viewSequence;
      submittingView = sequence;
      updateComposer();
      await selection;
      if (sequence !== viewSequence) return;
    }
    const sendResult = await invoke('send', { id, text: message, attachmentIds: sentFiles.map((file) => file.id) });
    if (sendResult === 'cancelled') {
      if (created && sequence === viewSequence && await invoke('discardEmptySession', id) && sequence === viewSequence) {
        await select(null, { keepDraft: true });
        if (Object.keys(options.directoryGrants).length) notice('Если нужны дополнительные папки, выберите их заново.');
      }
      return;
    }
    const acceptedForkDraft = mirroredForkDrafts.get(id) === message.trim();
    if (acceptedForkDraft) clearForkDraftView(id);
    const sent = new Set(sentFiles.map((file) => file.id));
    const hasChanged = sequence !== viewSequence;
    const draft = hasChanged ? savedDrafts.get(id) : { text: prompt.value, files: draftFiles };
    if (draft) {
      if (draft.text === message) draft.text = '';
      draft.files = draft.files.filter((file) => !sent.has(file.id));
    }
    if (!hasChanged) {
      prompt.value = draft.text;
      draftFiles = draft.files;
      drawAttachments();
    }
    if (sendResult?.delegatedTo) {
      if (sequence === viewSequence) await select(sendResult.delegatedTo);
      const remainder = savedDrafts.get(id);
      if (created && selected !== id && remainder && !remainder.text && !remainder.files.length &&
          await invoke('discardEmptySession', id) && savedDrafts.get(id) === remainder) savedDrafts.delete(id);
      return;
    }
    if (hasChanged) return;
    if (acceptedForkDraft) drawQueue();
    follow(true);
  } finally { submitting = false; updateComposer(); }
});

const sidebarSorter = createSidebarReorder($('sessions'), {
  move: guarded((payload) => invoke('reorderSidebar', payload)),
  onStart: closeMenu,
  onEnd: showSidebar,
});
bridge.subscribe(onEvent);
createPaneResizers(app, { sidebar: $('sidebar-pane'), workbench: $('workbench'), context: $('context-panel') });
window.addEventListener('focus', () => void guarded(syncViewedSession)());
void guarded(async () => {
  const initial = await invoke('load');
  updateIndex(observedIndex ? snapshot : initial, true);
  prompt.focus();
})();
