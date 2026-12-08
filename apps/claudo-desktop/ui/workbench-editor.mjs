import { action, el } from './view.mjs';

const preference = 'claudo.files.autosave.v1';
const dirty = (draft) => draft.text !== draft.base;
const fileKey = (cwd, path) => JSON.stringify([cwd, path]);

export function createWorkspaceEditor(request) {
  const drafts = new Map();
  let autoSave = true;
  try { autoSave = localStorage.getItem(preference) !== 'off'; } catch { /* Use the default. */ }
  let mounted;
  let reported = 0;
  window.addEventListener('beforeunload', (event) => {
    if (drafts.size) event.preventDefault();
  });

  function update(draft) {
    if (draft.saving || dirty(draft)) drafts.set(draft.key, draft);
    else drafts.delete(draft.key);
    if (reported !== drafts.size) {
      reported = drafts.size;
      void request('workspaceDrafts', reported).catch(() => {});
    }
    if (mounted?.draft === draft) mounted.render();
  }

  function schedule(draft) {
    clearTimeout(draft.timer);
    if (!autoSave || !dirty(draft) || draft.saving || draft.conflict || draft.error || !draft.writable) return;
    draft.timer = setTimeout(() => void save(draft), 600);
  }

  async function save(draft, overwrite = false) {
    clearTimeout(draft.timer);
    if (draft.saving || !draft.writable || !dirty(draft) || (draft.conflict && !overwrite)) return;
    const text = draft.text;
    draft.saving = true;
    draft.error = '';
    update(draft);
    try {
      const { revision, conflict } = await request('workspaceSave', {
        ...draft.scope, text, revision: overwrite ? draft.conflict : draft.revision,
      });
      if (conflict) draft.conflict = revision;
      else {
        draft.base = text;
        draft.revision = revision;
        draft.conflict = undefined;
        draft.saved = true;
      }
    } catch (error) {
      draft.error = error.message || 'Не удалось сохранить файл.';
    } finally {
      draft.saving = false;
      update(draft);
      schedule(draft);
    }
  }

  async function discard(draft, goBack) {
    if (draft.saving) return;
    clearTimeout(draft.timer);
    if (!draft.writable) {
      draft.text = draft.base;
      update(draft);
      goBack();
      return;
    }
    draft.saving = true;
    draft.discarding = true;
    update(draft);
    try {
      const latest = await request('workspacePreview', { ...draft.scope, editor: true });
      if (typeof latest.text !== 'string') throw new Error('Файл больше нельзя открыть как текст.');
      draft.base = draft.text = latest.text;
      draft.revision = latest.revision;
      draft.writable = Boolean(latest.revision);
      draft.conflict = undefined;
      draft.error = '';
      draft.saved = false;
    } catch (error) {
      draft.error = error.message || 'Не удалось открыть текущую версию с диска.';
    } finally {
      draft.saving = false;
      draft.discarding = false;
      update(draft);
    }
  }

  function mount(file, scope, goBack) {
    const key = fileKey(scope.cwd, scope.path);
    const draft = drafts.get(key) ?? { key, text: file.text, base: file.text, revision: file.revision };
    draft.scope = scope;
    draft.writable = Boolean(file.revision);
    if (!draft.saving && draft.revision !== file.revision) draft.conflict = file.revision;

    const layout = el('div', 'workbench-file-edit');
    const field = el('textarea', 'workbench-file-editor');
    field.dir = 'ltr';
    field.wrap = 'off';
    field.spellcheck = false;
    field.ariaLabel = 'Содержимое файла: ' + scope.path;
    field.value = draft.text;
    const bar = el('div', 'workbench-editor-controls');
    const label = el('label', 'workbench-auto-save');
    const check = el('input');
    check.type = 'checkbox';
    check.checked = autoSave;
    label.append(check, el('span', '', 'Автосохранение'));
    const status = el('span', 'muted workbench-editor-status');
    status.setAttribute('role', 'status');
    const apply = action('Сохранить', () => void save(draft), true);
    const cancel = action('Отменить правки', () => void discard(draft, goBack));
    const override = action('Перезаписать', () => void save(draft, true), true);
    bar.append(label, status, cancel, apply, override);
    layout.append(field, bar);

    function render() {
      field.readOnly = !draft.writable || Boolean(draft.discarding);
      if (field.value !== draft.text) field.value = draft.text;
      const message = draft.discarding ? 'Читаю файл с диска…' : draft.saving ? 'Сохраняю…' : !draft.writable
        ? (dirty(draft) ? 'Файл недоступен для записи. Вы можете скопировать или отменить правки.' : 'Только чтение.')
        : draft.error ? draft.error : draft.conflict ? 'Файл изменился на диске.'
        : dirty(draft) ? 'Есть несохранённые правки.' : draft.saved ? 'Сохранено.' : '';
      if (status.textContent !== message) status.textContent = message;
      status.classList.toggle('has-error', Boolean(draft.error || draft.conflict));
      apply.hidden = Boolean(draft.conflict || (autoSave && !draft.error) || !draft.writable);
      apply.disabled = draft.saving || !dirty(draft);
      cancel.hidden = !dirty(draft);
      cancel.disabled = draft.saving;
      override.hidden = !draft.writable || !draft.conflict;
      override.disabled = draft.saving || !dirty(draft);
    }

    field.oninput = () => {
      draft.text = field.value;
      draft.error = '';
      draft.saved = false;
      update(draft);
      schedule(draft);
    };
    field.onkeydown = (event) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.code === 'KeyS') {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat && !event.isComposing) void save(draft);
      }
    };
    check.onchange = () => {
      autoSave = check.checked;
      try { localStorage.setItem(preference, autoSave ? 'on' : 'off'); } catch { /* Works for this window. */ }
      for (const pending of drafts.values()) schedule(pending);
      render();
    };
    mounted = { draft, render };
    render();
    return layout;
  }

  return {
    mount,
    hasDraft: (cwd, path) => drafts.has(fileKey(cwd, path)),
    draftPaths: (cwd) => [...drafts.values()].filter((pending) => pending.scope.cwd === cwd).map((pending) => pending.scope.path),
    detach() { mounted = undefined; },
  };
}
