import { shortcutCaption } from './workbench-keys.mjs';
import { fileLine } from './chat-reference.mjs';
import { action, el, icon, recordView, row } from './view.mjs';
import { createWorkspaceEditor } from './workbench-editor.mjs';
import { createWorkbenchTerminals } from './workbench-terminals.mjs';
import { createWorkbenchBrowser } from './workbench-browser.mjs';
import { createWorkbenchReview, diffView } from './workbench-review.mjs';

export const tools = [
  ['changes', 'Изменения', 'edit', '⇧⌘ D'],
  ['browser', 'Браузер', 'globe', '⇧⌘ B'],
  ['files', 'Файлы', 'folder', '⇧⌘ F'],
  ['terminal', 'Терминал', 'terminal', '⌘ J'],
  ['side', 'Боковой чат', 'chat', '⌘ ;'],
  ['simulator', 'Симулятор iOS', 'monitor', ''],
];
const basename = (path) => path.split(/[/\\]/).at(-1);
const feedback = (text) => el('p', 'workbench-help muted', text);

export function createWorkbench({ host, invoke, session, isWindows, active, sessions, chooseProject, openSession, showFileMenu, openReference, showProjectPreview, captureBrowserAttachment, onVisibility, onSideVisibility }) {
  let pane;
  let sequence = 0;
  let contents;
  let root;
  let side;
  const sideDraftsByPrimaryId = new Map();
  let visibleSideId;
  let simTimer;
  let chosenSimulator;
  let filePath = '';
  let fileNavigation = 0;
  let refreshChanges;
  let cancelProjectRefresh;
  let showingProjectDiff = false;
  const fileEditor = createWorkspaceEditor(request);
  const terminals = createWorkbenchTerminals(request);
  const browser = createWorkbenchBrowser(request);
  const review = createWorkbenchReview(request);

  const top = el('header', 'workbench-header');
  const plus = action('', () => open('picker'));
  plus.classList.add('icon');
  plus.ariaLabel = 'Инструменты рабочей области';
  plus.title = plus.ariaLabel;
  plus.append(icon('plus'));
  const title = el('span', 'workbench-title');
  const close = action('', () => hide());
  close.classList.add('icon', 'push');
  close.ariaLabel = 'Скрыть рабочую область';
  close.title = close.ariaLabel;
  close.append(icon('panel'));
  top.append(plus, title, close);
  host.append(top);

  function request(method, payload) {
    return invoke(method, payload);
  }

  function current(token, target) { return token === sequence && target === contents && !host.hidden; }

  function report(target, error) {
    const old = target.querySelector('.workbench-error');
    old?.remove();
    target.prepend(el('p', 'workbench-error', error.message || 'Не удалось выполнить операцию.'));
  }

  function safe(target, handler) {
    return async (...args) => {
      try { return await handler(...args); }
      catch (error) { if (target.isConnected) report(target, error); }
    };
  }

  window.addEventListener('resize', browser.resize);

  function leave() {
    sequence++;
    review.hide();
    fileEditor.detach();
    refreshChanges = undefined;
    cancelProjectRefresh?.();
    cancelProjectRefresh = undefined;
    setVisibleSide();
    browser.hide();
    clearTimeout(simTimer);
    terminals.hide();
    contents?.remove();
  }

  function hide() {
    leave();
    host.hidden = true;
    onVisibility(false);
  }

  function open(key = 'picker', { sideQuestion = '', fileReference, projectDiff = false } = {}) {
    leave();
    pane = key;
    showingProjectDiff = key === 'changes' && projectDiff;
    host.hidden = false;
    onVisibility(true);
    title.textContent = tools.find(([id]) => id === key)?.[1] || '';
    contents = el('div', 'workbench-content');
    contents.dataset.pane = key;
    host.append(contents);
    const token = sequence;
    const target = contents;
    const handlers = { picker, changes: projectDiff ? projectChanges : changes, browser: () => browser.show(target, {
      showProjectPreview: session().cwd ? showProjectPreview : undefined,
      captureScreenshot: session().cwd && !session().sideOf ? captureBrowserAttachment : undefined,
    }), files: () => fileReference ? citedFile(target, fileReference) : files(target, filePath),
      terminal: terminalView, side: () => sideChat(token, target, sideQuestion), simulator };
    void safe(target, handlers[key] || picker)(token, target);
  }

  function picker(_token, target) {
    const list = el('div', 'workbench-picker');
    for (const [key, name, glyph, shortcut] of tools) list.append(row(name, () => open(key), glyph, shortcutCaption(shortcut, isWindows())));
    target.append(list);
  }

  function missingProject(target) {
    target.append(feedback('Выберите рабочую папку, чтобы использовать этот инструмент.'),
      action('Выбрать папку', safe(target, async () => { await chooseProject(); if (session().cwd) open(pane); }), true));
  }

  function backButton(label, fn) { return action(label, fn); }

  function fileContext(trigger, cwd, path) {
    trigger.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      showFileMenu(trigger, cwd, path);
    });
  }

  async function navigateFile(target, method, payload, render, onError = report.bind(null, target)) {
    const revision = ++fileNavigation;
    const isCurrent = () => revision === fileNavigation && target.isConnected;
    try {
      const result = await request(method, payload);
      if (isCurrent()) render(result);
    } catch (error) {
      if (isCurrent()) onError(error);
    }
  }

  function preview(target, cwd, path, goBack, editor = false, editableContext = false, reference) {
    const id = session().id ?? null;
    function render(result) {
      fileEditor.detach();
      const toolbar = el('div', 'workbench-tools');
      const editPath = result.revision ? result.path : path;
      const editing = result.revision || (result.editableContext && fileEditor.hasDraft(cwd, editPath));
      toolbar.append(backButton('Назад', goBack), el('span', 'workbench-path', editing ? editPath : result.path));
      if (!result.unavailable) {
        const more = action('', () => showFileMenu(more, cwd, path));
        more.classList.add('icon');
        more.title = more.ariaLabel = 'Действия с файлом';
        more.append(icon('more'));
        fileContext(more, cwd, path);
        toolbar.append(more);
      }
      const node = editing ? fileEditor.mount(result, { cwd, id, path: editPath }, goBack) : result.binary || result.tooLarge
        ? feedback(result.binary ? 'Этот файл не является текстовым.' : 'Файл слишком большой для предпросмотра.')
        : el('pre', 'workbench-code', result.text);
      if (!editing && editor && typeof result.text === 'string') toolbar.append(el('span', 'muted', 'Только чтение'));
      target.replaceChildren(toolbar, node);
      if (reference?.line) {
        const field = editing && node.querySelector('textarea');
        const text = field ? field.value : result.text;
        if (typeof text === 'string') {
          const range = fileLine(text, reference.line);
          toolbar.append(el('span', 'muted', range ? 'Строка ' + reference.line : 'Строка ' + reference.line + ' не найдена'));
          if (range && field) {
            const offset = Math.min(range.start + reference.column - 1, range.end);
            field.focus({ preventScroll: true });
            field.setSelectionRange(offset, offset);
            const height = parseFloat(getComputedStyle(field).lineHeight);
            if (Number.isFinite(height)) field.scrollTop = Math.max(0, (reference.line - 1) * height - field.clientHeight / 3);
          } else if (range) {
            const marker = el('mark', 'workbench-line-target', text.slice(range.start, range.end));
            node.replaceChildren(text.slice(0, range.start), marker, text.slice(range.end));
            node.scrollTop = Math.max(0, marker.getBoundingClientRect().top - node.getBoundingClientRect().top - node.clientHeight / 3);
          }
        }
      }
    }
    return navigateFile(target, 'workspacePreview', { cwd, path, id, editor }, render, (error) => {
      if (editableContext && fileEditor.hasDraft(cwd, path)) render({ path, editableContext, unavailable: true });
      report(target, error);
    });
  }

  function citedFile(target, reference) {
    const { cwd } = session();
    if (!cwd) { missingProject(target); return; }
    const loading = feedback('Загружаю файл…');
    target.append(action('Назад', () => files(target, filePath)), loading);
    return preview(target, cwd, reference.path, () => files(target, filePath), true, false, reference)
      .finally(() => loading.remove());
  }

  function files(target, path) {
    fileEditor.detach();
    const { cwd, id = null } = session();
    if (!cwd) { missingProject(target); return; }
    const loading = feedback('Загружаю файлы…');
    target.replaceChildren(loading);
    return navigateFile(target, 'workspaceFiles', { cwd, path, id, editor: true }, (listing) => {
      const folder = listing.path;
      filePath = folder;
      const toolbar = el('div', 'workbench-tools');
      if (folder) toolbar.append(backButton('Вверх', () => files(target, folder.split('/').slice(0, -1).join('/'))));
      toolbar.append(el('span', 'workbench-path', folder || basename(cwd)),
        action('Обновить', () => files(target, folder)));
      const list = el('div', 'workbench-list');
      const openFile = (name) => preview(target, cwd, name, () => files(target, folder), true, listing.editableContext);
      for (const item of listing.entries) {
        const button = row(item.name, () => item.directory ? files(target, item.path) : openFile(item.path), item.directory ? 'folder' : 'file');
        if (!item.directory) fileContext(button, cwd, item.path);
        list.append(button);
      }
      if (listing.editableContext) {
        const shown = new Set(listing.entries.map((entry) => entry.path));
        const elsewhere = fileEditor.draftPaths(cwd).filter((entry) => !shown.has(entry));
        if (elsewhere.length) {
          list.append(feedback('Несохранённые файлы'));
          for (const entry of elsewhere) list.append(row(entry, () => openFile(entry), 'file'));
        }
      }
      if (!listing.entries.length) list.append(feedback('Папка пуста.'));
      if (listing.more) list.append(feedback('Показаны первые 1 500 элементов.'));
      target.replaceChildren(toolbar, list);
    }).finally(() => loading.remove());
  }

  function projectChanges(token, target) {
    const { cwd, id = null, sideOf } = session();
    if (!cwd) { missingProject(target); return; }
    const toolbar = el('div', 'workbench-tools');
    const base = el('span', 'workbench-path', 'Рабочая папка и HEAD');
    const reload = action('Обновить', () => void refresh());
    const status = feedback('');
    status.role = 'status';
    const list = el('div', 'workbench-list');
    const reviewPane = id && !sideOf && review.show(target, id, 'project');
    const labels = { added: 'Добавлен', modified: 'Изменён', deleted: 'Удалён' };
    const scope = { cwd, id };
    const rows = new Map();
    const live = () => current(token, target) && list.isConnected;
    let timer;
    let reading = false;
    let queued = false;
    let loaded = false;
    const back = action('Сессия', () => open('changes'));
    toolbar.append(back, base, reload);
    target.append(toolbar, status);
    if (reviewPane) target.append(reviewPane.box);
    target.append(list);

    async function readDiff(row) {
      if (!live() || !row.details.open || row.ready || row.pending) return;
      row.pending = true;
      const serial = ++row.serial;
      const { file, comparison } = row;
      const selected = () => live() && rows.get(file.path) === row && row.serial === serial;
      row.body.replaceChildren(feedback('Загружаю сравнение…'));
      try {
        const diff = await request('workspaceProjectDiff', { ...scope, comparison, path: file.path });
        if (!selected()) return;
        const view = diff.binary ? feedback('Двоичный файл: текстовое сравнение недоступно.')
          : diff.tooLarge ? feedback('Файл слишком большой для текстового сравнения.')
          : diff.lines?.length ? (reviewPane
            ? reviewPane.diff({ path: file.path, recordId: file.anchor, anchor: file.anchor, lines: diff.lines })
            : diffView(diff.lines)) : feedback('Текстовых отличий нет.');
        row.body.replaceChildren(view);
        if (diff.modeChanged) row.body.append(feedback('Изменились права или тип файла.'));
        if (diff.truncated) row.body.append(feedback('Показаны первые 300 строк сравнения.'));
        if (diff.longLines) row.body.append(feedback('Длинные строки обрезаны до 500 символов.'));
        row.ready = true;
      } catch (error) {
        if (selected()) row.body.replaceChildren(el('p', 'workbench-error', error.message || 'Не удалось прочитать сравнение.'));
      } finally { if (selected()) row.pending = false; }
    }

    function render(result) {
      const currentPaths = new Set(result.changes.map((file) => file.path));
      const focused = list.contains(document.activeElement) ? document.activeElement : null;
      const focusedTitle = focused?.closest('details')?.querySelector('summary');
      for (const [path, row] of rows) {
        if (currentPaths.has(path)) continue;
        row.details.remove();
        rows.delete(path);
      }
      for (const [index, file] of result.changes.entries()) {
        let row = rows.get(file.path);
        if (!row) {
          const details = el('details', 'workbench-change');
          const title = el('summary', '', file.path);
          const changeStatus = el('p', 'muted');
          const body = el('div');
          const button = action('Открыть файл', () =>
            preview(target, cwd, file.path, () => open('changes', { projectDiff: true }), true));
          details.append(title, changeStatus, body, button);
          const entry = { file, details, title, changeStatus, body, button, serial: 0 };
          row = entry;
          title.addEventListener('contextmenu', (event) => {
            if (!entry.file.openable) return;
            event.preventDefault();
            event.stopPropagation();
            showFileMenu(title, cwd, file.path);
          });
          details.addEventListener('toggle', () => void readDiff(entry));
          rows.set(file.path, row);
        }
        if (row.file.anchor !== file.anchor || (row.pending && row.comparison !== result.id)) {
          row.serial++;
          row.ready = row.pending = false;
          row.body.replaceChildren();
        }
        row.comparison = result.id;
        row.file = file;
        row.changeStatus.textContent = labels[file.status];
        row.button.hidden = !file.openable;
        const position = list.children[index] ?? null;
        if (row.details !== position) list.insertBefore(row.details, position);
        void readDiff(row);
      }
      if (focused) {
        const available = (node) => node?.isConnected && !node.disabled && node.getClientRects().length > 0;
        const restore = available(focused) ? focused : available(focusedTitle) ? focusedTitle : back;
        if (document.activeElement !== restore) restore.focus({ preventScroll: true });
      }
    }

    function cancelTimer() {
      clearTimeout(timer);
      timer = undefined;
    }

    function scheduleRefresh() {
      if (!live() || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 350);
    }

    async function refresh() {
      if (!live()) return;
      if (reading) { queued = true; return; }
      cancelTimer();
      reading = true;
      reload.disabled = true;
      status.textContent = 'Сравниваю с HEAD…';
      try {
        const result = await request('workspaceProjectChanges', scope);
        if (!live()) return;
        base.textContent = 'Рабочая папка и HEAD ' + result.base;
        const summary = result.changes.length ? 'Файлов с изменениями: ' + result.changes.length + '.'
          : result.skipped ? 'Сравнение неполное.' : 'Изменений не найдено.';
        status.textContent = result.skipped ? summary + ' Не удалось проверить: ' + result.skipped + '.' : summary;
        render(result);
        loaded = true;
      } catch (error) {
        if (live()) {
          const message = error.message || 'Не удалось прочитать изменения проекта.';
          status.textContent = loaded ? message + ' Показано предыдущее сравнение.' : message;
        }
      } finally {
        if (live()) {
          reading = false;
          reload.disabled = false;
          if (queued) { queued = false; scheduleRefresh(); }
        }
      }
    }

    refreshChanges = (chatId) => {
      if (chatId === id || sessions().some((entry) => entry.id === chatId && entry.cwd === cwd)) scheduleRefresh();
    };
    cancelProjectRefresh = cancelTimer;
    void refresh();
  }

  function changes(token, target) {
    const existing = session();
    if (!existing.id) {
      if (existing.cwd) target.append(action('Проект (Git)', () => open('changes', { projectDiff: true })));
      target.append(feedback('Начните чат в рабочей папке. Здесь появятся изменения файлов, сделанные Claude.'));
      return;
    }
    const toolbar = el('div', 'workbench-tools');
    const reviewPane = review.show(target, existing.id);
    const list = el('div', 'workbench-list');
    const empty = feedback('Загружаю изменения…');
    const rows = new Map();
    let dirty = false;
    let reading = false;
    const live = () => current(token, target) && list.isConnected;

    const verbs = { Write: 'Запись', Edit: 'Правка', MultiEdit: 'Несколько правок', NotebookEdit: 'Правка блокнота' };

    function showDiff(row) {
      if (!row.details.open || row.rendered === row.selected) return;
      row.rendered = row.selected;
      const selection = ++row.selection;
      const active = () => live() && rows.get(row.latest.path) === row && row.selection === selection;
      const display = (node) => {
        row.diff?.remove();
        row.diff = node;
        row.button.before(node);
      };
      const show = (change) => display(change.lines?.length ? reviewPane.diff(change) : feedback('Для этой версии не сохранён текст правки.'));
      if (row.selected === row.latest.recordId) { show(row.latest); return; }
      const recordId = row.selected;
      display(feedback('Загружаю версию…'));
      void request('workspaceChangeRevision', { id: existing.id, recordId }).then((change) => {
        if (active()) show(change);
      }).catch((error) => {
        if (active()) {
          row.rendered = undefined;
          display(el('p', 'workbench-error', error.message || 'Не удалось загрузить версию.'));
        }
      });
    }

    function updateRow(row, file) {
      const wasLatest = !row.selected || row.selected === row.latest?.recordId;
      const versions = file.versions ?? [file];
      row.latest = file;
      if (wasLatest || !versions.some((version) => version.recordId === row.selected)) row.selected = file.recordId;
      const signature = versions.map((version) => version.recordId).join(',');
      if (row.signature !== signature) {
        row.signature = signature;
        row.versions.hidden = versions.length < 2;
        row.versions.replaceChildren(...versions.map((version, index) => {
          const order = versions.length - index;
          const option = el('option', '', order + ' · ' + (verbs[version.action] || 'Изменение') + (index === 0 ? ' (последняя)' : ''));
          option.value = version.recordId;
          return option;
        }));
      }
      row.versions.value = row.selected;
      showDiff(row);
    }

    function render(files) {
      target.querySelector(':scope > .workbench-error')?.remove();
      empty.hidden = files.length > 0;
      empty.textContent = 'Claude ещё не изменял файлы в этой сессии.';
      const paths = new Set(files.map((file) => file.path));
      for (const [path, row] of rows) {
        if (paths.has(path)) continue;
        row.details.remove();
        rows.delete(path);
      }
      for (const [index, file] of files.entries()) {
        const { path } = file;
        let row = rows.get(path);
        if (!row) {
          const details = el('details', 'workbench-change');
          const summary = el('summary', '', basename(path));
          if (file.openable !== false) fileContext(summary, existing.cwd, path);
          const versions = el('select', 'field');
          versions.ariaLabel = 'Версия файла: ' + basename(path);
          versions.hidden = true;
          const button = action('Открыть файл', () => preview(target, existing.cwd, path, () => open('changes'), true));
          if (file.openable === false) {
            button.disabled = true;
            button.title = 'Нельзя надёжно восстановить путь с «..» для исторической правки.';
          }
          details.append(summary, el('p', 'muted', path), versions, button);
          const entry = { details, button, versions, selection: 0 };
          row = entry;
          details.addEventListener('toggle', () => showDiff(entry));
          versions.onchange = () => {
            entry.selected = versions.value;
            showDiff(entry);
          };
          rows.set(path, row);
        }
        updateRow(row, file);
        const position = list.children[index + 1] ?? null;
        if (row.details !== position) list.insertBefore(row.details, position);
      }
    }

    async function refresh() {
      dirty = true;
      if (reading) return;
      reading = true;
      while (dirty && live()) {
        dirty = false;
        try {
          const files = await request('workspaceChanges', existing.id);
          if (live()) render(files);
        } catch (error) {
          if (live()) { empty.hidden = true; report(target, error); }
        }
      }
      reading = false;
    }

    refreshChanges = (chatId) => { if (chatId === existing.id) void refresh(); };
    toolbar.append(el('span', 'workbench-path', 'Изменения этой сессии'),
      action('Проект (Git)', () => open('changes', { projectDiff: true })), action('Обновить', refresh));
    list.append(empty);
    target.append(toolbar, reviewPane.box, list);
    void refresh();
  }

  function terminalView(_token, target) {
    const { cwd } = session();
    if (!cwd) { missingProject(target); return; }
    target.classList.add('workbench-terminal');
    terminals.show(target, cwd);
  }

  function sideKey() { return session().cwd + ':' + (session().id || 'draft'); }

  function setVisibleSide(id) {
    if (visibleSideId === id) return;
    visibleSideId = id;
    onSideVisibility();
  }

  async function sideChat(token, target, question) {
    const primary = session();
    if (!primary.cwd) { missingProject(target); return; }
    if (!primary.id) { target.append(feedback('Сначала отправьте сообщение в основном чате.')); return; }
    const owner = sideKey();
    if (side?.owner !== owner) {
      const previous = sessions().find((entry) => primary.id && entry.sideOf === primary.id);
      side = { owner, id: previous?.id, records: new Map(), partial: '', pending: new Map() };
    }
    const item = side;
    const revision = sessions().find((entry) => entry.id === item.id)?.rewindRevision?.id;
    if (item.rewindRevision !== revision) {
      item.rewindRevision = revision;
      item.records.clear();
      item.pending.clear();
      item.partial = '';
    }
    const draft = item.draft ??= sideDraftsByPrimaryId.get(primary.id) ?? { text: '', sending: false };
    const rememberDraft = () => {
      if (!primary.id) return;
      if (draft.text || draft.sending) sideDraftsByPrimaryId.set(primary.id, draft);
      else sideDraftsByPrimaryId.delete(primary.id);
    };
    if (question) {
      draft.text = question;
      rememberDraft();
    }
    const toolbar = el('div', 'workbench-tools');
    const openMain = action('Открыть в чате', () => { if (item.id) void openSession(item.id); });
    openMain.disabled = !item.id;
    toolbar.append(el('span', 'workbench-path', basename(primary.cwd)), openMain);
    const messages = el('div', 'workbench-side-messages');
    const records = el('div');
    const empty = feedback('');
    const partial = el('p', 'stream-text');
    const permissions = el('div');
    const recordNodes = new Map();
    item.partialNode = partial;
    messages.append(records, empty, partial, permissions);

    function renderRecords() {
      for (const [id, rendered] of recordNodes) {
        if (item.records.has(id)) continue;
        rendered.node.remove();
        recordNodes.delete(id);
      }
      let next = records.firstChild;
      for (const [id, record] of item.records) {
        let rendered = recordNodes.get(id);
        const sameReply = record.type === 'assistant' && rendered?.record.type === record.type && rendered.record.text === record.text;
        if (rendered?.record !== record && !sameReply) {
          const node = recordView(record, openReference);
          if (rendered) {
            if (next === rendered.node) next = node;
            rendered.node.replaceWith(node);
          }
          rendered = { node, record };
          recordNodes.set(id, rendered);
        }
        if (rendered.node !== next) records.insertBefore(rendered.node, next);
        next = rendered.node.nextSibling;
      }
    }

    const form = el('form', 'workbench-side-form');
    const input = el('textarea', 'field');
    input.ariaLabel = 'Сообщение бокового чата';
    input.placeholder = 'Задайте отдельный вопрос';
    input.value = draft.text;
    input.oninput = () => { draft.text = input.value; rememberDraft(); };
    const send = el('button', 'action primary', 'Отправить');
    send.type = 'submit';
    const stop = action('Остановить', () => { if (item.id) void request('stop', item.id); });
    form.append(input, send, stop);
    target.classList.add('workbench-side');
    target.append(toolbar, messages, form);
    input.focus({ preventScroll: true });
    item.render = () => {
      if (!target.isConnected) return;
      const follow = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 64;
      const isRunning = Boolean(item.id && active().includes(item.id));
      send.disabled = draft.sending || isRunning;
      if (draft.error) report(target, new Error(draft.error));
      else target.querySelector('.workbench-error')?.remove();
      if (input.value !== draft.text) input.value = draft.text;
      openMain.disabled = !item.id;
      stop.hidden = !isRunning;
      renderRecords();
      empty.hidden = Boolean(item.records.size || item.partial);
      if (!empty.hidden) empty.textContent = primary.id && (!item.id || sessions().find((entry) => entry.id === item.id)?.sideContext)
        ? 'Claude видит контекст основного разговора. Вопросы и ответы остаются в боковом чате.'
        : 'Вопросы и ответы остаются в боковом чате.';
      partial.textContent = item.partial;
      partial.hidden = !item.partial;
      const permissionCards = [];
      for (const permission of item.pending.values()) {
        const card = el('section', 'permission');
        card.append(el('h3', '', 'Разрешить действие: ' + permission.name), el('pre', '', permission.detail));
        const decide = (approved) => safe(target, () => request('permission', { id: item.id, requestId: permission.requestId, approved }));
        if (permission.name === 'AskUserQuestion') card.append(action('Ответить в основном окне', () => void openSession(item.id)));
        else card.append(action('Отклонить', decide(false)), action('Разрешить', decide(true), true));
        permissionCards.push(card);
      }
      permissions.replaceChildren(...permissionCards);
      if (follow) messages.scrollTop = messages.scrollHeight;
    };
    form.onsubmit = safe(target, async (event) => {
      event.preventDefault();
      const submitted = input.value;
      const text = submitted.trim();
      if (!text || draft.sending || (item.id && active().includes(item.id))) return;
      draft.text = submitted;
      draft.sending = true;
      draft.error = '';
      rememberDraft();
      item.render();
      let created;
      try {
        if (!item.id) {
          const entry = await request('create', { cwd: primary.cwd, model: primary.model, mode: 'manual',
            effort: primary.effort, directories: primary.directories, sideOf: primary.id });
          item.id = entry.id;
          if (entry.provider === 'ssh') created = entry.id;
        }
        if (current(token, target)) setVisibleSide(item.id);
        if (await request('send', { id: item.id, text }) !== 'cancelled') {
          if (draft.text === submitted) draft.text = '';
          return;
        }
        if (created && await request('discardEmptySession', created)) {
          item.id = undefined;
          if (side?.id === created) side.id = undefined;
          if (visibleSideId === created) setVisibleSide();
        }
      } catch (error) {
        draft.error = error.message || 'Не удалось отправить боковой вопрос.';
      } finally {
        draft.sending = false;
        rememberDraft();
        if (side?.owner === owner) side.render?.();
      }
    });
    input.onkeydown = (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); form.requestSubmit(); }
    };
    if (question) form.requestSubmit();
    if (item.id && !item.records.size) {
      const history = await request('history', item.id);
      if (!current(token, target)) return;
      item.records = new Map([...history.records, ...item.records.values()].map((record) => [record.id, record]));
      for (const entry of history.pending) item.pending.set(entry.requestId, entry);
      item.partial ||= history.partial;
    }
    item.render();
    setVisibleSide(item.id);
  }

  async function simulator(token, target) {
    const toolbar = el('div', 'workbench-tools');
    const picker = el('select', 'field');
    picker.ariaLabel = 'Устройство iOS';
    const boot = action('Запустить', safe(target, async () => {
      boot.disabled = true;
      try { await request(devices.find((item) => item.id === picker.value)?.booted ? 'simulatorShutdown' : 'simulatorBoot', picker.value); }
      finally { if (current(token, target)) await refresh(); }
    }));
    const native = action('Открыть Simulator', safe(target, () => request('simulatorOpen')));
    const add = action('Добавить устройство', safe(target, () => showCreate()));
    toolbar.append(picker, boot, add, native);
    const stage = el('div', 'workbench-sim-stage');
    const image = el('img');
    image.alt = 'Экран симулятора';
    image.hidden = true;
    const message = feedback('Загружаю список симуляторов…');
    stage.append(message, image);
    target.append(toolbar, stage);
    let frames = 0;
    let devices = [];
    let createForm;
    async function showCreate() {
      if (createForm) { createForm.remove(); createForm = undefined; return; }
      const data = await request('simulatorOptions');
      if (!current(token, target) || createForm) return;
      if (!data.types.length || !data.runtimes.length) throw new Error('В Xcode нет установленной среды iOS или профилей iPhone.');
      const form = el('form', 'workbench-sim-form');
      const name = el('input', 'field');
      name.ariaLabel = 'Имя симулятора';
      name.placeholder = 'Имя симулятора';
      name.value = 'Клаудо iPhone';
      name.required = true;
      name.maxLength = 60;
      const choose = (name, entries) => {
        const select = el('select', 'field');
        select.ariaLabel = name;
        for (const item of entries) {
          const option = el('option', '', item.name);
          option.value = item.id;
          select.append(option);
        }
        return select;
      };
      const device = choose('Модель iPhone', data.types);
      const runtime = choose('Версия iOS', data.runtimes);
      const create = el('button', 'action primary', 'Создать');
      create.type = 'submit';
      form.append(name, device, runtime, create);
      form.onsubmit = safe(target, async (event) => {
        event.preventDefault();
        create.disabled = true;
        try {
          const id = await request('simulatorCreate', { name: name.value, type: device.value, runtime: runtime.value });
          if (!current(token, target)) return;
          chosenSimulator = id;
          form.remove();
          createForm = undefined;
          await refresh();
        } finally { create.disabled = false; }
      });
      createForm = form;
      toolbar.after(form);
      name.focus();
    }

    function schedule() { if (current(token, target)) simTimer = setTimeout(tick, 1100); }
    async function refresh() {
      devices = await request('simulatorDevices');
      if (!current(token, target)) return;
      const candidate = devices.find((device) => device.id === chosenSimulator) || devices.find((device) => device.booted) || devices[0];
      chosenSimulator = candidate?.id;
      picker.replaceChildren(...devices.map((device) => {
        const option = el('option', '', device.name + ' · iOS ' + device.runtime + (device.booted ? ' · Запущен' : ''));
        option.value = device.id;
        return option;
      }));
      if (candidate) picker.value = candidate.id;
      boot.textContent = candidate?.booted ? 'Остановить' : 'Запустить';
      boot.disabled = !candidate || !['Shutdown', 'Booted'].includes(candidate.state);
      return candidate;
    }
    async function tick() {
      if (!current(token, target)) return;
      try {
        const choice = chosenSimulator;
        const device = frames++ % 5 === 0 ? await refresh() : devices.find((entry) => entry.id === choice);
        if (!current(token, target)) return;
        if (!device?.booted) {
          image.hidden = true;
          message.textContent = device ? (device.state === 'Booting' ? 'Симулятор загружается…' : 'Выберите устройство и нажмите «Запустить».') : 'Устройств пока нет. Добавьте iPhone из установленной среды Xcode.';
          message.hidden = false;
        } else {
          const preview = await request('simulatorCapture', device.id);
          if (!current(token, target) || chosenSimulator !== device.id) return;
          image.src = preview;
          image.hidden = false;
          message.hidden = true;
        }
      } catch (error) { if (current(token, target)) { message.hidden = false; message.textContent = error.message; } }
      finally { schedule(); }
    }
    picker.onchange = () => {
      chosenSimulator = picker.value;
      const candidate = devices.find((item) => item.id === chosenSimulator);
      boot.textContent = candidate?.booted ? 'Остановить' : 'Запустить';
      boot.disabled = !candidate || !['Shutdown', 'Booted'].includes(candidate.state);
      frames = 0;
      image.hidden = true;
    };
    await tick();
  }

  return {
    get visible() { return !host.hidden; },
    get visibleSideId() { return visibleSideId; },
    open, hide,
    openAddress(address) {
      if (host.hidden || pane !== 'browser') open('browser');
      return browser.openAddress(address);
    },
    openFilePreview(cwd, path, id) {
      if (host.hidden || pane !== 'browser') open('browser');
      return browser.openFilePreview(cwd, path, id);
    },
    askSide(question) {
      const { id } = session();
      const draft = side?.owner === sideKey() ? side.draft : sideDraftsByPrimaryId.get(id);
      const chat = id && sessions().find((entry) => entry.sideOf === id);
      if (question && (draft?.text || draft?.sending || (chat && active().includes(chat.id)))) return false;
      open('side', { sideQuestion: question });
      return true;
    },
    setModal: browser.setModal,
    refreshProject() {
      if (side && side.owner !== sideKey()) side = undefined;
      const sameProject = root === session().cwd;
      if (!sameProject) {
        root = session().cwd;
        filePath = '';
        terminals.reset(root);
      }
      if (!host.hidden && ['files', 'changes', 'terminal', 'side', 'browser'].includes(pane)) {
        open(pane, { projectDiff: sameProject && showingProjectDiff });
      }
    },
    onEvent(event) {
      if (event.type === 'index') review.retainSessions(sessions());
      if (event.type === 'recordUpdate' && event.affectsChanges) refreshChanges?.(event.id);
      browser.onEvent(event);
      terminals.onEvent(event);
      if (!side) return;
      if (event.type === 'index') {
        const revision = sessions().find((entry) => entry.id === side.id)?.rewindRevision?.id;
        if (pane === 'side' && revision !== side.rewindRevision) open('side');
        else side.render?.();
        return;
      }
      if (event.id !== side.id) return;
      if (event.type === 'partial') {
        side.partial = event.text;
        if (side.partialNode?.isConnected) {
          const scroll = side.partialNode.parentElement;
          const nearBottom = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 64;
          side.partialNode.textContent = side.partial;
          side.partialNode.hidden = !side.partial;
          if (nearBottom) scroll.scrollTop = scroll.scrollHeight;
        }
        return;
      }
      if (event.type === 'record' || event.type === 'recordUpdate') {
        side.records.set(event.record.id, event.record);
        if (event.record.type === 'assistant') side.partial = '';
      }
      if (event.type === 'permission') side.pending.set(event.pending.requestId, event.pending);
      if (event.type === 'permissionDone') side.pending.delete(event.requestId);
      if (event.type === 'complete') { side.partial = ''; side.pending.clear(); side.records = new Map(event.records.map((entry) => [entry.id, entry])); }
      side.render?.();
    },
  };
}
