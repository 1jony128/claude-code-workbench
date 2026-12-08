import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { BrowserWindow, WebContentsView } from 'electron';
import { htmlPreviewResponse, htmlPreviewScheme, previewAddress, previewRoute, resolveHtmlPreview, resolvePreviewPath } from './html-preview.mjs';
import { inspectMediaPreview, mediaPreviewResponse } from './media-preview.mjs';
import { previewType } from './ui/preview-kind.mjs';
import { workbenchShortcut } from './ui/workbench-keys.mjs';
import { maxWorkbenchTabs } from './ui/workbench-policy.mjs';

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
// Chromium's bundled PDF viewer. Only its own PDF view may request these internal resources.
const pdfViewerHost = 'mhjfbmdgcfjbbpaeojofohoefgiehjai';
const pdfExtension = (url) => url.protocol === 'chrome-extension:' && url.hostname === pdfViewerHost;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function terminalEnv() {
  const keys = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'USERPROFILE', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'PATHEXT'];
  return {
    ...Object.fromEntries(keys.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]])),
    PATH: [...(process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin']), process.env.PATH].filter(Boolean).join(delimiter),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  };
}

function validAddress(input) {
  if (typeof input !== 'string' || input.length > 4096) throw new Error('Укажите адрес сайта.');
  const value = input.trim();
  const address = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value :
    /^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:[/?#]|$)/i.test(value) ? 'http://' + value : 'https://' + value);
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password) throw new Error('Браузер поддерживает только HTTP и HTTPS.');
  return address.href;
}

export class WorkspaceNative {
  #browsers = new Map();
  #visibleBrowser;
  #browserVisibility = 0;
  #capturingBrowser = false;
  #browserPartition;
  #previewInit;
  #previewSink;
  #previewTokens = new Map();
  #previewReads = 0;
  #mediaStreams = 0;
  #terminals = new Map();
  constructor(assets, emit) { this.assets = assets; this.emit = emit; }

  terminalStart(cwd, { token, columns = 80, rows = 24 } = {}) {
    if (typeof token !== 'string' || !uuid.test(token) || this.#terminals.has(token)) throw new Error('Вкладка терминала уже существует или недоступна.');
    if (this.#terminals.size >= maxWorkbenchTabs) throw new Error('Закройте одну из вкладок терминала.');
    const library = require(join(this.assets, 'node-pty'));
    const shell = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' :
      /^\/(?:bin|usr\/bin)\/(?:zsh|bash|sh|fish)$/.test(process.env.SHELL || '') ? process.env.SHELL : '/bin/zsh';
    const terminal = library.spawn(shell, process.platform === 'win32' ? [] : ['-i'], {
      cwd, env: terminalEnv(), cols: Math.max(2, Math.min(400, Number(columns) | 0)),
      rows: Math.max(2, Math.min(200, Number(rows) | 0)), name: 'xterm-256color',
    });
    const active = { terminal, buffered: '', timer: null };
    this.#terminals.set(token, active);
    terminal.onData((data) => {
      if (this.#terminals.get(token) !== active) return;
      active.buffered = (active.buffered + data).slice(-256_000);
      active.timer ??= setTimeout(() => {
        active.timer = null;
        if (this.#terminals.get(token) !== active) return;
        this.emit({ type: 'terminalData', token, data: active.buffered });
        active.buffered = '';
      }, 16);
    });
    terminal.onExit(({ exitCode }) => {
      clearTimeout(active.timer);
      if (this.#terminals.get(token) !== active) return;
      if (active.buffered) this.emit({ type: 'terminalData', token, data: active.buffered });
      this.#terminals.delete(token);
      this.emit({ type: 'terminalExit', token, exitCode });
    });
    return token;
  }

  terminalWrite({ token, data } = {}) {
    if (typeof data !== 'string' || data.length > 64_000) return;
    this.#terminals.get(token)?.terminal.write(data);
  }

  terminalResize({ token, columns, rows } = {}) {
    if (!Number.isInteger(columns) || !Number.isInteger(rows) ||
        columns < 2 || columns > 400 || rows < 2 || rows > 200) return;
    this.#terminals.get(token)?.terminal.resize(columns, rows);
  }

  terminalClose(token) {
    const active = this.#terminals.get(token);
    if (!active) return;
    this.#terminals.delete(token);
    clearTimeout(active.timer);
    try { active.terminal.kill(); } catch { /* The process already exited. */ }
  }

  #browserStatus(tab) {
    const { view, id } = tab;
    const contents = view.webContents;
    if (this.#browsers.get(id) !== tab || contents.isDestroyed()) return;
    this.emit({ type: 'browserStatus', tab: id, url: contents.getURL(), title: contents.getTitle(),
      back: contents.navigationHistory.canGoBack(), forward: contents.navigationHistory.canGoForward(),
      loading: contents.isLoading(), previewScripts: tab.preview?.scripts });
  }

  #createBrowser(owner, id, preview) {
    if (!owner || !(owner instanceof BrowserWindow) || owner.isDestroyed()) throw new Error('Окно недоступно.');
    if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Вкладка браузера недоступна.');
    let tab = this.#browsers.get(id);
    if (tab && (preview || tab.preview)) throw new Error('Откройте ссылку в новой вкладке.');

    if (!tab) {
      if (this.#browsers.size >= maxWorkbenchTabs) throw new Error('Закройте одну из вкладок браузера.');
      const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
        webviewTag: false, plugins: preview?.kind === 'pdf', partition: preview ? 'claudo-workbench-local-preview' : 'claudo-workbench-browser' } });
      tab = { id, owner, view, preview, navigation: 0, viewport: 0 };
      this.#browsers.set(id, tab);
      const contents = view.webContents;
      if (preview) {
        this.#previewTokens.set(preview.token, tab);
        contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
        this.#previewInit ??= this.#initializePreview(contents.session);
      } else if (!this.#browserPartition) {
        this.#browserPartition = contents.session;
        contents.session.setPermissionRequestHandler((_sender, _permission, callback) => callback(false));
        contents.session.setPermissionCheckHandler(() => false);
        contents.session.on('will-download', (event) => event.preventDefault());
      }
      contents.on('before-input-event', (event, input) => {
        if (this.#visibleBrowser !== tab || !view.getVisible() || input.type !== 'keyDown' || input.isComposing ||
            input.alt || !(input.meta || input.control)) return;
        const pane = workbenchShortcut(input.code, input.shift);
        if (!pane) return;
        event.preventDefault();
        if (!input.isAutoRepeat) this.emit({ type: 'workbenchShortcut', pane });
      });
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      const navigation = (event) => {
        try {
          const target = new URL(event.url);
          if (preview) {
            const route = previewRoute(target.href);
            const selectedDocument = route?.token === preview.token && route.path === preview.document;
            const internalPdf = preview.kind === 'pdf' && !event.isMainFrame && (pdfExtension(target) || selectedDocument);
            if (!internalPdf && (!event.isMainFrame || !selectedDocument || (preview.kind !== 'html' && target.search))) event.preventDefault();
          } else if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) event.preventDefault();
        } catch { event.preventDefault(); }
      };
      contents.on('will-frame-navigate', navigation);
      contents.on('will-redirect', navigation);
      contents.on('did-start-navigation', (event) => {
        if (event.isMainFrame) tab.navigation++;
      });
      for (const name of ['did-start-loading', 'did-stop-loading', 'did-navigate-in-page', 'page-title-updated', 'did-navigate']) {
        contents.on(name, () => {
          if (name === 'did-start-loading' || name === 'did-navigate' || name === 'did-navigate-in-page') tab.navigation++;
          this.#browserStatus(tab);
        });
      }
      const fail = (message) => {
        if (this.#browsers.get(id) === tab) this.emit({ type: 'browserError', tab: id, message });
      };
      contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
        if (isMainFrame && code !== -3) fail('Страница не загрузилась.');
      });
      contents.on('render-process-gone', () => fail('Страница закрылась. Обновите её.'));
      contents.setAudioMuted(true);
      view.setVisible(false);
      owner.contentView.addChildView(view);
    }
    return tab;
  }

  async #initializePreview(partition) {
    partition.setPermissionRequestHandler((_sender, _permission, callback) => callback(false));
    partition.setPermissionCheckHandler(() => false);
    partition.on('will-download', (event) => event.preventDefault());
    partition.webRequest.onBeforeRequest((details, callback) => {
      const route = previewRoute(details.url);
      const tab = route && this.#previewTokens.get(route.token);
      const inline = details.url.startsWith('data:') && ['image', 'font'].includes(details.resourceType);
      const source = details.webContentsId && [...this.#previewTokens.values()].find((item) => item.view.webContents.id === details.webContentsId);
      let internalPdf = false;
      if (source?.preview.kind === 'pdf') {
        const url = new URL(details.url);
        internalPdf = details.resourceType !== 'mainFrame' &&
          (pdfExtension(url) || (url.protocol === 'chrome:' && url.hostname === 'resources'));
      }
      callback({ cancel: !inline && !internalPdf && (!tab || source !== tab) });
    });
    partition.protocol.handle(htmlPreviewScheme, async (request) => {
      const route = previewRoute(request.url);
      const tab = route && this.#previewTokens.get(route.token);
      if (!tab) return new Response(null, { status: 404 });
      if (this.#previewReads >= 16) return new Response(null, { status: 429 });
      this.#previewReads++;
      try {
        const response = tab.preview.kind === 'html'
          ? await htmlPreviewResponse(tab.preview, request.url, request.method)
          : await mediaPreviewResponse(tab.preview, request, {
            tabSignal: tab.preview.cancellation.signal,
            acquire: () => {
              if (this.#mediaStreams >= 16) return null;
              this.#mediaStreams++;
              return () => { this.#mediaStreams--; };
            },
            onReadFailure: () => {
              if (this.#browsers.get(tab.id) === tab) this.emit({
                type: 'browserError', tab: tab.id, message: 'Файл изменился или недоступен. Обновите предпросмотр.',
              });
            },
          });
        if (this.#previewTokens.get(route.token) === tab) return response;
        await response.body?.cancel().catch(() => {});
        return new Response(null, { status: 404 });
      } finally { this.#previewReads--; }
    });
    // Keep an owned loopback endpoint for Chromium's proxy fallback. It never forwards any bytes.
    const sink = this.#previewSink = createServer((socket) => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        sink.once('error', reject);
        sink.listen(0, '127.0.0.1', resolve);
      });
      sink.unref();
      await partition.setProxy({ mode: 'fixed_servers',
        proxyRules: 'socks5://127.0.0.1:' + sink.address().port, proxyBypassRules: '<-loopback>' });
    } catch (error) {
      if (sink.listening) sink.close();
      throw error;
    }
  }

  browserOpen(owner, { tab: id, url: input } = {}) {
    const address = validAddress(input);
    const tab = this.#createBrowser(owner, id);
    void tab.view.webContents.loadURL(address).catch(() => { /* did-fail-load reports navigation failures. */ });
  }

  async browserFilePreview(owner, id, root, path) {
    return this.#openPreviewView(owner, id, await this.#previewFile(root, path));
  }

  async #previewFile(root, path) {
    const document = await resolvePreviewPath(root, path);
    const type = previewType(document);
    if (!type || previewType(path)?.kind !== type.kind) throw new Error('Для этого файла нет предпросмотра в браузере.');
    if (type.kind === 'html') {
      await resolveHtmlPreview(root, document);
      return { root, document, ...type, scripts: false };
    }
    const revision = await inspectMediaPreview(root, document, type.kind);
    return { root, document, ...type, revision };
  }

  async #openPreviewView(owner, id, options) {
    const preview = { ...options, token: randomUUID(), cancellation: new AbortController() };
    const tab = this.#createBrowser(owner, id, preview);
    try { await this.#previewInit; }
    catch {
      if (this.#browsers.get(id) === tab) this.browserClose(id);
      throw new Error('Не удалось изолировать предпросмотр.');
    }
    if (this.#browsers.get(id) !== tab) return;
    void tab.view.webContents.loadURL(previewAddress(preview.token, preview.document)).catch(() => {});
  }

  #hideBrowser() {
    const tab = this.#visibleBrowser;
    this.#visibleBrowser = undefined;
    if (!tab) return;
    this.#browserVisibility++;
    if (tab.view.webContents.isDestroyed()) return;
    const focused = tab.view.webContents.isFocused();
    tab.view.webContents.setAudioMuted(true);
    tab.view.setVisible(false);
    if (focused && !tab.owner.isDestroyed()) tab.owner.webContents.focus();
  }

  browserBounds(payload) {
    const tab = this.#browsers.get(payload?.tab);
    const bounds = payload?.bounds;
    if (!tab || tab.owner.isDestroyed() || tab.view.webContents.isDestroyed() ||
        !bounds || !['x', 'y', 'width', 'height'].every((key) => Number.isFinite(bounds[key]))) {
      this.#hideBrowser();
      return;
    }
    const { owner, view } = tab;
    const { width: availableWidth, height: availableHeight } = owner.getContentBounds();
    const zoom = owner.webContents.getZoomFactor();
    const x = Math.max(0, Math.round(bounds.x * zoom));
    const y = Math.max(0, Math.round(bounds.y * zoom));
    const width = Math.min(availableWidth - x, Math.round(bounds.width * zoom));
    const height = Math.min(availableHeight - y, Math.round(bounds.height * zoom));
    if (width <= 0 || height <= 0) { this.#hideBrowser(); return; }
    const boundsBefore = view.getBounds();
    if (boundsBefore.width !== width || boundsBefore.height !== height) tab.viewport++;
    view.setBounds({ x, y, width, height });
    if (this.#visibleBrowser === tab) return;
    this.#hideBrowser();
    this.#visibleBrowser = tab;
    view.webContents.setAudioMuted(false);
    view.setVisible(true);
  }

  async captureBrowser(owner, id, root) {
    const tab = this.#browsers.get(id);
    const contents = tab?.view.webContents;
    const visible = () => tab && this.#browsers.get(id) === tab && this.#visibleBrowser === tab &&
      tab.owner === owner && !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized() &&
      !contents.isDestroyed() && tab.view.getVisible();
    if (!visible()) throw new Error('Откройте видимую вкладку браузера.');
    if (tab.preview && tab.preview.root !== root) throw new Error('Файл предпросмотра относится к другому проекту.');
    if (this.#capturingBrowser) throw new Error('Дождитесь предыдущего снимка.');
    if (contents.isLoading() || !contents.getURL() || contents.getURL() === 'about:blank') throw new Error('Дождитесь загрузки страницы.');
    const { width, height } = tab.view.getBounds();
    if (width <= 0 || height <= 0 || width * height > 8_000_000) throw new Error('Измените размер окна перед снятием страницы.');
    const url = contents.getURL();
    const navigation = tab.navigation;
    const viewport = tab.viewport;
    const visibility = this.#browserVisibility;
    this.#capturingBrowser = true;
    try {
      const image = await contents.capturePage(undefined, { stayHidden: true }).catch(() => {
        throw new Error('Не удалось снять страницу.');
      });
      if (!visible() || this.#browserVisibility !== visibility || tab.navigation !== navigation || contents.getURL() !== url || contents.isLoading()) {
        throw new Error('Вкладка изменилась во время съёмки. Сделайте снимок ещё раз.');
      }
      if (tab.viewport !== viewport) throw new Error('Размер вкладки изменился. Сделайте снимок ещё раз.');
      if (image.isEmpty()) throw new Error('Не удалось снять страницу.');
      return image;
    } finally { this.#capturingBrowser = false; }
  }

  async browserAction({ tab, action } = {}) {
    const active = this.#browsers.get(tab);
    const contents = active?.view.webContents;
    if (!contents || contents.isDestroyed()) return;
    if (active.preview?.kind === 'html' && ['enablePreviewScripts', 'disablePreviewScripts'].includes(action)) {
      const scripts = action === 'enablePreviewScripts';
      if (scripts === active.preview.scripts) return;
      const options = { ...active.preview, scripts };
      // Stop the old renderer before applying the new policy, even if the next load is aborted.
      this.browserClose(tab);
      return this.#openPreviewView(active.owner, tab, options);
    }
    if (action === 'reload' && active.preview && active.preview.kind !== 'html') {
      const updated = await this.#previewFile(active.preview.root, active.preview.document);
      if (this.#browsers.get(tab) !== active) return;
      this.browserClose(tab);
      return this.#openPreviewView(active.owner, tab, updated);
    }
    if (action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    if (action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    if (action === 'reload') contents.reload();
    if (action === 'stop') contents.stop();
  }

  browserClose(id) {
    const tab = this.#browsers.get(id);
    if (!tab) return;
    this.#browsers.delete(id);
    if (tab.preview) {
      this.#previewTokens.delete(tab.preview.token);
      tab.preview.cancellation.abort();
    }
    if (this.#visibleBrowser === tab) this.#hideBrowser();
    if (!tab.owner.isDestroyed()) tab.owner.contentView.removeChildView(tab.view);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false });
  }

  closePreviewNetwork() {
    if (this.#previewSink?.listening) this.#previewSink.close();
  }

  dispose() {
    for (const token of this.#terminals.keys()) this.terminalClose(token);
    for (const tab of this.#browsers.keys()) this.browserClose(tab);
  }
}

async function runSimulator(args, options = {}) {
  if (process.platform !== 'darwin') throw new Error('Симулятор iOS доступен на macOS.');
  try {
    return await exec('/usr/bin/xcrun', ['simctl', ...args], { timeout: 20_000, maxBuffer: 20 * 1024 ** 2, ...options });
  } catch { throw new Error('Xcode Simulator не ответил. Проверьте установленные среды iOS.'); }
}

export async function simulatorDevices() {
  const { stdout } = await runSimulator(['list', 'devices', 'available', '--json']);
  const { devices } = JSON.parse(stdout);
  return Object.entries(devices).filter(([runtime]) => runtime.includes('.iOS-')).flatMap(([runtime, entries]) => (
    entries.filter((entry) => uuid.test(entry.udid)).map(({ udid, name, state }) => (
      { id: udid, name, booted: state === 'Booted', state, runtime: runtime.split('.iOS-')[1].replaceAll('-', '.') }
    ))
  )).slice(0, 120);
}

export async function simulatorOptions() {
  const { stdout } = await runSimulator(['list', '--json']);
  const { runtimes, devicetypes } = JSON.parse(stdout);
  return {
    runtimes: (Array.isArray(runtimes) ? runtimes : []).filter((item) => item.isAvailable && item.identifier.includes('.iOS-'))
      .map(({ identifier, name }) => ({ id: identifier, name })).reverse(),
    types: (Array.isArray(devicetypes) ? devicetypes : []).filter((item) => item.productFamily === 'iPhone')
      .map(({ identifier, name }) => ({ id: identifier, name })).slice(0, 30),
  };
}

export async function simulatorCreate({ name, type, runtime } = {}) {
  const label = typeof name === 'string' ? name.trim() : '';
  if (!label || label.startsWith('-') || label.length > 60 || /[\u0000-\u001f]/u.test(label)) throw new Error('Укажите имя симулятора.');
  const options = await simulatorOptions();
  if (!options.types.some((entry) => entry.id === type) || !options.runtimes.some((entry) => entry.id === runtime)) {
    throw new Error('Выберите установленную среду iOS и подходящее устройство.');
  }
  const { stdout } = await runSimulator(['create', label, type, runtime]);
  const id = stdout.trim();
  if (!uuid.test(id)) throw new Error('Симулятор не подтвердил создание устройства.');
  return id;
}

export async function simulatorBoot(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Выберите симулятор.');
  const device = (await simulatorDevices()).find((item) => item.id === id);
  if (!device) throw new Error('Симулятор больше недоступен.');
  if (device.state === 'Shutdown') await runSimulator(['boot', id]);
}

export async function simulatorShutdown(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Выберите симулятор.');
  const device = (await simulatorDevices()).find((item) => item.id === id);
  if (device?.booted) await runSimulator(['shutdown', id]);
}

export async function simulatorCapture(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Выберите симулятор.');
  const folder = await mkdtemp(join(tmpdir(), 'claudo-simulator-'));
  try {
    const path = join(folder, 'display.png');
    // Some Xcode versions treat "-" as a filename even though help describes stdout.
    await runSimulator(['io', id, 'screenshot', '--type=png', path], { timeout: 5000 });
    if ((await stat(path)).size > 12 * 1024 ** 2) throw new Error('Изображение симулятора слишком большое.');
    const png = await readFile(path);
    if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Не удалось получить изображение симулятора.');
    return 'data:image/png;base64,' + png.toString('base64');
  } finally { await rm(folder, { recursive: true, force: true }); }
}

export async function simulatorOpen() {
  await exec('/usr/bin/open', ['-a', 'Simulator'], { timeout: 5000 });
}
