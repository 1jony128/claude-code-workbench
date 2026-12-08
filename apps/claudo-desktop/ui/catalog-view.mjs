import { action, el, icon, row } from './view.mjs';

const titles = new Map([
  ['superpowers', 'Superpowers'], ['frontend-design', 'Frontend Design'], ['feature-dev', 'Feature Dev'],
  ['remotion', 'Remotion'], ['meshy', 'Meshy'], ['engineering', 'Engineering'],
]);
const favored = ['superpowers', 'frontend-design', 'engineering', 'feature-dev', 'remotion', 'meshy'];
const filters = [['all', 'Все'], ['connector', 'Коннекторы'], ['skill', 'Skills']];
const displayName = (entry) => titles.get(entry.name) || entry.name;
const asFormLabel = (title, field) => { const label = el('label', 'catalog-field'); label.append(title, field); return label; };

export function createCatalogView({ host, invoke, openDialog, closeDialog, onClose, onNotice }) {
  let records;
  let pending;
  let filter = 'all';
  let expanded = '';
  let generation = 0;
  let operationActive = false;

  const head = el('header', 'catalog-heading');
  const close = action('Назад к чату', onClose);
  close.classList.add('catalog-close');
  head.append(el('h1', '', 'Плагины'), close);
  const controls = el('div', 'catalog-controls');
  const search = el('label', 'catalog-search');
  search.append(icon('search'));
  const input = el('input');
  input.type = 'search';
  input.ariaLabel = 'Поиск плагинов';
  input.placeholder = 'Поиск';
  search.append(input);
  const tabs = el('div', 'catalog-tabs');
  tabs.setAttribute('aria-label', 'Тип плагинов');
  for (const [id, caption] of filters) {
    const button = action(caption, () => {
      filter = id; expanded = ''; render();
    });
    button.dataset.filter = id;
    tabs.append(button);
  }
  const add = action('Добавить', () => connectionDialog(), true);
  add.classList.add('catalog-add');
  add.append(icon('plus'));
  const refresh = el('button', 'icon');
  refresh.type = 'button';
  refresh.ariaLabel = 'Обновить каталог';
  refresh.title = 'Обновить каталог';
  refresh.append(icon('history'));
  refresh.onclick = () => void load(true);
  controls.append(search, tabs, refresh, add);
  const content = el('div', 'catalog-content');
  host.append(head, controls, content);

  function matches(item, query) {
    return (filter === 'all' || item.kind === filter) && (!query ||
      [item.name, displayName(item), item.description, item.publisher].some((part) => part?.toLocaleLowerCase().includes(query)));
  }

  function entryRow(entry) {
    const button = el('button', 'catalog-entry');
    button.type = 'button';
    button.dataset.pluginId = entry.id;
    button.onclick = () => showEntry(entry);
    const mark = el('span', 'catalog-glyph', displayName(entry).charAt(0).toUpperCase());
    mark.dataset.kind = entry.kind;
    mark.dataset.service = entry.id;
    mark.setAttribute('aria-hidden', 'true');
    if (entry.kind === 'skill') mark.replaceChildren(icon('slash'));
    const info = el('span', 'catalog-entry-info');
    const heading = el('span', 'catalog-entry-name', displayName(entry));
    if (entry.enabled) heading.append(el('span', 'catalog-badge', 'Подключён'));
    else if (entry.installed) heading.append(el('span', 'catalog-badge', 'Отключён'));
    info.append(heading, el('span', 'catalog-description', entry.description || 'Плагин Claude Code'),
      el('span', 'catalog-meta', (entry.kind === 'connector' ? 'Коннектор' : 'Skills') + (entry.publisher ? ' · ' + entry.publisher : '')));
    button.append(mark, info, icon('right'));
    return button;
  }

  function section(title, key, entries, limit) {
    const block = el('section', 'catalog-section');
    const heading = el('div', 'catalog-section-head');
    heading.append(el('h2', '', title));
    if (entries.length > limit) {
      const toggle = action(expanded === key ? 'Свернуть' : 'Показать всё', () => {
        expanded = expanded === key ? '' : key;
        render();
      });
      heading.append(toggle);
    }
    const grid = el('div', 'catalog-grid');
    grid.append(...entries.slice(0, expanded === key ? 80 : limit).map(entryRow));
    if (expanded === key && entries.length > 80) grid.append(el('p', 'muted', 'Уточните поиск, чтобы увидеть другие результаты.'));
    block.append(heading, grid);
    return block;
  }

  function render() {
    const query = input.value.trim().toLocaleLowerCase();
    for (const button of tabs.children) button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
    refresh.disabled = Boolean(pending);
    content.replaceChildren();
    if (!records) { content.append(el('p', 'muted', 'Загружаю каталог Claude Code…')); return; }
    if (records.warning) content.append(el('p', 'catalog-warning', records.warning + ' Коннекторы и сохранённые плагины доступны.'));
    const items = [...records.connectors, ...records.skills].filter((entry) => matches(entry, query));
    if (query || filter !== 'all') {
      if (items.length) content.append(section(query ? 'Результаты поиска' : filter === 'connector' ? 'Коннекторы' : 'Skills', 'results', items, 20));
      else content.append(el('p', 'muted', 'Плагины не найдены.'));
      return;
    }
    const installed = items.filter((entry) => entry.enabled || entry.installed);
    if (installed.length) content.append(section('Ваши плагины', 'installed', installed, 4));
    else {
      const block = el('section', 'catalog-section');
      block.append(el('h2', '', 'Ваши плагины'), el('p', 'muted', 'Подключите плагин из каталога. Он появится здесь.'));
      content.append(block);
    }
    const skills = items.filter((entry) => entry.kind === 'skill' && !entry.installed);
    const connectors = items.filter((entry) => entry.kind === 'connector' && !entry.enabled);
    const promoted = favored.flatMap((name) => skills.filter((item) => item.name === name));
    if (connectors.length || promoted.length) content.append(section('Популярные', 'popular', [...connectors, ...promoted], 12));
    if (skills.length) content.append(section('Рабочие процессы и Skills', 'skills', skills, 12));
  }

  async function load(force = false) {
    if (pending) return pending;
    const ticket = ++generation;
    pending = invoke('pluginCatalog', force);
    render();
    try {
      const data = await pending;
      if (ticket === generation) records = data;
    } catch (error) {
      if (ticket === generation) {
        records ??= { connectors: [], skills: [] };
        records.warning = error.message;
      }
    } finally {
      pending = null;
      if (ticket === generation) render();
    }
  }

  async function operation(body, context, buttons, fn, optionalCancel) {
    if (operationActive) return;
    operationActive = true;
    const message = el('p', 'dialog-body-text', context ? 'Завершите вход в открывшемся браузере.' : 'Подождите, выполняю операцию…');
    message.setAttribute('role', 'status');
    body.append(message);
    for (const button of buttons) button.disabled = true;
    const abort = optionalCancel && action('Отменить вход', () => void invoke('cancelPluginAuth', optionalCancel).catch(onNotice));
    if (abort) body.append(abort);
    try {
      const changed = await fn();
      if (changed) {
        if (message.isConnected) closeDialog();
        await load(true);
      }
    } catch (error) {
      message.textContent = error.message;
      message.classList.add('catalog-warning');
      return;
    } finally {
      operationActive = false;
      for (const button of buttons) button.disabled = false;
      abort?.remove();
      if (!message.classList.contains('catalog-warning')) message.remove();
    }
  }

  function showEntry(entry) {
    if (entry.kind === 'connector' && !entry.enabled) { connectionDialog(entry); return; }
    const body = openDialog(displayName(entry));
    body.append(el('p', 'dialog-body-text', entry.description), el('p', 'muted', entry.publisher || 'Claude Code'));
    const actions = el('div', 'actions');
    const buttons = [];
    const mutate = (caption, command, primary = false) => {
      const button = action(caption, () => void operation(body, false, buttons,
        () => invoke('changePlugin', { id: entry.id, command })), primary);
      buttons.push(button);
      return button;
    };
    if (entry.kind === 'connector') {
      const button = action('Отключить', () => void operation(body, false, [button],
        () => invoke('disconnectPlugin', entry.id)));
      actions.append(button);
    } else if (!entry.installed) actions.append(mutate('Установить', 'install', true));
    else {
      actions.append(mutate('Удалить', 'uninstall'), entry.enabled
        ? mutate('Отключить', 'disable') : mutate('Включить', 'enable', true));
    }
    body.append(actions);
  }

  function connectionDialog(entry) {
    const body = openDialog(entry ? entry.name : 'Добавить коннектор');
    body.append(el('p', 'dialog-body-text', entry?.description || 'Добавьте удалённый HTTPS-сервер MCP.'));
    const form = el('form', 'catalog-form');
    const name = el('input', 'field');
    const endpoint = el('input', 'field');
    const clientId = el('input', 'field');
    const secret = el('input', 'field');
    if (!entry) {
      name.required = true; name.placeholder = 'my-server'; name.pattern = '[a-z][a-z0-9_\\-]{1,48}';
      endpoint.type = 'url'; endpoint.required = true; endpoint.placeholder = 'https://example.com/mcp';
      form.append(asFormLabel('Имя', name), asFormLabel('Адрес MCP', endpoint));
    }
    const optionalOAuth = records?.nativeSsh && !entry?.oauth;
    if (entry?.oauth || optionalOAuth) {
      clientId.required = Boolean(entry?.oauth);
      secret.type = 'password'; secret.autocomplete = 'off';
      const fields = [el('p', 'dialog-body-text', entry?.oauth
        ? 'Создайте OAuth-клиент в Google Cloud. Укажите URI перенаправления http://localhost:17321/callback и настройте доступ к нужному API.'
        : 'Для зарегистрированного Client ID используйте http://localhost:17321/callback. Для публичного HTTPS-документа укажите в нём http://127.0.0.1:17321/callback, вставьте его адрес в поле Client ID и оставьте Client Secret пустым. Для автоматической регистрации оставьте оба поля пустыми.'),
        asFormLabel('OAuth Client ID', clientId), asFormLabel('OAuth Client Secret', secret)];
      if (optionalOAuth) {
        const details = el('details');
        details.append(el('summary', '', 'Свой OAuth Client ID'), ...fields);
        form.append(details);
      } else form.append(...fields);
    }
    const buttons = el('div', 'actions');
    if (entry?.help) buttons.append(action('Инструкция', () => void invoke('connectorHelp', entry.id).catch(onNotice)));
    const button = el('button', 'action primary', 'Подключить');
    button.type = 'submit';
    buttons.append(button);
    form.append(buttons);
    form.onsubmit = (event) => {
      event.preventDefault();
      const id = entry?.id ?? name.value.trim();
      const oauth = entry?.oauth || (optionalOAuth && (clientId.value.trim() || secret.value))
        ? { clientId: clientId.value.trim(), secret: secret.value } : undefined;
      secret.value = '';
      void operation(body, true, [button], () => invoke('connectPlugin', { id, custom: entry ? undefined : endpoint.value.trim(), oauth }), id);
    };
    body.append(form);
  }

  input.oninput = () => { expanded = ''; render(); };
  return { open() { if (!records) void load(); else render(); }, focus() { input.focus(); } };
}
