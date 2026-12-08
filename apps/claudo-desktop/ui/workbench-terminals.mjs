import { action, el } from './view.mjs';
import { maxWorkbenchTabs } from './workbench-policy.mjs';
import { tabStrip } from './workbench-tabs.mjs';

const rgb = (r, g, b) => ({ r, g, b });
const theme = { background: rgb(25, 25, 25), foreground: rgb(220, 220, 219), cursor: rgb(219, 128, 104) };

export function createWorkbenchTerminals(request) {
  const tabs = new Map();
  let project;
  let initialized = false;
  let nextLabel = 1;
  let selected;
  let view;
  let displayed;

  function renderTabs() {
    if (!view) return;
    view.strip.render([...tabs.values()].map(({ id, name, exited, failed }) => ({
      id, name, label: name + (exited ? ' · завершён' : failed ? ' · ошибка' : ''),
    })), selected, select, close);
  }

  function showSelected(moveFocus = false) {
    if (!view) return;
    const tab = tabs.get(selected);
    if (displayed !== tab || !view.stage.hasChildNodes()) {
      displayed?.surface?.setVisible(false);
      displayed = tab;
      view.stage.replaceChildren(tab?.frame ?? el('p', 'workbench-help muted', 'Откройте новую вкладку терминала.'));
    }
    if (tab?.ready && tab.surface) {
      tab.surface.setVisible(true);
      tab.surface.fit();
      if (moveFocus && !tab.exited) tab.surface.focus();
    } else if (moveFocus && tab && !tab.failed) tab.status.focus({ preventScroll: true });
    view.restart.disabled = !tab;
    renderTabs();
  }

  function select(id) {
    if (!tabs.has(id)) return;
    selected = id;
    showSelected(true);
  }

  function close(id, render = true) {
    const tab = tabs.get(id);
    if (!tab) return;
    const ordered = [...tabs.keys()];
    tabs.delete(id);
    tab.surface?.dispose();
    tab.frame.remove();
    if (tab.requested) void request('terminalClose', id).catch(() => {});
    if (selected === id) selected = tabs.has(ordered[ordered.indexOf(id) + 1])
      ? ordered[ordered.indexOf(id) + 1] : [...tabs.keys()].at(-1);
    if (render) showSelected(selected !== id && displayed === tab);
  }

  function receive(tab, event) {
    if (!tab.ready) {
      if (event.type === 'terminalExit') tab.earlyExit = event;
      else tab.earlyData = (tab.earlyData + event.data).slice(-256_000);
      return;
    }
    if (event.type === 'terminalExit') {
      tab.exited = true;
      tab.surface.write('\r\n[Процесс завершён: ' + event.exitCode + ']\r\n');
      renderTabs();
    } else tab.surface.write(event.data);
  }

  async function launch(tab, mount) {
    const tracked = () => tabs.get(tab.id) === tab;
    try {
      const { GhosttyTerminalSurface } = await import('./terminal.mjs');
      if (!tracked()) return;
      const surface = await GhosttyTerminalSurface.create(mount, {
        theme,
        labels: { input: 'Ввод терминала', scrollbar: 'Прокрутка терминала' },
        onData(data) {
          if (tracked() && tab.ready && !tab.exited) void request('terminalWrite', { token: tab.id, data }).catch(() => {});
        },
        onResize(columns, rows) {
          tab.size = { columns, rows };
          if (tracked() && tab.ready && !tab.exited) void request('terminalResize', { token: tab.id, columns, rows }).catch(() => {});
        },
      });
      if (!tracked()) { surface.dispose(); return; }
      tab.surface = surface;
      surface.setVisible(displayed === tab);
      tab.requested = true;
      const token = await request('terminalStart', { cwd: tab.cwd, token: tab.id, ...tab.size });
      if (!tracked()) { void request('terminalClose', tab.id).catch(() => {}); return; }
      if (token !== tab.id) throw new Error('Вкладка терминала не подтвердила запуск.');
      tab.ready = true;
      if (tab.earlyData) surface.write(tab.earlyData);
      tab.earlyData = '';
      if (tab.earlyExit) receive(tab, tab.earlyExit);
      tab.earlyExit = undefined;
      const takeFocus = displayed === tab && document.activeElement === tab.status && !tab.exited;
      tab.status.remove();
      mount.inert = false;
      if (displayed === tab && view) showSelected(takeFocus);
    } catch (error) {
      if (!tracked()) return;
      tab.failed = true;
      tab.surface?.dispose();
      mount.remove();
      tab.status.classList.add('workbench-error');
      tab.status.textContent = error.message || 'Не удалось запустить терминал.';
      renderTabs();
    }
  }

  function add(name) {
    if (!project || tabs.size >= maxWorkbenchTabs) return;
    const id = crypto.randomUUID();
    const frame = el('div', 'workbench-terminal-mount');
    const mount = el('div', 'workbench-terminal-surface');
    mount.inert = true;
    const status = el('p', 'workbench-help muted', 'Запускаю терминал…');
    status.setAttribute('role', 'status');
    status.tabIndex = -1;
    frame.append(status, mount);
    const tab = { id, name: name ?? 'Терминал ' + nextLabel++, cwd: project, frame, status, earlyData: '',
      size: { columns: 80, rows: 24 } };
    tabs.set(id, tab);
    select(id);
    void launch(tab, mount);
  }

  function hide() {
    displayed?.surface?.setVisible(false);
    displayed = undefined;
    view = undefined;
  }

  function reset(cwd) {
    if (project === cwd) return;
    hide();
    for (const id of tabs.keys()) close(id, false);
    project = cwd;
    initialized = false;
    nextLabel = 1;
  }

  return {
    hide, reset,
    show(target, cwd) {
      reset(cwd);
      const strip = tabStrip('Вкладки терминала', 'Новая вкладка терминала', () => add());
      const stage = el('div', 'workbench-terminal-stage');
      const restart = action('Перезапустить', () => {
        const tab = tabs.get(selected);
        if (!tab) return;
        const index = [...tabs.keys()].indexOf(tab.id);
        close(tab.id, false);
        add(tab.name);
        const replacement = tabs.get(selected);
        const ordered = [...tabs.values()].filter((item) => item !== replacement);
        ordered.splice(index, 0, replacement);
        tabs.clear();
        for (const item of ordered) tabs.set(item.id, item);
        renderTabs();
      });
      const toolbar = el('div', 'workbench-tools');
      toolbar.append(el('span', 'workbench-path', cwd), restart);
      target.append(strip.bar, toolbar, stage);
      view = { stage, strip, restart };
      if (!initialized) { initialized = true; add(); }
      else showSelected(true);
    },
    onEvent(event) {
      if (event.type !== 'terminalData' && event.type !== 'terminalExit') return;
      const tab = tabs.get(event.token);
      if (tab) receive(tab, event);
    },
  };
}
