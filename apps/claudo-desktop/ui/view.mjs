import { parseChatReference } from './chat-reference.mjs';
import { chatMediaType } from './preview-kind.mjs';

const shapes = {
  plus: 'M12 5v14M5 12h14',
  search: 'M21 21l-5-5m2-5a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  layers: 'M8 7V4h12v13h-4M4 8h12v12H4z',
  fork: 'M9 8v8m0-4h5a3 3 0 0 0 3-3v-1M11 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm0 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8-12a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  plug: 'M9 4v5m6-5v5M7 9h10v3a5 5 0 0 1-5 5v3m-5-8a5 5 0 0 0 5 5',
  more: 'M5 12h.1M12 12h.1m6.9 0h.1',
  grip: 'M9 5h.1M15 5h.1M9 12h.1M15 12h.1M9 19h.1M15 19h.1',
  chevron: 'm7 10 5 5 5-5',
  right: 'm10 7 5 5-5 5',
  sidebar: 'M3 5h18v14H3zM9 5v14',
  panel: 'M3 5h18v14H3zM15 5v14',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.1M4 12h.1M4 18h.1',
  folder: 'M3 7V5h6l3 3h9v11H3V7z',
  computer: 'M6 5h12l1 11H5zM5 16l-2 3h18l-2-3',
  monitor: 'M3 5h18v12H3zM9 21h6m-3-4v4',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM2 12h20M12 2c5 5 5 15 0 20M12 2c-5 5-5 15 0 20',
  terminal: 'm4 6 6 6-6 6m9 1h7',
  chat: 'M21 11a8 8 0 0 1-8 8H5l1.4-3.8A8 8 0 1 1 21 11Z',
  mic: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zm-3 7a6 6 0 0 0 12 0m-6 6v3',
  up: 'M12 19V5m-6 6 6-6 6 6',
  down: 'M12 5v14m-6-6 6 6 6-6',
  stop: 'M7 7h10v10H7z',
  close: 'm6 6 12 12M18 6 6 18',
  check: 'm5 12 5 5L20 7',
  pin: 'M9 4h6m-5 0v5l-3 3v2h10v-2l-3-3V4m-2 10v6',
  archive: 'M4 4h16v4H4zm1 4v12h14V8m-9 4h4',
  paperclip: 'm8 13 7-7a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7l9-9m-4 10a1.5 1.5 0 0 0 2 2l7-7',
  slash: 'M4 4h16v16H4zm5 12 6-8',
  key: 'M14 8a4 4 0 1 1 8 0 4 4 0 0 1-8 0ZM15 11l-8 9H3v-4l8-8',
  settings: 'M10 2h4l1 3 3 1 3 2-1 4 1 4-3 2-3 1-1 3h-4l-1-3-3-1-3-2 1-4-1-4 3-2 3-1zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  keyboard: 'M2 6h20v12H2zM6 10h.1M10 10h.1M14 10h.1M18 10h.1M6 14h.1m4 0h8',
  use: 'M4 18a9 9 0 1 1 16 0m-8-4 3-5',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 9a3 3 0 1 1 4 3c-1 .6-1 1.5-1 2m0 3h.1',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 11v6m0-10h.1',
  history: 'M3 12a9 9 0 1 1 3 7m-3-13v6h6m3-5v6l4 2',
  edit: 'm4 16 10-10 4 4L8 20H4zm10-10 2-2a2.8 2.8 0 0 1 4 4l-2 2',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  file: 'M5 3h10l4 4v14H5zM14 3v5h5',
  warning: 'M12 3 2 20h20L12 3zM12 9v4m0 3h.1',
};

export const $ = (id) => document.getElementById(id);
export const el = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', shapes[name] || shapes.info);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.65');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

export function row(label, action, start, end) {
  const button = el('button', 'row');
  button.type = 'button';
  if (start) button.append(icon(start));
  button.append(el('span', '', label));
  if (end) button.append(el('span', 'keycap', end));
  if (action) button.addEventListener('click', action);
  return button;
}

export function action(label, fn, primary = false) {
  const button = el('button', primary ? 'action primary' : 'action', label);
  button.type = 'button';
  button.addEventListener('click', fn);
  return button;
}

function referenceButton(reference, label, openReference) {
  const button = el('button', 'record-reference', label);
  button.type = 'button';
  button.title = reference.kind === 'web' ? reference.url
    : reference.path + (reference.line ? ':' + reference.line + ':' + reference.column : '');
  button.addEventListener('click', (event) => openReference(reference, event));
  if (reference.kind === 'file') {
    button.setAttribute('aria-controls', 'popover');
    button.setAttribute('aria-expanded', 'false');
    const context = (event) => {
      event.preventDefault();
      event.stopPropagation();
      openReference(reference, event);
    };
    button.addEventListener('contextmenu', context);
    button.addEventListener('keydown', (event) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) context(event);
    });
  }
  return button;
}

function bareWebAddress(value) {
  let depth = 0;
  let end = value.length;
  for (let index = 0; index < value.length; index++) {
    if (value[index] === '(') depth++;
    else if (value[index] === ')') {
      if (!depth) { end = index; break; }
      depth--;
    }
  }
  return value.slice(0, end).replace(/[.,;:!?]+$/, '');
}

function inline(target, text, openReference, onReference) {
  const tokens = /(`([^`\n]+)`|\*\*([^*\n]+)\*\*|!?\[([^\]\n]*)\]\(((?:[^\s()]|\([^\s()]*\))+)\)|<(https?:\/\/[^<>\s]+)>|\b(https?:\/\/[^<>\s`"\[\]]+))/gi;
  let at = 0;
  for (const match of text.matchAll(tokens)) {
    target.append(text.slice(at, match.index));
    const bare = match[7] && bareWebAddress(match[7]);
    const value = match[2] ?? match[5] ?? match[6] ?? bare;
    const label = (match[2] ?? match[4] ?? match[6] ?? bare) || value;
    const ref = openReference && value && parseChatReference(value, { inlineCode: Boolean(match[2]) });
    if (ref) {
      target.append(referenceButton(ref, label, openReference));
      onReference?.(ref, label);
    }
    else if (match[2]) target.append(el('code', '', match[2]));
    else if (match[3]) {
      const strong = el('strong');
      inline(strong, match[3], openReference, onReference);
      target.append(strong);
    }
    else target.append(label);
    if (match[7] && bare) target.append(match[7].slice(bare.length));
    at = match.index + match[0].length;
  }
  target.append(text.slice(at));
}

export function prose(target, text, openReference, onReference) {
  let pending = [];
  let list;
  let code;
  const flush = () => {
    if (!pending.length) return;
    const p = el('p');
    inline(p, pending.join('\n'), openReference, onReference);
    target.append(p);
    pending = [];
  };
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) {
      flush(); list = undefined;
      if (code) {
        const pre = el('pre'); pre.append(el('code', '', code.join('\n'))); target.append(pre); code = undefined;
      } else code = [];
      continue;
    }
    if (code) { code.push(line); continue; }
    const item = line.match(/^\s*([-*]|\d+\.)\s+(.*)$/);
    if (item) {
      flush();
      const tag = /^\d/.test(item[1]) ? 'OL' : 'UL';
      if (!list || list.tagName !== tag) { list = el(tag.toLowerCase()); target.append(list); }
      const li = el('li'); inline(li, item[2], openReference, onReference); list.append(li);
      continue;
    }
    list = undefined;
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) { flush(); const h = el('h3'); inline(h, heading[1], openReference, onReference); target.append(h); }
    else if (!line.trim()) flush();
    else pending.push(line);
  }
  if (code) { const pre = el('pre'); pre.append(el('code', '', code.join('\n'))); target.append(pre); }
  flush();
}

export function attachmentView(item, remove) {
  const entry = el('div', 'attachment');
  if (item.optimized) entry.title = 'Изображение уменьшено для лимита Клаудо';
  if (item.preview?.startsWith('data:image/')) {
    const image = el('img');
    image.src = item.preview;
    image.alt = item.name;
    entry.append(image);
  } else {
    entry.append(icon('file'), el('span', '', item.name));
    if (item.transfer === 'copy' || item.transfer === 'path') {
      const copy = item.transfer === 'copy';
      entry.title = copy ? 'Копия файла отправляется на SSH-сервер' : 'Локальный путь: Claude читает файл только в разрешённой папке';
      entry.append(el('small', 'muted', copy ? 'Копия' : 'Путь'));
    }
  }
  if (remove) {
    const button = el('button', 'icon');
    button.type = 'button';
    button.ariaLabel = 'Удалить вложение: ' + item.name;
    button.append(icon('close'));
    button.addEventListener('click', remove);
    entry.append(button);
  }
  return entry;
}

function mediaCard({ id, videoRevision, findMedia }, originalPath, label, kind, expectedRevision, openReference) {
  const card = el('div', 'chat-media');
  function show(path = originalPath, loadNow = false) {
    const media = el(kind === 'image' ? 'img' : 'video');
    const query = new URLSearchParams({ chat: id, path });
    if (expectedRevision) query.set('revision', expectedRevision);
    const source = () => 'claudo-desktop://media/?' + query;
    const onError = () => {
      if (!media.isConnected) return;
      if (expectedRevision) {
        card.replaceChildren(el('span', 'muted', 'Предпросмотр недоступен: файл изменился после чтения или больше недоступен.'));
        return;
      }
      const status = el('div', 'muted', 'Не удалось открыть предпросмотр: ' + (path === originalPath ? label : path));
      status.setAttribute('role', 'status');
      const retry = action('Повторить', () => show(path, true));
      card.replaceChildren(status, retry);
      if (!findMedia || !openReference) return;
      const matches = el('div');
      const find = action('Найти в проекте', async () => {
        find.disabled = true;
        matches.replaceChildren();
        status.textContent = 'Ищем файл в папке проекта…';
        try {
          const { paths, partial, present } = await findMedia(originalPath);
          if (!find.isConnected) return;
          status.textContent = paths.length ? (partial ? 'Найдены не все совпадения. Выберите файл:' : 'Выберите файл для предпросмотра:')
            : present ? 'Файл есть на диске, но предпросмотр не загрузился. Повторите попытку или откройте файл через меню ссылки.'
              : partial ? 'Не удалось проверить всю папку проекта. Совпадений пока нет.'
              : 'В локальной папке проекта не найден файл с похожим именем. Возможно, файл остался на сервере.';
          for (const match of paths) {
            const row = el('div');
            row.append(action(match, () => {
              show(match, true);
              card.querySelector('.record-reference')?.focus({ preventScroll: true });
            }));
            matches.append(row);
          }
        } catch {
          if (find.isConnected) status.textContent = 'Не удалось найти файл в папке проекта.';
        } finally { find.disabled = false; }
      });
      card.append(' ', find, matches);
    };
    media.addEventListener('error', onError, { once: true });
    card.replaceChildren(media);
    if (path !== originalPath && openReference) {
      card.prepend(referenceButton({ kind: 'file', path }, path, openReference));
    }
    if (kind === 'image') {
      media.alt = label;
      media.loading = 'lazy';
      media.decoding = 'async';
      media.src = source();
      return;
    }
    media.setAttribute('aria-label', label);
    media.controls = true;
    media.playsInline = true;
    media.preload = 'metadata';
    const load = async () => {
      try {
        query.set('revision', await videoRevision(path));
        if (media.isConnected) media.src = source();
      } catch { onError(); }
    };
    if (loadNow) void load();
    else {
      media.dataset.deferred = '';
      media.addEventListener('chat-media-visible', load, { once: true });
    }
  }
  show();
  return card;
}

export function recordView(record, openReference, mediaContext) {
  const node = el('article', 'record ' + record.type);
  node.id = 'message-' + record.id;
  if (record.type === 'user') {
    if (record.attachments?.length) {
      const files = el('div', 'message-attachments');
      files.append(...record.attachments.map((item) => attachmentView(item)));
      node.append(files);
      if (mediaContext) for (const item of record.attachments) {
        if (typeof item.previewPath === 'string' && chatMediaType(item.previewPath)?.kind === 'video') {
          node.append(mediaCard(mediaContext, item.previewPath, item.name, 'video'));
        }
      }
    }
    if (record.text) node.append(el('div', 'bubble', record.text));
  } else if (record.type === 'assistant') {
    node.dir = 'auto';
    const cards = new Map();
    prose(node, record.text, openReference, mediaContext ? (ref, label) => {
      if (ref.kind !== 'file' || ref.line || cards.has(ref.path) || cards.size >= 8) return;
      const type = chatMediaType(ref.path);
      if (type) cards.set(ref.path, mediaCard(mediaContext, ref.path, label, type.kind, undefined, openReference));
    } : undefined);
    node.append(...cards.values());
  } else if (record.type === 'tool') {
    const details = el('details');
    const names = { Bash: 'Команда', Read: 'Чтение файла', Write: 'Запись файла', Edit: 'Изменение файла', Glob: 'Поиск файлов', Grep: 'Поиск по файлам', WebSearch: 'Веб-поиск' };
    const status = record.outcome === 'success' ? ' · выполнено' : record.outcome === 'error' ? ' · не выполнено' : '';
    details.append(el('summary', '', (names[record.text] || record.text) + status), el('pre', '', record.detail));
    if (record.output) details.append(el('pre', '', record.output));
    const inlineImage = mediaContext && record.text === 'Read' && record.outcome === 'success' && record.toolImage === true;
    if (!inlineImage && mediaContext && record.outcome === 'success' && typeof record.previewPath === 'string' &&
        chatMediaType(record.previewPath)?.kind === 'image') {
      details.append(mediaCard(mediaContext, record.previewPath, record.previewPath, 'image', record.previewRevision));
    }
    if (record.outcome === 'error') details.classList.add('tool-error');
    node.append(details);
    if (inlineImage) {
      const preview = el('div', 'chat-media');
      const img = el('img');
      img.alt = 'Изображение из результата чтения';
      img.decoding = 'async';
      img.loading = 'lazy';
      img.addEventListener('error', () => preview.remove(), { once: true });
      img.src = 'claudo-desktop://media/read?' + new URLSearchParams({ chat: mediaContext.id, record: record.id });
      preview.append(img);
      node.append(preview);
    }
  } else node.textContent = record.text;
  return node;
}
