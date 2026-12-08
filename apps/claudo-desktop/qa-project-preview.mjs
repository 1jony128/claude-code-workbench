import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, reservePort, wait } from '../../scripts/perf/cdp.mjs';

if (process.platform !== 'darwin') throw new Error('Run this check on macOS.');
const packaged = process.argv[2];
const detected = process.env.QA_PREVIEW_DETECTED === '1';
const manager = process.env.QA_PREVIEW_MANAGER || 'npm';
assert.ok(['npm', 'bun'].includes(manager));
const binary = packaged || fileURLToPath(new URL('../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-project-preview-qa-')));
const cwd = join(root, 'project');
const profile = join(root, 'profile');
const consent = join(root, 'preview-consent.txt');
const opened = join(root, 'server-opened.txt');
const holdCapture = join(root, 'hold-capture');
const captureReady = join(root, 'capture-ready');
const resumeCapture = join(root, 'resume-capture');
const releasedCapture = join(root, 'released-capture');
const latestCapture = join(root, 'latest-capture');
const holdNativeCapture = join(root, 'hold-native-capture');
const nativeCaptureReady = join(root, 'native-capture-ready');
const resumeNativeCapture = join(root, 'resume-native-capture');
const existing = createServer((request, reply) => {
  const title = request.url === '/replacement' ? 'Replacement preview fixture' : 'Already running fixture';
  reply.end('<title>' + title + '</title><style>html { background: rgb(17, 89, 143); }</style>');
});
const appModule = new URL('./main.mjs', import.meta.url).href;
let child, closed, cdp;
async function until(check, label, timeout = 10000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await wait(60);
  } while (Date.now() < end);
  throw new Error(label);
}

try {
  existing.listen(0, '127.0.0.1');
  await once(existing, 'listening');
  const boundAddress = 'http://127.0.0.1:' + existing.address().port;
  const port = await reservePort();
  await mkdir(detected ? cwd : join(cwd, '.claude'), { recursive: true });
  await mkdir(profile);
  const chat = { id: randomUUID(), title: 'Disposable preview chat', cwd, model: 'claude-sonnet-5-5',
    mode: 'manual', effort: 'medium', directories: [], resumable: false, updated: Date.now() };
  if (process.env.QA_PREVIEW_SSH === '1') Object.assign(chat, {
    provider: 'ssh', sshAlias: 'fixture-only', sshHostId: '4'.repeat(64), sshMode: 'plan',
  });
  const otherChat = { ...chat, id: randomUUID(), title: 'Separate preview chat', updated: chat.updated - 1000 };
  await writeFile(join(profile, 'sessions.json'), JSON.stringify({ sessions: [chat, otherChat], cwd }));
  const config = { version: '0.0.1', configurations: [
    { name: 'Already running fixture', url: boundAddress },
    { name: 'Local project fixture', program: 'fixture.mjs', cwd: '.', port, autoPort: false },
  ] };
  if (detected) {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({
      name: 'disposable-vite', ...(manager === 'bun' ? { packageManager: 'bun@1.2.0' } : {}),
      scripts: { predev: 'node -e "0"', dev: 'vite --port ' + port, postdev: 'node -e "0"' }, devDependencies: { vite: '*' },
    }));
    await writeFile(join(cwd, 'index.html'), '<title>Detected Vite fixture</title><p>Started</p>');
    await mkdir(join(cwd, 'node_modules', '.bin'), { recursive: true });
    const vite = await realpath(fileURLToPath(new URL('../../node_modules/.bin/vite', import.meta.url)));
    await symlink(vite, join(cwd, 'node_modules', '.bin', 'vite'));
  } else {
    await writeFile(join(cwd, '.claude', 'launch.json'), '// Disposable fixture\n' + JSON.stringify(config));
  }
  await writeFile(join(cwd, 'fixture.mjs'), `
    import { createServer } from 'node:http';
    import { writeFile } from 'node:fs/promises';
    createServer((_request, reply) => reply.end('<title>Started project fixture</title><p>Started</p>'))
      .listen(Number(process.env.PORT), '127.0.0.1', () => void writeFile(${JSON.stringify(opened)}, String(process.pid)));
  `);
  if (!packaged) {
    if (!detected) await writeFile(join(profile, 'provider.key'), 'invalid synthetic credential file');
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', main: 'entry.mjs' }));
    await writeFile(join(root, 'entry.mjs'), `
      import {app,dialog,ipcMain,safeStorage} from 'electron';
      import {access, appendFile, readFile, writeFile} from 'node:fs/promises';
      import {setTimeout} from 'node:timers/promises';
      const has = (path) => access(path).then(() => true, () => false);
      app.on('web-contents-created', (_event, contents) => {
        const capture = contents.capturePage.bind(contents);
        contents.capturePage = async (...args) => {
          const image = await capture(...args);
          if (await has(${JSON.stringify(holdNativeCapture)})) {
            await writeFile(${JSON.stringify(nativeCaptureReady)}, '');
            while (!await has(${JSON.stringify(resumeNativeCapture)})) await setTimeout(30);
          }
          return image;
        };
      });
      const handle = ipcMain.handle.bind(ipcMain);
      ipcMain.handle = (channel, handler) => handle(channel, async (event, method, payload) => {
        const reply = await handler(event, method, payload);
        if (channel !== 'claudo:request') return reply;
        if (method === 'captureBrowserImage' && reply.value?.id) {
          await writeFile(${JSON.stringify(latestCapture)}, JSON.stringify(payload));
          if (await has(${JSON.stringify(holdCapture)})) {
            await writeFile(${JSON.stringify(captureReady)}, reply.value.id);
            while (!await has(${JSON.stringify(resumeCapture)})) await setTimeout(30);
          }
        }
        if (method === 'releaseAttachments' && await has(${JSON.stringify(captureReady)})) {
          const id = await readFile(${JSON.stringify(captureReady)}, 'utf8');
          if (payload.includes(id)) await writeFile(${JSON.stringify(releasedCapture)}, id);
        }
        return reply;
      });
      safeStorage.decryptString=()=>{throw new Error('Unavailable synthetic key storage');};
      const original=dialog.showMessageBox.bind(dialog);
      let count=0;
      dialog.showMessageBox=async (...args)=>{
        const options=args.at(-1);
        if (options?.message !== 'Запустить сервер предпросмотра на этом Маке?') return original(...args);
        await appendFile(${JSON.stringify(consent)}, options.detail+'\\n');
        return {response: count++ ? 1 : 0};
      };
      await import(${JSON.stringify(appModule)});
    `);
  }

  const debug = await reservePort();
  child = spawn(binary, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + debug, ...(packaged ? [] : [root])],
    { env: { ...process.env, CODE_WORKBENCH_PROFILE: profile, CLAUDO_API_KEY: '' }, stdio: 'ignore' });
  closed = once(child, 'close');
  void closed.catch(() => {});
  const targets = async () => {
    const response = await fetch('http://127.0.0.1:' + debug + '/json/list', { signal: AbortSignal.timeout(1000) }).catch(() => null);
    return response?.ok ? response.json() : [];
  };
  const page = await until(async () => (await targets()).find((target) => target.url === 'claudo-desktop://app/'), 'Preview QA app did not open');
  cdp = new CdpClient(page.webSocketDebuggerUrl);
  await cdp.connect();
  const read = async (expression) => {
    const response = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result?.value;
  };
  const q = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const inspectButton = (selector, label) =>
    `[...document.querySelectorAll(${JSON.stringify(selector)})].find((item) => item.textContent.trim()===${JSON.stringify(label)} && !item.disabled && item.getClientRects().length)`;
  async function press(selector, label) {
    const target = inspectButton(selector, label);
    await until(() => read('!!(' + target + ')'), 'Missing button: ' + label);
    await read(target + '.click()');
  }
  await until(() => read('!!' + q('.session-row')), 'Chat fixture did not appear');
  const selectChat = (title) => read(`[...document.querySelectorAll('.session-row')].find((item) => item.textContent.trim()===${JSON.stringify(title)}).click()`);
  await selectChat(chat.title);
  for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', {
    type, code: 'KeyB', key: 'B', windowsVirtualKeyCode: 66, modifiers: 12,
  });
  const preview = () => press('.workbench-browser button', 'Предпросмотр проекта');
  await preview();
  const atPage = (title) => until(async () => (await targets()).some((target) => target.title === title), 'Browser did not open ' + title);
  if (detected) {
    const launchFile = join(cwd, '.claude', 'launch.json');
    await until(() => read(q('#dialog-body') + '?.textContent.includes("Обнаружен скрипт запуска")'), 'Missing detected project row');
    assert.equal(await readFile(launchFile, 'utf8').catch(() => ''), '', 'Discovery must not modify the project');
    if (!packaged) {
      await press('#dialog-body button', 'Запустить и открыть');
      await until(() => read(q('#dialog-body') + '?.textContent.includes("Запуск отменён.")'), 'Refusal was not reported');
      await press('#dialog-body button', 'Запустить и открыть');
      await atPage('Detected Vite fixture');
      const confirmation = await readFile(consent, 'utf8');
      assert.match(confirmation, /predev: /);
      assert.match(confirmation, /postdev: /);
      await preview();
      await press('#dialog-body button', 'Остановить');
      await until(() => read('!!(' + inspectButton('#dialog-body button', 'Запустить и открыть') + ')'),
        'Detected server did not stop');
    }
    await press('#dialog-body button', 'Сохранить launch.json');
    const saved = await until(async () => JSON.parse(await readFile(launchFile, 'utf8').catch(() => 'null')), 'Launch file was not saved');
    assert.deepEqual(saved.configurations[0], {
      name: 'Vite · dev', runtimeExecutable: manager,
      runtimeArgs: ['run', 'dev', ...(manager === 'npm' ? ['--'] : []), '--host', '127.0.0.1', '--strictPort'],
      port, autoPort: false,
    });
    console.log('PASS: Electron discovers a real Vite project, saves only on request, and retains the standard launch format.');
  } else {
    await press('#dialog-body button', 'Открыть');
    await atPage('Already running fixture');
    await press('.workbench-browser button', 'Снимок в чат');
    await until(() => read(q('#attachments img') + '?.src.startsWith("data:image/png")'), 'Browser screenshot did not reach the draft');
    assert.equal(await read(q('#prompt') + '.value'), '');
    assert.equal(await read(q('#records') + '.children.length'), 0, 'Taking a screenshot must not send anything');
    const pixel = await read(`(async () => {
      const image = document.querySelector('#attachments img');
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    })()`);
    assert.ok(pixel.every((value, index) => Math.abs(value - [17, 89, 143, 255][index]) <= 3),
      'The screenshot must be a capture of the guest viewport, not of the chat: ' + pixel.join(','));
    const fixtureImage = await read(q('#attachments img') + '.src');
    await read(q('#attachments button') + '.click()');
    console.log('PASS: Browser captures the visible page into the current draft without submitting a message.');
    if (!packaged) {
      await writeFile(holdCapture, '');
      await press('.workbench-browser button', 'Снимок в чат');
      const capturedId = await until(() => readFile(captureReady, 'utf8').catch(() => ''), 'The delayed screenshot did not complete in main');
      await selectChat(otherChat.title);
      await until(() => read(q('#session-title') + '?.textContent.includes("Separate preview chat")'), 'The second chat did not open');
      await writeFile(resumeCapture, '');
      assert.equal(await until(() => readFile(releasedCapture, 'utf8').catch(() => ''), 'Stale screenshot descriptor was not released'), capturedId);
      assert.equal(await read(q('#attachments') + '.children.length'), 0, 'A screenshot crossed into a different draft');
      await selectChat(chat.title);
      for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', {
        type, code: 'KeyF', key: 'F', windowsVirtualKeyCode: 70, modifiers: 12,
      });
      await until(() => read('!!' + q('[data-pane="files"]')), 'The Browser did not become hidden');
      const payload = JSON.parse(await readFile(latestCapture, 'utf8'));
      const hidden = await read('claudo.captureBrowserImage(' + JSON.stringify(payload) + ')');
      assert.match(hidden.error, /видимую вкладку/);
      assert.equal(await read(q('#attachments') + '.children.length'), 0);
      for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', {
        type, code: 'KeyB', key: 'B', windowsVirtualKeyCode: 66, modifiers: 12,
      });
      console.log('PASS: a delayed capture is discarded after changing chats; a hidden view cannot be captured.');
      await writeFile(holdNativeCapture, '');
      await press('.workbench-browser button', 'Снимок в чат');
      await until(() => readFile(nativeCaptureReady, 'utf8').then(() => true, () => false), 'Native capture did not reach its barrier');
      await read(q('.workbench-address') + '.value=' + JSON.stringify(boundAddress + '/replacement'));
      await read(q('.workbench-browser form') + '.requestSubmit()');
      await atPage('Replacement preview fixture');
      await writeFile(resumeNativeCapture, '');
      await until(() => read(q('#notice') + '?.textContent.includes("Вкладка изменилась во время съёмки")'), 'A changed navigation was not rejected by main');
      assert.equal(await read(q('#attachments') + '.children.length'), 0);
      console.log('PASS: navigation during capture never attaches stale pixels.');

      if (process.env.QA_CAPTURE_RESET !== '1') {
        await read(q('[aria-label="Новая вкладка браузера"]') + '.click()');
        await read(q('.workbench-address') + '.value=' + JSON.stringify(boundAddress));
        await read(q('.workbench-browser form') + '.requestSubmit()');
        await atPage('Already running fixture');
        const chooseTab = (title) => read(`[...document.querySelectorAll('.workbench-browser [data-tab-action="select"]')].find((item)=>item.textContent.trim()===${JSON.stringify(title)}).click()`);
        await chooseTab('Replacement preview fixture');
        await read(q('#notice') + '.textContent=""');
        await unlink(nativeCaptureReady);
        await unlink(resumeNativeCapture);
        await press('.workbench-browser button', 'Снимок в чат');
        await until(() => readFile(nativeCaptureReady, 'utf8').then(() => true, () => false), 'Second native capture missed its barrier');
        await chooseTab('Already running fixture');
        await chooseTab('Replacement preview fixture');
        await writeFile(resumeNativeCapture, '');
        await until(() => read(q('#notice') + '?.textContent.includes("Вкладка изменилась во время съёмки")'), 'A→B→A should cancel the pending capture');
        assert.equal(await read(q('#attachments') + '.children.length'), 0);
        console.log('PASS: temporarily hiding a view cancels its pending capture.');
      }


      await preview();
      await press('#dialog-body button', 'Запустить и открыть');
      await until(() => read(q('#dialog-body') + '?.textContent.includes("Запуск отменён.")'), 'Refusal was not reported');
      assert.equal(await readFile(opened, 'utf8').catch(() => ''), '');
      await press('#dialog-body button', 'Запустить и открыть');
      await atPage('Started project fixture');
      assert.match(await readFile(consent, 'utf8'), /аргументы скрыты: хранилище ключей недоступно/);
      assert.match(await readFile(consent, 'utf8'), /вне песочницы чата/);
      const pid = Number(await readFile(opened, 'utf8'));
      assert.ok(pid > 0);
      await preview();
      await press('#dialog-body button', 'Остановить');
      await until(() => read('!!(' + inspectButton('#dialog-body button', 'Запустить и открыть') + ')'),
        'Closed process did not return to a launchable state');
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      console.log('PASS: declining does not launch; approval opens the configured project; Stop terminates the owned server.');
      const imageSource = JSON.stringify(fixtureImage);
      const gathered = await read(`(async () => {
        const data = Uint8Array.from(atob(${imageSource}.split(',')[1]), (value) => value.charCodeAt(0)).buffer;
        for (let index = 0; index < 64; index++) {
          const result = await claudo.pasteImage({ data, type: 'image/png' });
          if (result.error) return result.error;
        }
        return true;
      })()`);
      assert.equal(gathered, true, 'The fixture could not fill the unowned attachment budget');
      await read('window.qaOldRenderer = true');
      await cdp.send('Page.reload');
      await until(() => read('!window.qaOldRenderer && !!' + q('.session-row')).catch(() => false), 'Renderer did not reopen');
      const afterReload = await read(`(async () => claudo.pasteImage({
        data: Uint8Array.from(atob(${imageSource}.split(',')[1]), (value) => value.charCodeAt(0)).buffer, type: 'image/png',
      }))()`);
      assert.ok(afterReload.value?.id, 'Reload leaked attachments: ' + afterReload.error);
      console.log('PASS: a new renderer does not inherit orphaned draft attachments.');
    }
    console.log('PASS: Browser opens a configured running loopback server without a launch command.');
  }
} finally {
  cdp?.close();
  existing.close();
  existing.closeAllConnections();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    if (!await Promise.race([closed.then(() => true), wait(3000).then(() => false)])) {
      child.kill('SIGKILL');
      await closed;
    }
  }
  await rm(root, { recursive: true, force: true });
}
