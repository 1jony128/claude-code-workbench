import { previewType } from './preview-kind.mjs';
import { action, el } from './view.mjs';
import { maxWorkbenchTabs } from './workbench-policy.mjs';
import { tabStrip } from './workbench-tabs.mjs';

export function createWorkbenchBrowser(request) {
  const tabs = new Map();
  let selected;
  let view;
  let modal = false;
  let initialized = false;

  function sync() {
    let payload = null;
    if (!modal && view?.viewport.isConnected && tabs.has(selected) && view.viewport.getClientRects().length) {
      const { x, y, width, height } = view.viewport.getBoundingClientRect();
      payload = { tab: selected, bounds: { x, y, width, height } };
    }
    void request('browserBounds', payload).catch(() => {});
  }

  function renderTabs() {
    view?.strip.render([...tabs.values()].map(({ id, status, preview }) => ({
      id, label: (preview?.kind === 'html' || !preview ? status.title : '') ||
        preview?.path.split('/').at(-1) || status.url || 'Новая вкладка',
    })), selected, select, close);
  }

  function render() {
    if (!view) return;
    const tab = tabs.get(selected);
    const status = tab?.status ?? {};
    view.back.disabled = !status.back;
    view.forward.disabled = !status.forward;
    view.reload.disabled = !status.url && !status.loading;
    view.reload.ariaLabel = status.loading ? 'Остановить загрузку' : 'Обновить страницу';
    if (view.capture) {
      view.capture.disabled = !status.url || Boolean(status.loading) || Boolean(tab?.capturing);
      view.capture.textContent = tab?.capturing ? 'Снимаю…' : 'Снимок в чат';
    }
    view.input.disabled = !tab;
    view.input.readOnly = Boolean(tab?.preview);
    view.go.disabled = !tab || Boolean(tab.preview);
    view.preview.hidden = tab?.preview?.kind !== 'html';
    view.scriptButton.disabled = !status.url || Boolean(status.loading);
    const scripts = status.previewScripts === true;
    view.scriptButton.textContent = scripts ? 'Выключить JavaScript' : 'Включить JavaScript';
    view.scriptStatus.textContent = scripts ? 'Скрипты включены для этой вкладки. Сеть заблокирована.' : 'Скрипты выключены. Сеть заблокирована.';
    const value = tab?.preview?.path ?? tab?.draft ?? tab?.address ?? '';
    if (view.input.value !== value) view.input.value = value;
    view.error.hidden = !tab?.error;
    if (view.error.textContent !== (tab?.error ?? '')) view.error.textContent = tab?.error ?? '';
    view.empty.hidden = Boolean(status.url || status.loading || tab?.error);
    view.empty.textContent = tab ? 'Откройте сайт или локальный адрес проекта.' : 'Откройте новую вкладку браузера.';
  }

  function select(id, focus = false) {
    if (!tabs.has(id)) return;
    selected = id;
    renderTabs();
    render();
    sync();
    if (focus) view?.input.focus();
  }

  function add(focus = true) {
    if (tabs.size >= maxWorkbenchTabs) return;
    const id = crypto.randomUUID();
    tabs.set(id, { id, status: {}, revision: 0 });
    select(id, focus);
    return id;
  }

  function close(id) {
    const ordered = [...tabs.keys()];
    if (!tabs.delete(id)) return;
    void request('browserClose', id).catch(() => {});
    if (id === selected) {
      selected = ordered[ordered.indexOf(id) + 1] ?? [...tabs.keys()].at(-1);
      render();
      sync();
    }
    renderTabs();
  }

  async function navigate(url) {
    const tab = tabs.get(selected);
    if (!tab || tab.preview || !url) return;
    const revision = ++tab.revision;
    tab.address = url;
    tab.draft = undefined;
    tab.error = '';
    render();
    try {
      await request('browserOpen', { tab: tab.id, url });
      if (tabs.get(tab.id) !== tab) { void request('browserClose', tab.id).catch(() => {}); return; }
      if (tab.revision !== revision) return;
      if (selected === tab.id) { render(); sync(); }
    } catch (error) {
      if (tabs.get(tab.id) !== tab || tab.revision !== revision) return;
      tab.error = error.message || 'Не удалось открыть страницу.';
      if (selected === tab.id) render();
    }
  }

  function control(method) {
    const tab = tabs.get(selected);
    if (!tab) return;
    tab.draft = undefined;
    tab.address = tab.status.url ?? tab.address;
    tab.error = '';
    render();
    void request('browserAction', { tab: tab.id, action: method }).then(() => {
      if (tab.preview && tabs.get(tab.id) === tab && selected === tab.id) sync();
    }).catch((error) => {
      if (tabs.get(tab.id) !== tab) return;
      tab.error = error.message || 'Не удалось открыть страницу.';
      if (selected === tab.id) render();
    });
  }

  function newContentTab() {
    const current = tabs.get(selected);
    if (current && !current.preview && !current.address && !current.draft && !current.status.url && !current.status.loading) return current;
    return tabs.get(add(false));
  }

  async function loadFilePreview(tab, { cwd, path, id }) {
    try {
      await request('browserFilePreview', { tab: tab.id, cwd, path, id });
      if (tabs.get(tab.id) !== tab) { void request('browserClose', tab.id).catch(() => {}); return; }
      if (selected === tab.id) { render(); sync(); }
    } catch (error) {
      if (tabs.get(tab.id) !== tab) return;
      tab.error = error.message || 'Не удалось открыть файл предпросмотра.';
      if (selected === tab.id) render();
    }
  }

  return {
    openAddress(address) {
      if (!newContentTab()) return false;
      void navigate(address);
      return true;
    },
    openFilePreview(cwd, path, id) {
      const tab = newContentTab();
      if (!tab) return false;
      tab.preview = { path, kind: previewType(path)?.kind };
      renderTabs();
      render();
      void loadFilePreview(tab, { cwd, path, id });
      return true;
    },
    show(target, { showProjectPreview, captureScreenshot } = {}) {
      target.classList.add('workbench-browser');
      const strip = tabStrip('Вкладки браузера', 'Новая вкладка браузера', () => add());
      const toolbar = el('form', 'workbench-tools');
      const back = action('‹', () => control('back'));
      back.ariaLabel = 'Назад';
      const forward = action('›', () => control('forward'));
      forward.ariaLabel = 'Вперёд';
      const reload = action('⟳', () => control(tabs.get(selected)?.status.loading ? 'stop' : 'reload'));
      const input = el('input', 'field workbench-address');
      input.placeholder = 'Введите адрес сайта';
      input.ariaLabel = 'Адрес сайта';
      input.oninput = () => { const tab = tabs.get(selected); if (tab) tab.draft = input.value; };
      const go = el('button', 'action', 'Открыть');
      go.type = 'submit';
      toolbar.onsubmit = (event) => {
        event.preventDefault();
        void navigate(input.value.trim());
      };
      toolbar.append(back, forward, reload, input, go);
      const error = el('p', 'workbench-error');
      error.setAttribute('role', 'status');
      const viewport = el('div', 'workbench-browser-viewport');
      const empty = el('p', 'workbench-help muted');
      viewport.append(empty);
      target.append(strip.bar, toolbar);
      let capture;
      if (showProjectPreview || captureScreenshot) {
        const tools = el('div', 'workbench-tools workbench-browser-actions');
        if (showProjectPreview) tools.append(action('Предпросмотр проекта', showProjectPreview));
        if (captureScreenshot) {
          capture = action('Снимок в чат', async () => {
            const tab = tabs.get(selected);
            if (!tab || tab.capturing) return;
            tab.capturing = true;
            render();
            try { await captureScreenshot(tab.id); }
            finally {
              tab.capturing = false;
              if (tabs.get(tab.id) === tab && selected === tab.id) render();
            }
          });
          capture.title = 'Добавить снимок видимой части страницы в черновик, не отправляя его';
          tools.append(capture);
        }
        target.append(tools);
      }
      const preview = el('div', 'workbench-tools workbench-html-preview');
      const scriptStatus = el('span', 'muted');
      const scriptButton = action('', () => control(tabs.get(selected)?.status.previewScripts ? 'disablePreviewScripts' : 'enablePreviewScripts'));
      preview.append(scriptStatus, scriptButton);
      target.append(preview, error, viewport);
      const observer = new ResizeObserver(sync);
      observer.observe(viewport);
      view = { strip, viewport, observer, back, forward, reload, input, go, error, empty, preview, scriptStatus, scriptButton, capture };
      if (!initialized) { initialized = true; add(false); }
      else { renderTabs(); render(); sync(); }
    },
    hide() {
      view?.observer.disconnect();
      view = undefined;
      sync();
    },
    setModal(value) { modal = value; sync(); },
    resize() { if (view) sync(); },
    onEvent(event) {
      if (event.type !== 'browserStatus' && event.type !== 'browserError') return;
      const tab = tabs.get(event.tab);
      if (!tab) return;
      if (event.type === 'browserError') tab.error = event.message;
      else {
        const labelChanged = tab.status.title !== event.title || (!event.title && tab.status.url !== event.url);
        if (event.loading && !tab.status.loading) tab.error = '';
        if (!tab.preview && event.url && (event.url !== tab.status.url || !event.loading)) tab.address = event.url;
        tab.status = event;
        if (labelChanged) renderTabs();
      }
      if (selected === tab.id) render();
    },
  };
}
