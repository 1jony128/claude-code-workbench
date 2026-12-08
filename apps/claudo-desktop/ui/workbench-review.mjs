import { action, el, icon } from './view.mjs';

const limit = 24;
const noteKey = ({ recordId, line }) => recordId + ':' + line;
const fileName = (path) => path.split(/[/\\]/).at(-1);
function location(row) {
  if (row.after) return 'новая строка ' + row.after;
  if (row.before) return 'старая строка ' + row.before;
  return 'фрагмент без номера';
}

export function diffView(lines, comment) {
  const patch = el('div', 'workbench-diff');
  patch.dir = 'ltr';
  for (const [line, row] of lines.entries()) {
    const item = el('div', 'workbench-diff-line ' + row.kind);
    item.append(comment?.(line, row) ?? el('span'),
      el('span', 'workbench-diff-number', row.before ?? ''),
      el('span', 'workbench-diff-number', row.after ?? ''),
      el('span', 'workbench-diff-text', (row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ' ') + row.text));
    patch.append(item);
  }
  return patch;
}

export function createWorkbenchReview(request) {
  const chats = new Map();
  let mounted;
  let knownCount = 0;
  function count() {
    let total = 0;
    for (const state of chats.values()) total += state.notes.size + Number(Boolean(state.draft?.text.trim()) &&
      !state.notes.has(noteKey(state.draft)));
    return total;
  }
  window.addEventListener('beforeunload', (event) => {
    if (knownCount) event.preventDefault();
  });
  function publishCount() {
    const total = count();
    if (knownCount !== total) {
      knownCount = total;
      void request('reviewDrafts', total).catch(() => {});
    }
  }
  function notify(state) {
    publishCount();
    if (mounted?.state === state && mounted.target.isConnected) mounted.render();
  }

  function show(target, id, source = 'session') {
    const key = JSON.stringify([id, source]);
    const state = chats.get(key) ?? { id, notes: new Map(), status: '' };
    chats.set(key, state);
    const box = el('section', 'workbench-review');
    const toolbar = el('div', 'workbench-tools');
    const title = el('span', 'workbench-path');
    const send = action('Отправить комментарии', () => void submit(), true);
    send.classList.add('workbench-review-send');
    toolbar.append(title, send);
    const status = el('p', 'workbench-help muted');
    status.setAttribute('role', 'status');
    const notes = el('div', 'workbench-review-notes');
    const form = el('form', 'workbench-review-form');
    const context = el('label', 'workbench-path');
    const input = el('textarea', 'field workbench-review-input');
    input.id = 'workbench-change-comment';
    input.maxLength = 2000;
    input.placeholder = 'Что нужно изменить?';
    context.htmlFor = input.id;
    const cancel = action('Отменить', () => cancelDraft());
    const add = el('button', 'action primary', 'Добавить');
    add.type = 'submit';
    const buttons = el('div', 'workbench-tools');
    buttons.append(cancel, add);
    form.append(context, input, buttons);
    box.append(toolbar, status, form, notes);

    function render() {
      box.hidden = !state.draft && !state.notes.size && !state.status && !state.sending;
      form.hidden = !state.draft;
      send.hidden = !state.notes.size;
      send.disabled = Boolean(state.sending);
      title.textContent = 'Комментариев: ' + state.notes.size;
      status.hidden = !state.status;
      if (status.textContent !== state.status) status.textContent = state.status;
      if (state.draft) {
        context.textContent = fileName(state.draft.path) + ' · ' + location(state.draft.row);
        if (input.value !== state.draft.text) input.value = state.draft.text;
        input.readOnly = Boolean(state.sending);
        add.disabled = !state.draft.text.trim() || Boolean(state.sending);
        cancel.disabled = Boolean(state.sending);
      }
      notes.replaceChildren(...[...state.notes.values()].map((note) => {
        const item = el('div', 'workbench-review-note');
        const heading = el('p', 'muted', fileName(note.path) + ' · ' + location(note.row));
        heading.title = note.path;
        const body = el('p', '', note.text);
        const tools = el('div', 'workbench-tools');
        const edit = action('Изменить', () => begin(note));
        const remove = action('Удалить', () => {
          if (state.sending) return;
          state.notes.delete(noteKey(note));
          if (state.draft && noteKey(state.draft) === noteKey(note)) state.draft = undefined;
          state.status = '';
          notify(state);
        });
        edit.disabled = remove.disabled = Boolean(state.sending);
        tools.append(edit, remove);
        item.append(heading, body, tools);
        return item;
      }));
    }

    function begin(note, trigger) {
      if (state.sending) return;
      const key = noteKey(note);
      if (state.draft && noteKey(state.draft) !== key && state.draft.text.trim() &&
          state.draft.text !== state.notes.get(noteKey(state.draft))?.text) {
        state.status = 'Сначала добавьте или отмените открытый комментарий.';
      } else if (state.notes.size >= limit && !state.notes.has(key)) {
        state.status = 'Можно отправить не больше 24 комментариев за раз.';
      } else {
        if (!state.draft || noteKey(state.draft) !== key) state.draft = { ...note, text: state.notes.get(key)?.text ?? '' };
        state.status = '';
        if (mounted?.state === state) mounted.anchor = trigger;
      }
      notify(state);
      if (state.draft) input.focus();
    }

    function cancelDraft() {
      if (!state.draft || state.sending) return;
      state.draft = undefined;
      state.status = '';
      notify(state);
      if (mounted?.state === state) mounted.anchor?.focus();
    }

    function addDraft() {
      if (!state.draft?.text.trim() || state.sending) return false;
      const { recordId, line, path, row, text, anchor } = state.draft;
      state.notes.set(noteKey({ recordId, line }), { recordId, line, path, row, text: text.trim(), anchor });
      state.draft = undefined;
      state.status = '';
      notify(state);
      if (mounted?.state === state) mounted.anchor?.focus();
      return true;
    }

    async function submit() {
      if (state.sending) return;
      if (state.draft) {
        if (!state.draft.text.trim()) {
          state.status = 'Введите комментарий или отмените редактирование перед отправкой.';
          notify(state);
          if (mounted?.state === state) input.focus();
          return;
        }
        addDraft();
      }
      if (!state.notes.size) return;
      const comments = [...state.notes.values()].map(({ recordId, line, text, path, anchor }) =>
        source === 'project' ? { anchor, path, line, text } : { recordId, line, text });
      state.sending = true;
      state.status = 'Добавляю комментарии в чат…';
      notify(state);
      try {
        const result = await request(source === 'project' ? 'sendProjectChangeReview' : 'sendChangeReview', { id, comments });
        if (result === 'sending' || result === 'queued') {
          state.notes.clear();
          state.draft = undefined;
          state.status = result === 'queued' ? 'Комментарии добавлены в очередь.' : 'Комментарии отправлены в чат.';
        } else state.status = 'Комментарии не отправлены.';
      } catch (error) {
        state.status = error.message || 'Не удалось отправить комментарии.';
      } finally {
        state.sending = false;
        notify(state);
      }
    }

    input.oninput = () => {
      if (!state.draft || state.sending) return;
      const hadText = Boolean(state.draft.text.trim());
      state.draft.text = input.value;
      if (hadText !== Boolean(input.value.trim())) publishCount();
      add.disabled = !input.value.trim();
    };
    form.onsubmit = (event) => { event.preventDefault(); addDraft(); };
    target.addEventListener('keydown', (event) => {
      if (event.isComposing || event.repeat) return;
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && (state.notes.size || state.draft?.text.trim())) {
        event.preventDefault();
        event.stopPropagation();
        void submit();
      } else if (event.target === input && event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        addDraft();
      } else if (event.target === input && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelDraft();
      }
    });

    mounted = { state, target, render };
    render();
    return {
      box,
      diff({ path, recordId, lines, anchor }) {
        return diffView(lines, (line, row) => {
          const button = action('', () => begin({ recordId, path, line, row, anchor }, button));
          button.classList.add('icon', 'small-icon');
          button.title = button.ariaLabel = 'Комментировать: ' + fileName(path) + ', ' + location(row);
          button.append(icon('plus'));
          return button;
        });
      },
    };
  }

  return {
    show,
    hide() { mounted = undefined; },
    retainSessions(sessions) {
      if (!chats.size) return;
      const current = new Set(sessions.map(({ id }) => id));
      for (const [key, state] of chats) if (!current.has(state.id)) chats.delete(key);
      publishCount();
    },
  };
}
