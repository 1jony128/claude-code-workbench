import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CdpClient, reservePort, wait } from '../../scripts/perf/cdp.mjs';

if (process.platform !== 'darwin') throw new Error('Run this check on macOS.');
const app = fileURLToPath(new URL('.', import.meta.url));
const electron = fileURLToPath(new URL('../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-workbench-qa-')));
const profile = join(root, 'profile');
const cwd = join(root, 'project');
const otherCwd = join(root, 'other-project');
const gate = join(root, 'accept-first');
const finish = join(root, 'accept-second');
const third = join(root, 'accept-third');
const fourth = join(root, 'accept-fourth');
const stale = join(root, 'finish-preview');
const fixture = join(root, 'model.mjs');
const reviewProof = join(root, 'review-proof.txt');
const reviewCount = join(root, 'review-count.txt');
const clipboardProof = join(root, 'clipboard-proof.txt');
const externalEditorProof = join(root, 'editor-open-proof.txt');
const systemBrowserProof = join(root, 'browser-open-proof.txt');
const guestKey = join(root, 'guest-key');
const terminalStart = join(root, 'terminal-start');
const failProjectRefresh = join(root, 'fail-project-refresh');
const finishProjectBurst = join(root, 'finish-project-burst');
const removeProjectFile = join(root, 'remove-project-file');
const chat = { id: randomUUID(), title: 'Disposable workbench chat', cwd, model: 'claude-sonnet-5-5',
  mode: 'manual', effort: 'medium', directories: [], resumable: false, updated: Date.now() };
const sshChat = { ...chat, id: randomUUID(), title: 'Disposable SSH preview', provider: 'ssh',
  sshAlias: 'fixture-only', sshHostId: '4'.repeat(64), sshMode: 'plan' };
const otherChat = { ...chat, id: randomUUID(), title: 'Disposable separate project', cwd: otherCwd };
const backgroundChat = { ...chat, id: randomUUID(), title: 'Disposable background editor', updated: chat.updated - 1000 };
const closeWindow = join(root, 'close-window');
let child, closed, cdp, guest;
const server = createServer((request, response) => {
  const page = request.url === '/two' ? 'Two' : request.url === '/three' ? 'Three' : 'One';
  response.setHeader('content-type', 'text/html');
  response.end('<!doctype html><title>Fixture ' + page + '</title><a href="/two">Next</a>');
});
async function until(check, label, timeout = 8000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await wait(50);
  } while (Date.now() < end);
  throw new Error(label);
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const browserUrl = 'http://127.0.0.1:' + server.address().port;
  await mkdir(join(profile, 'history'), { recursive: true });
  await mkdir(cwd);
  if (process.env.QA_PROJECT_DIFF === '1') await mkdir(join(cwd, '.git', 'objects'), { recursive: true });
  await mkdir(otherCwd);
  await writeFile(join(otherCwd, 'only-for-review.txt'), 'Another project’s text');
  await mkdir(join(cwd, 'folder'));
  await writeFile(join(cwd, 'alpha.txt'), 'Fixture alpha');
  await writeFile(join(cwd, 'beta.txt'), 'Fixture beta');
  await writeFile(join(cwd, 'folder', 'nested.txt'), 'Fixture nested');
  await writeFile(join(cwd, 'folder', '.mcp.json'), '{}');
  await writeFile(join(cwd, 'folder', 'removed.txt'), 'This file will be removed');
  await writeFile(join(profile, 'sessions.json'), JSON.stringify({ sessions: [chat, sshChat, otherChat, ...(process.env.QA_PROJECT_LIVE === '1' ? [backgroundChat] : [])], cwd }));
  await writeFile(join(profile, 'history', sshChat.id + '.json'), JSON.stringify([{
    id: randomUUID(), type: 'assistant', text: 'Open `folder/nested.txt:1`.',
  }]));
  await writeFile(join(profile, 'history', otherChat.id + '.json'), JSON.stringify([{
    id: randomUUID(), type: 'tool', outcome: 'success', text: 'Write', file: join(otherCwd, 'only-for-review.txt'),
    diffLines: [{ kind: 'added', after: 12, text: 'Saved review fixture' }],
  }]));
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', main: 'entry.mjs' }));
  await writeFile(fixture, `
    import {createInterface} from 'node:readline';
    import {access, unlink, writeFile} from 'node:fs/promises';
    import {setTimeout} from 'node:timers/promises';
    import {join} from 'node:path';
    const send=(event)=>process.stdout.write(JSON.stringify(event)+'\\n');
    const tool=(name,id)=>send({type:'assistant',message:{content:[{type:'tool_use',name:'Write',id,
      input:{file_path:join(process.cwd(),name),content:id}}]}});
    const result=(id,is_error)=>send({type:'user',...(!is_error?{tool_use_result:{structuredPatch:[{oldStart:1,newStart:1,lines:['-old line','+'+id]}]}}:{}),message:{content:[{type:'tool_result',tool_use_id:id,is_error,content:'fixture outcome'}]}});
    async function wait(path) {while (!(await access(path).then(()=>true,()=>false))) await setTimeout(25);}
    const lines=createInterface({input:process.stdin});
    for await (const line of lines) {
      const request=JSON.parse(line);
      if (request.type!=='user') continue;
      send({type:'system',subtype:'init'});
      const review=request.message.content?.find((part)=>part.type==='text' && part.text.startsWith('Разбери комментарии'));
      if (review) {
        await writeFile(${JSON.stringify(reviewProof)}, review.text);
        if (review.text.includes('изменениям рабочей папки')) {
          send({type:'assistant',message:{content:[{type:'text',text:'Received project review.'}]}});
        } else send({type:'assistant',message:{content:[{type:'text',text:'Received both review comments. Open **[the fixture](folder/nested.txt#L1C4)**, [another project](${otherCwd.replaceAll(' ', '%20')}/only-for-review.txt), or [the demo](${browserUrl}/one). (See also ${browserUrl}/one(sandbox)). [Email](mailto:fixture@example.test).'}]}});
        send({type:'result',subtype:'success',is_error:false});
        break;
      }
      if (request.message.content?.some((part)=>part.type==='text' && part.text.includes('Live project revision fixture'))) {
        for (const [file, version] of [['alpha.txt', 'live-project-alpha'], ['beta.txt', 'live-project-beta']]) {
          tool(file, version);
          await writeFile(file, version);
          result(version, false);
        }
        for (let index=0; index<120 && !(await access(${JSON.stringify(finishProjectBurst)}).then(()=>true,()=>false)); index++) {
          const version = 'live-project-pulse-' + index;
          tool('pulse.txt', version);
          await writeFile('pulse.txt', version);
          result(version, false);
          await setTimeout(90);
        }
        await wait(${JSON.stringify(removeProjectFile)});
        tool('alpha.txt','live-project-deletion');
        await unlink('alpha.txt');
        result('live-project-deletion',false);
        send({type:'result',subtype:'success',is_error:false});
        break;
      }
      tool('ignored.md','failed-write'); result('failed-write',true);
      tool('alpha.txt','first-write');
      await wait(${JSON.stringify(gate)});
      await writeFile('alpha.txt','first-write');
      result('first-write',false);
      tool('beta.txt','second-write');
      await wait(${JSON.stringify(finish)});
      await writeFile('beta.txt','second-write');
      result('second-write',false);
      await wait(${JSON.stringify(third)});
      send({type:'assistant',message:{content:[{type:'tool_use',name:'Write',id:'third-write',
        input:{file_path:'./alpha.txt',content:'third-write'}}]}});
      await writeFile('alpha.txt','third-write');
      result('third-write',false);
      await wait(${JSON.stringify(fourth)});
      tool('alpha.txt','fourth-write');
      await writeFile('alpha.txt','fourth-write');
      result('fourth-write',false);
      await wait(${JSON.stringify(join(root, 'respond'))});
      send({type:'assistant',message:{content:[{type:'text',text:'Finished fixture.'}]}});
      send({type:'result',subtype:'success',is_error:false});
      break;
    }
  `);
  await writeFile(join(root, 'entry.mjs'), `
    import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    import {createHash} from 'node:crypto';
    import {promisify} from 'node:util';
    import {BrowserWindow,clipboard,dialog,ipcMain,shell,webContents} from 'electron';
    import {existsSync,writeFileSync} from 'node:fs';
    import {access, writeFile} from 'node:fs/promises';
    import {setTimeout} from 'node:timers/promises';
    const spawn=cp.spawn;
    cp.spawn=(program,args,options)=>program==='claude' && args[0]==='--print'
      ? spawn(${JSON.stringify(process.execPath)},[${JSON.stringify(fixture)}],options)
      : spawn(program,args,options);
    const execFile=cp.execFile;
    const recorded = new Map([
      ['alpha.txt', 'Committed alpha\\n'], ['beta.txt', 'Fixture beta'], ['missing.txt', 'Deleted since HEAD\\n'],
    ]);
    const oid = (body) => createHash('sha1').update('blob ' + Buffer.byteLength(body) + '\\0').update(body).digest('hex');
    const gitBlocked = 'The QA stand may not execute real Git.';
    cp.execFile=(program,args,options,callback)=>{
      if (program === '/usr/bin/git') {
        queueMicrotask(() => {
          try {
            if (options.cwd !== ${JSON.stringify(cwd)}) throw new Error(gitBlocked);
            let stdout;
            if (args.includes('rev-parse') && args.at(-1) === 'HEAD^{commit}') stdout = 'b'.repeat(40) + '\\n';
            else if (args.includes('ls-tree')) {
              if (existsSync(${JSON.stringify(failProjectRefresh)})) throw new Error('A simulated Git metadata read failed');
              stdout = [...recorded].map(([path, body]) =>
                '100644 blob ' + oid(body) + ' ' + Buffer.byteLength(body) + '\\t' + path + '\\0').join('');
            }
            else if (args.includes('ls-files')) stdout = ['alpha.txt', 'beta.txt', 'folder/nested.txt'].join('\\0') + '\\0';
            else if (args.includes('cat-file')) stdout = [...recorded.values()].find((body) => oid(body) === args.at(-1));
            if (stdout === undefined) throw new Error(gitBlocked);
            callback(null, Buffer.from(stdout), Buffer.alloc(0));
          } catch (error) { callback(error); }
        });
        return;
      }
      if(program!=='/usr/bin/open') return execFile(program,args,options,callback);
      writeFileSync(${JSON.stringify(externalEditorProof)}, JSON.stringify(args));
      queueMicrotask(()=>callback(null,'',''));
    };
    cp.execFile[promisify.custom] = (program, args, options) => new Promise((resolve, reject) => {
      cp.execFile(program, args, options, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve({ stdout, stderr });
      });
    });
    syncBuiltinESMExports();
    shell.openExternal=async (url)=>writeFileSync(${JSON.stringify(systemBrowserProof)}, url);
    clipboard.writeText=(text)=>writeFileSync(${JSON.stringify(clipboardProof)}, text);
    const show = dialog.showMessageBox.bind(dialog);
    dialog.showMessageBox = (...args) => {
      if (args.at(-1)?.message === 'Удалить сессию из списка?') return Promise.resolve({ response: 1 });
      if (args.at(-1)?.message !== 'Есть несохранённые правки') return show(...args);
      return writeFile(${JSON.stringify(closeWindow + '.confirmed')}, args.at(-1).detail).then(() => ({ response: 0 }));
    };
    const showSync = dialog.showMessageBoxSync.bind(dialog);
    dialog.showMessageBoxSync = (...args) => {
      if (args.at(-1)?.message !== 'Есть несохранённые правки') return showSync(...args);
      writeFileSync(${JSON.stringify(closeWindow + '.reload')}, 'cancelled');
      return 0;
    };
    const closeTimer = setInterval(async () => {
      if (!(await access(${JSON.stringify(closeWindow)}).then(() => true, () => false))) return;
      clearInterval(closeTimer);
      BrowserWindow.getAllWindows()[0]?.close();
    }, 40);
    closeTimer.unref();
    const handle=ipcMain.handle.bind(ipcMain);
    ipcMain.handle=(name,fn)=>handle(name,async (event,method,value)=>{
      if(name==='claudo:request' && method==='reviewDrafts') writeFileSync(${JSON.stringify(reviewCount)}, String(value));
      if(name==='claudo:request' && method==='terminalStart') {
        await writeFile(${JSON.stringify(terminalStart + '.pending')},'');
        while (!(await access(${JSON.stringify(terminalStart)}).then(()=>true,()=>false))) await setTimeout(25);
        const reply=await fn(event,method,value);
        if (typeof reply.value==='string' && await access(${JSON.stringify(terminalStart + '.exit')}).then(()=>true,()=>false)) {
          await fn(event,'terminalWrite',{token:reply.value,data:'exit 6\\n'});
          while (!(await access(${JSON.stringify(terminalStart + '.release')}).then(()=>true,()=>false))) await setTimeout(25);
        }
        return reply;
      }
      if(name==='claudo:request' && method==='workspacePreview' && value.path==='alpha.txt') {
        await writeFile(${JSON.stringify(stale + '.pending')},'');
        while (!(await access(${JSON.stringify(stale)}).then(()=>true,()=>false))) await setTimeout(25);
        const result = await fn(event,method,value);
        await writeFile(${JSON.stringify(stale + '.answered')},'');
        return result;
      }
      return fn(event,method,value);
    });
    const keyTimer=setInterval(async ()=>{
      if (!(await access(${JSON.stringify(guestKey)}).then(()=>true,()=>false))) return;
      const guest=webContents.getAllWebContents().find((contents)=>contents.getURL()===${JSON.stringify(browserUrl + '/two')});
      if (!guest) return;
      clearInterval(keyTimer);
      BrowserWindow.getAllWindows()[0].focus();
      guest.focus();
      for (const type of ['keyDown','keyUp']) guest.sendInputEvent({type,keyCode:'F',modifiers:['command','shift']});
    },50);
    keyTimer.unref();
    await import(${JSON.stringify(pathToFileURL(join(app, 'main.mjs')).href)});
  `);
  const port = await reservePort();
  child = spawn(electron, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port, root],
    { env: { ...process.env, CODE_WORKBENCH_PROFILE: profile, CLAUDO_API_KEY: 'offline-fixture', SHELL: '/bin/sh' }, stdio: 'ignore' });
  closed = once(child, 'close'); void closed.catch(() => {});
  async function targets() {
    const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(700) }).catch(() => null);
    return response?.ok ? response.json() : [];
  }
  const address = await Promise.race([until(async () =>
    (await targets()).find((target) => target.url === 'claudo-desktop://app/')?.webSocketDebuggerUrl,
  'Electron renderer did not open', 15000), closed.then(() => { throw new Error('Electron exited early'); })]);
  cdp = new CdpClient(address);
  await cdp.connect();
  const read = async (expression) => {
    const { exceptionDetails, result } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result?.value;
  };
  const dom = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const click = (selector) => read(dom(selector) + '.click()');
  async function key(code, key, keyCode, modifiers = 0) {
    for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', {
      type, code, key, windowsVirtualKeyCode: keyCode, modifiers,
    });
  }
  async function pane(code, keyName, number, name, modifiers = 12) {
    await key(code, keyName, number, modifiers);
    await until(() => read('!!' + dom('[data-pane="' + name + '"]')), name + ' shortcut did not open the pane');
  }
  const exists = (path) => access(path).then(() => true, () => false);
  await until(() => read('!!' + dom('.session-row')), 'Session fixture not loaded');
  const selectChat = (title) => read(`[...document.querySelectorAll('.session-row')].find((item)=>item.textContent.includes(${JSON.stringify(title)})).click()`);
  await selectChat(chat.title);
  if (process.env.QA_PROJECT_DIFF === '1') {
    await pane('KeyD', 'D', 68, 'changes');
    const project = `[...document.querySelectorAll('.workbench-content button')].find((item)=>item.textContent.trim()==='Проект (Git)')`;
    assert.ok(await read('!!(' + project + ')'), 'Changes has no project-to-HEAD view');
    await read(project + '.click()');
    await until(() => read(dom('.workbench-content[data-pane="changes"]') + '?.textContent.includes("Рабочая папка и HEAD bbbbbbbbb")'), 'Missing project base');
    const readNames = () => read('[...document.querySelectorAll(".workbench-change summary")].map((item)=>item.textContent)');
    assert.deepEqual(await readNames(), ['alpha.txt', 'missing.txt', 'folder/nested.txt']);
    await read(dom('.workbench-change summary') + '.click()');
    await until(() => read(dom('.workbench-diff') + '?.textContent.includes("−Committed alpha")'), 'HEAD lines were not compared with disk');
    assert.match(await read(dom('.workbench-diff') + '.textContent'), /\+Fixture alpha/);
    if (process.env.QA_PROJECT_REVIEW === '1') {
      const comment = '[aria-label="Комментировать: alpha.txt, новая строка 1"]';
      assert.ok(await read('!!' + dom(comment)), 'Project diff has no line review control');
      await click(comment);
      await cdp.send('Input.insertText', { text: 'Keep the project change visible.' });
      await key('Enter', 'Enter', 13);
      await until(() => read(dom('.workbench-review-notes') + '?.textContent.includes("Keep the project change visible.")'), 'Review note did not appear');
      const otherView = `[...document.querySelectorAll('.workbench-content button')].find((item)=>item.textContent==='Сессия')`;
      await read(otherView + '.click()');
      assert.equal(await read(dom('.workbench-review-notes') + '?.textContent.includes("Keep the project change visible.")'), false);
      await writeFile(join(cwd, 'beta.txt'), 'Unrelated edit during project review');
      await read(project + '.click()');
      await until(() => read(dom('.workbench-content[data-pane="changes"]') + '?.textContent.includes("Рабочая папка и HEAD bbbbbbbbb")'), 'Missing project base after switching modes');
      await read(dom('.workbench-change summary') + '.click()');
      await until(() => read('!!' + dom(comment)), 'The project diff did not reopen');
      assert.ok(await read(dom('.workbench-review-notes') + '?.textContent.includes("Keep the project change visible.")'));
      await read(dom('#prompt') + '.value = "Preserve the composer"; ' + dom('#prompt') + '.dispatchEvent(new Event("input",{bubbles:true}))');
      await click('.workbench-review-send');
      await until(() => exists(reviewProof), 'Project review did not reach the model fixture');
      const body = await readFile(reviewProof, 'utf8');
      assert.deepEqual(JSON.parse(body.slice(body.indexOf('\n\n') + 2)), [{
        file: 'alpha.txt', newLine: 1, kind: 'added', excerpt: 'Fixture alpha', comment: 'Keep the project change visible.',
      }]);
      assert.equal(await read(dom('#prompt') + '.value'), 'Preserve the composer');
      await read(dom('#prompt') + '.value = ""; ' + dom('#prompt') + '.dispatchEvent(new Event("input",{bubbles:true}))');
      await until(() => read(dom('.workbench-review') + '?.textContent.includes("Комментарии отправлены")'), 'Missing project review status');
      await until(() => read(dom('#records') + '?.textContent.includes("Received project review.") && ' + dom('#stop') + '?.hidden'), 'Project review did not finish');
      await unlink(reviewProof);
      await writeFile(join(cwd, 'beta.txt'), 'Fixture beta');
      await click(comment);
      await cdp.send('Input.insertText', { text: 'Do not lose this stale draft.' });
      await key('Enter', 'Enter', 13);
      await writeFile(join(cwd, 'alpha.txt'), 'Changed on disk since review');
      await click('.workbench-review-send');
      await until(() => read(dom('.workbench-review') + '?.textContent.includes("Обновите список изменений")'), 'Changed files did not invalidate the review');
      assert.ok(await read(dom('.workbench-review-notes') + '?.textContent.includes("Do not lose this stale draft.")'));
      assert.equal(await exists(reviewProof), false, 'A stale review must not be sent to the model');
      const remove = `[...document.querySelectorAll('.workbench-review-note button')].find((item)=>item.textContent==='Удалить')`;
      await read(remove + '.click()');
      await writeFile(join(cwd, 'alpha.txt'), 'Fixture alpha');
      console.log('PASS: project comments remain anchored, share the composer pipeline, and are preserved when rejected as stale.');
    }
    if (process.env.QA_PROJECT_LIVE === '1') {
      const row = (name) => `[...document.querySelectorAll('.workbench-change summary')].find((item) => item.textContent===${JSON.stringify(name)})`;
      const alpha = row('alpha.txt');
      const nested = row('folder/nested.txt');
      await read(nested + '.click()');
      await read(nested + '.focus()');
      await read('window.qaOpenedProjectFile = ' + nested);
      const send = await read('claudo.send(' + JSON.stringify({
        id: backgroundChat.id, text: 'Live project revision fixture',
      }) + ')');
      assert.equal(send.value, 'sending');
      await until(async () => await readFile(join(cwd, 'alpha.txt'), 'utf8') === 'live-project-alpha', 'The background fixture did not write the file');
      await until(() => read('!!(' + row('beta.txt') + ') && (' + alpha + ').parentNode.textContent.includes("live-project-alpha")'),
        'Project comparison did not update after another chat changed its files');
      assert.equal(await read('window.qaOpenedProjectFile === (' + nested + ') && document.activeElement === (' + nested + ')'), true);
      assert.equal(await read('(' + nested + ').parentNode.open'), true);
      assert.equal(await read('(' + alpha + ').parentNode.open'), true);
      await writeFile(finishProjectBurst, '');
      await writeFile(failProjectRefresh, '');
      const reloadProject = `[...document.querySelectorAll('.workbench-content button')].find((item)=>item.textContent==='Обновить')`;
      await read(reloadProject + '.click()');
      await until(() => read(dom('.workbench-content[data-pane="changes"]') + '?.textContent.includes("Показано предыдущее сравнение")'), 'Refresh failure incorrectly appeared as a clean project');
      assert.ok(await read('(' + alpha + ').parentNode.textContent.includes("live-project-alpha")'));
      await unlink(failProjectRefresh);
      const alphaOpen = '(' + alpha + ').parentNode.querySelector("button.action:not(.small-icon)")';
      await read(alphaOpen + '.focus()');
      assert.equal(await read('document.activeElement === ' + alphaOpen), true);
      await writeFile(removeProjectFile, '');
      await until(() => read('(' + alpha + ').parentNode.textContent.includes("Удалён")'),
        'Project comparison did not show a removed file');
      assert.equal(await read('document.activeElement === (' + alpha + ')'), true, 'Focus did not fall back to the file row');
      await until(() => read('claudo.load().then((result) => !result.value.active.includes(' + JSON.stringify(backgroundChat.id) + '))'),
        'The background turn did not finish');
      await writeFile(join(cwd, 'alpha.txt'), 'Fixture alpha');
      await writeFile(join(cwd, 'beta.txt'), 'Fixture beta');
      await unlink(join(cwd, 'pulse.txt'));
      console.log('PASS: an open project diff refreshes after a same-project background edit without losing focus or expanding other rows.');
    }
    const sessionMode = `[...document.querySelectorAll('.workbench-content button')].find((item)=>item.textContent.trim()==='Сессия')`;
    await read(sessionMode + '.click()');
    assert.match(await read(dom('.workbench-content[data-pane="changes"]') + '.textContent'), /Изменения этой сессии/);
    console.log('PASS: project view contrasts recorded Git fixture data with real files; session history is separate.');
  }
  {
    await pane('KeyD', 'D', 68, 'changes');
    const list = '.workbench-content[data-pane="changes"] .workbench-list';
    await until(() => read(dom(list) + '?.textContent.includes("Claude ещё")'), 'Missing initial changes empty state');
    await read(dom('#prompt') + '.focus()');
    await cdp.send('Input.insertText', { text: 'Write two fixture files.' });
    await click('#send');
    await until(() => read(dom('#records') + '?.textContent.includes("alpha.txt")'), 'Tool request did not reach user');
    assert.equal(await read(dom(list) + '.querySelectorAll("details").length'), 0, 'Pending and failed writes must not enter Changes');
    await writeFile(gate, '');
    await until(async () => (await readFile(join(cwd, 'alpha.txt'), 'utf8')) === 'first-write', 'Fixture did not change disk');
    await until(() => read(dom(list) + '?.textContent.includes("alpha.txt")'), 'First write should appear in open Changes before the model replies');
    await click(list + ' summary');
    await read(dom(list + ' summary') + '.focus()');
    await writeFile(finish, '');
    await until(() => read(dom(list) + '?.textContent.includes("beta.txt")'), 'Second write should appear without a manual refresh');
    assert.equal(await read(dom(list + ' details') + '.open'), true, 'An already expanded diff should stay open');
    assert.equal(await read('document.activeElement === ' + dom(list + ' summary')), true, 'An already focused diff should retain focus');
    assert.equal(await read(dom(list) + '.querySelectorAll("details").length'), 2);
    console.log('PASS: open Changes tracks live file outcomes and retains expanded and focused diff.');
    await writeFile(third, '');
    const revision = '[aria-label="Версия файла: alpha.txt"]';
    await until(() => read(dom(revision) + '?.options.length === 2'), 'Earlier revisions of a file disappeared from Changes');
    assert.equal(await read(dom(list) + '.querySelectorAll(".workbench-change").length'), 2,
      'Relative and absolute spellings must group under one file');
    const changeView = '.workbench-change .workbench-diff';
    await until(() => read(dom(changeView) + '?.textContent.includes("third-write")'), 'Latest diff did not follow a new revision');
    await read(dom(revision) + '.selectedIndex=1; ' + dom(revision) + '.dispatchEvent(new Event("change"))');
    await until(() => read(dom(changeView) + '?.textContent.includes("first-write")'), 'The original diff was not restored');
    await writeFile(fourth, '');
    await until(() => read(dom(revision) + '?.options.length === 3'), 'The live revision list did not update');
    assert.ok(await read(dom(changeView) + '.textContent.includes("first-write")'), 'A selected older revision must not jump to the newest one');
    console.log('PASS: earlier revisions remain inspectable and selectable across live updates.');
    const note = '.workbench-review-input';
    const firstLine = '[aria-label="Комментировать: alpha.txt, новая строка 1"]';
    await until(() => read('!!' + dom(firstLine)), 'Missing comment control with native line number');
    await click(firstLine);
    await cdp.send('Input.insertText', { text: 'Review the new line in alpha.' });
    await key('Enter', 'Enter', 13);
    await until(() => read(dom('.workbench-review-notes') + '?.textContent.includes("new line in alpha")'), 'First comment was not added');
    await click('.workbench-review-note button');
    await read(dom(note) + '.setRangeText("",0,' + dom(note) + '.value.length); ' + dom(note) + '.dispatchEvent(new Event("input",{bubbles:true}))');
    await key('Enter', 'Enter', 13, 4);
    await until(() => read(dom('.workbench-review') + '?.textContent.includes("перед отправкой")'), 'An empty edited comment should block sending its old text');
    await key('Escape', 'Escape', 27);
    await read('[...document.querySelectorAll(".workbench-change summary")].find((item)=>item.textContent==="beta.txt").click()');
    const secondLine = '[aria-label="Комментировать: beta.txt, старая строка 1"]';
    await until(() => read('!!' + dom(secondLine)), 'Missing comment control on removed line');
    await click(secondLine);
    await cdp.send('Input.insertText', { text: 'Review the removed line in beta.' });
    await selectChat(sshChat.title);
    assert.equal(await read(dom('.workbench-review') + '?.textContent.includes("alpha")'), false, 'Comment leaked into another chat');
    await selectChat(chat.title);
    await until(() => read(dom(note) + '?.value === "Review the removed line in beta."'), 'Unfinished comment did not survive switching chats');
    await read(dom('#prompt') + '.focus()');
    await cdp.send('Input.insertText', { text: 'Keep my main draft.' });
    await read(dom(note) + '.focus()');
    await key('Enter', 'Enter', 13, 4);
    await until(() => read(dom('.workbench-review') + '?.textContent.includes("добавлены в очередь")'), 'The review did not use the running chat queue');
    assert.equal(await read(dom('#prompt') + '.value'), 'Keep my main draft.');
    assert.equal(await exists(reviewProof), false, 'The review interrupted the active response');
    await read(dom('#prompt') + '.setRangeText("",0,' + dom('#prompt') + '.value.length); ' + dom('#prompt') + '.dispatchEvent(new Event("input",{bubbles:true}))');
    await writeFile(join(root, 'respond'), '');
    await until(() => read(dom('#records') + '?.innerText.includes("Received both review comments.")'), 'The queued review did not reach the model');
    const prompt = await readFile(reviewProof, 'utf8');
    assert.deepEqual(JSON.parse(prompt.slice(prompt.indexOf('\n\n') + 2)), [
      { file: 'alpha.txt', newLine: 1, kind: 'added', excerpt: 'first-write', comment: 'Review the new line in alpha.' },
      { file: 'beta.txt', oldLine: 1, kind: 'removed', excerpt: 'old line', comment: 'Review the removed line in beta.' },
    ]);
    console.log('PASS: line comments stay with their chat, preserve the composer draft, and reach Claude as one queued review.');
    const references = await read('[...document.querySelectorAll("#records .record-reference")].map((link) => link.textContent)');
    assert.deepEqual(references, ['the fixture', 'another project', 'the demo', browserUrl + '/one(sandbox)']);
    const ref = (text) => `[...document.querySelectorAll('#records .record-reference')].find((item)=>item.textContent===${JSON.stringify(text)})`;
    assert.equal(await read(ref(browserUrl + '/one(sandbox)') + '.title'), browserUrl + '/one(sandbox)');
    async function fileMenuAction(label) {
      const row = `[...document.querySelectorAll('#popover button')].find((item)=>item.textContent.trim()===${JSON.stringify(label)})`;
      await until(() => read(dom('#popover') + '?.hidden === false && !!(' + row + ')'), 'Missing cited-file context action: ' + label);
      await read(row + '.click()');
    }
    async function showReferenceMenu(text) {
      const { x, y } = await read(`(() => {
        const link = ${ref(text)};
        link.scrollIntoView({ block: 'nearest' });
        const { x, y, width, height } = link.getBoundingClientRect();
        return { x: x + width / 2, y: y + height / 2 };
      })()`);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'right', clickCount: 1 });
      }
    }
    await showReferenceMenu('the fixture');
    await fileMenuAction('Относительный путь');
    await until(async () => await readFile(clipboardProof, 'utf8').catch(() => '') === 'folder/nested.txt', 'Cited file did not copy the path without the line suffix');
    await read(ref('the fixture') + '.focus()');
    await key('F10', 'F10', 121, 8);
    await fileMenuAction('Приложить к запросу');
    await until(() => read(dom('#attachments') + '?.textContent.includes("nested.txt")'), 'Cited file did not reach the draft');
    assert.equal(await read(dom('#prompt') + '.value'), '');
    await click('#attachments button');
    await showReferenceMenu('another project');
    await fileMenuAction('Относительный путь');
    await until(() => read("document.body.innerText.includes('Файл находится вне рабочей папки.')"), 'The cited file menu accepted a path in a different project');
    assert.equal(await readFile(clipboardProof, 'utf8'), 'folder/nested.txt');
    console.log('PASS: cited-file actions work by right-click or keyboard without borrowing access to another project.');
    await read(ref('the fixture') + '.click()');
    await until(() => read(dom('.workbench-file-editor') + '?.selectionStart === 3'), 'The cited file did not open at the requested column');
    assert.equal(await read(dom('.workbench-file-editor') + '.value'), 'Fixture nested');
    assert.match(await read(dom('.workbench-tools') + '.textContent'), /Строка 1/);
    await read(ref('another project') + '.click()');
    await until(() => read(dom('.workbench-error') + '?.textContent.includes("вне рабочей папки")'), 'Out-of-project reference must be refused even for another trusted project');
    assert.equal(await read('!!' + dom('.workbench-file-editor')), false);
    await read(ref('the demo') + '.click()');
    await until(() => read(dom('#dialog-title') + '?.textContent.includes("Где открывать ссылки")'), 'A first-time link should ask which browser to use');
    assert.equal(await exists(systemBrowserProof), false, 'Asking should not open a system browser');
    assert.equal((await targets()).some((target) => target.url === browserUrl + '/one'), false, 'Asking should not resolve the link in the embedded browser');
    await read('[...document.querySelectorAll("#dialog-body button")].find((item)=>item.textContent==="Отмена").click()');
    await read(ref('the demo') + '.dispatchEvent(new MouseEvent("click", {bubbles:true, metaKey:true}))');
    await until(() => exists(systemBrowserProof), 'Command-click did not request the system browser');
    assert.equal(await readFile(systemBrowserProof, 'utf8'), browserUrl + '/one');
    const refusedWeb = await read('claudo.openWebReference("mailto:fixture@example.test")');
    assert.match(refusedWeb.error, /HTTP и HTTPS/);
    console.log('PASS: chat references open the requested line, stay inside the project, and ask before opening a link.');
  }

  {
    await pane('KeyF', 'F', 70, 'files');
    await until(() => read(dom('.workbench-list') + '?.textContent.includes("beta.txt")'), 'Missing file listing');
    async function choose(name) {
      const row = `[...document.querySelectorAll('.workbench-list .row')].find((item)=>item.textContent.trim()===${JSON.stringify(name)})`;
      await until(() => read('!!(' + row + ')'), 'Missing file row ' + name);
      await read(row + '.click()');
    }
    await choose('alpha.txt');
    await until(() => exists(stale + '.pending'), 'Slow preview did not start');
    await choose('folder');
    await until(() => read(dom('.workbench-list') + '?.textContent.includes("nested.txt")'), 'Did not enter folder');
    await writeFile(stale, '');
    await until(() => exists(stale + '.answered'), 'Slow preview did not finish');
    // Wait for IPC response to be delivered; the fixture barrier above releases it.
    await read('claudo.workspaceFiles(' + JSON.stringify({ cwd, path: 'folder' }) + ')');
    await read('new Promise(requestAnimationFrame)');
    assert.ok(await read(dom('.workbench-list') + '?.textContent.includes("nested.txt")'), 'A slow preview must not replace the newer folder');
    await choose('nested.txt');
    const editor = '.workbench-file-editor';
    await until(() => read(dom(editor) + '?.value === "Fixture nested"'), 'A local UTF-8 project file should be editable');
    const actions = '[aria-label="Действия с файлом"]';
    const menuAction = (label) => read(`[...document.querySelectorAll('#popover button')].find((item)=>item.textContent.trim()===${JSON.stringify(label)}).click()`);
    await click(actions);
    await menuAction('Относительный путь');
    await until(async () => await readFile(clipboardProof, 'utf8').catch(() => '') === 'folder/nested.txt', 'Did not copy the relative path');
    await click(actions);
    await menuAction('Открыть в текстовом редакторе');
    await until(() => exists(externalEditorProof), 'The native text editor was not requested');
    assert.deepEqual(JSON.parse(await readFile(externalEditorProof, 'utf8')), ['-t', join(cwd, 'folder', 'nested.txt')]);
    await click(actions);
    await menuAction('Приложить к запросу');
    await until(() => read(dom('#attachments') + '?.textContent.includes("nested.txt")'), 'The context file did not reach the composer');
    assert.equal(await read(dom('#prompt') + '.value'), '', 'Attaching a file submitted or changed the main prompt');
    await click('#attachments button');
    console.log('PASS: opening a folder beats a stale preview.');
    async function button(text) {
      const target = `[...document.querySelectorAll('.workbench-content button')].find((item)=>item.getClientRects().length && !item.disabled && item.textContent.trim()===${JSON.stringify(text)})`;
      await until(() => read('!!(' + target + ')'), 'Missing workbench action ' + text);
      await read(target + '.click()');
    }
    const nested = join(cwd, 'folder', 'nested.txt');
    const disk = () => readFile(nested, 'utf8');
    async function enter(text) {
      await read(dom(editor) + '.select()');
      await cdp.send('Input.insertText', { text });
    }
    await enter('Saved automatically');
    await until(async () => (await disk()) === 'Saved automatically', 'Autosave did not write the file');
    await until(() => read(dom('.workbench-editor-status') + '?.textContent === "Сохранено."'), 'Autosave was not confirmed');
    await click('.workbench-auto-save input');
    await enter('Manual draft');
    await button('Назад');
    await choose('nested.txt');
    await until(() => read(dom(editor) + '?.value === "Manual draft"'), 'Manual draft did not survive file navigation');
    assert.equal(await disk(), 'Saved automatically');
    await cdp.send('Page.reload');
    await until(() => exists(closeWindow + '.reload'), 'Reloading did not ask about the dirty file');
    assert.equal(await read(dom(editor) + '.value'), 'Manual draft');
    await writeFile(closeWindow, '');
    await until(async () => /Несохранённых файлов: 1/.test(await readFile(closeWindow + '.confirmed', 'utf8').catch(() => '')),
      'Closing with the dirty file did not ask for confirmation');
    await writeFile(nested, 'Changed by another editor');
    await button('Сохранить');
    await until(() => read(dom('.workbench-editor-status') + '?.textContent.includes("изменился на диске")'), 'Missing conflict state');
    await writeFile(nested, 'Changed again before override');
    await button('Перезаписать');
    await until(() => read('[...document.querySelectorAll(".workbench-editor-controls button")].some((item)=>item.textContent==="Перезаписать"&&!item.disabled)'), 'The second conflict was not actionable');
    assert.equal(await disk(), 'Changed again before override');
    await button('Перезаписать');
    await until(async () => (await disk()) === 'Manual draft', 'Explicit override did not save');
    await until(() => read(dom('.workbench-editor-status') + '?.textContent === "Сохранено."'), 'Manual save was not confirmed');
    await enter('Discard this');
    await writeFile(nested, 'Current disk text');
    await button('Отменить правки');
    await until(() => read(dom(editor) + '?.value === "Current disk text"'), 'Discard did not reload current disk text');
    await enter('Save with shortcut');
    await key('KeyS', 's', 83, 4);
    await until(async () => (await disk()) === 'Save with shortcut', 'Cmd+S did not save the file');
    await until(() => read(dom('.workbench-editor-status') + '?.textContent === "Сохранено."'), 'Shortcut save was not confirmed');
    await button('Назад');
    await choose('.mcp.json');
    await until(() => read(dom('.workbench-code') + '?.textContent === "{}"'), 'Protected settings did not open read-only');
    await button('Назад');
    await choose('removed.txt');
    await until(() => read(dom(editor) + '?.value === "This file will be removed"'), 'Second fixture did not open');
    await enter('Keep my deleted file draft');
    await button('Назад');
    await unlink(join(cwd, 'folder', 'removed.txt'));
    await button('Обновить');
    await choose('folder/removed.txt');
    await until(() => read(dom(editor) + '?.readOnly && ' + dom(editor) + '.value === "Keep my deleted file draft"'),
      'A deleted file should leave a recoverable draft');
    await button('Отменить правки');
    await selectChat(sshChat.title);
    await until(() => read(dom('.workbench-list') + '?.textContent.includes("nested.txt")'), 'Switching to SSH did not refresh the Files panel');
    await choose('nested.txt');
    await until(() => read(dom('.workbench-code') + '?.textContent === "Save with shortcut"'), 'SSH preview is not read-only');
    const refused = await read('claudo.workspaceSave(' + JSON.stringify({
      cwd, path: 'folder/nested.txt', id: sshChat.id, revision: '4'.repeat(64), text: 'Not allowed',
    }) + ')');
    assert.match(refused.error, /только для чтения/);
    assert.equal(await disk(), 'Save with shortcut');
    await until(() => read(dom('#records .record-reference') + '?.textContent === "folder/nested.txt:1"'), 'Missing saved SSH file reference');
    await click('#records .record-reference');
    await until(() => read(dom('.workbench-code .workbench-line-target') + '?.textContent === "Save with shortcut"'), 'SSH reference did not highlight the read-only line');
    assert.equal(await read('!!' + dom('.workbench-file-editor')), false, 'Opening a reference must not turn a read-only SSH file into an editor');
    await selectChat(chat.title);
    await click('#new');
    await click('#welcome-folder');
    await read('[...document.querySelectorAll("#popover button")].find((item)=>item.firstChild.textContent==="other-project").click()');
    await until(() => read(dom('.workbench-list') + '?.textContent.includes("only-for-review.txt")'), 'Recent project did not select its own files');
    await choose('only-for-review.txt');
    await until(() => read(dom(editor) + '?.value === "Another project’s text"'), 'A local draft may not edit the selected recent project');
    await click(actions);
    await menuAction('Относительный путь');
    await until(async () => await readFile(clipboardProof, 'utf8').catch(() => '') === 'only-for-review.txt',
      'Copy refused the recent project in a draft without an ID');
    await selectChat(chat.title);
    console.log('PASS: editable files autosave, keep drafts and recover conflicts; SSH and protected settings stay read-only.');
  }
  {
    const demo = `[...document.querySelectorAll('#records .record-reference')].find((item)=>item.textContent==='the demo')`;
    await until(() => read('!!(' + demo + ')'), 'Missing saved chat link');
    await read(demo + '.click()');
    await until(() => read(dom('#dialog-title') + '?.textContent.includes("Где открывать ссылки")'), 'Command-click should not set the browser preference');
    await read('[...document.querySelectorAll("#dialog-body button")].find((item)=>item.textContent==="Встроенный браузер").click()');
    assert.equal(await read('localStorage.getItem("chat-web-browser")'), 'embedded');
    const page = await until(async () => (await targets()).find((target) => target.title === 'Fixture One'), 'Browser did not load the first page');
    guest = new CdpClient(page.webSocketDebuggerUrl);
    await guest.connect();
    const globals = await guest.send('Runtime.evaluate', {
      expression: '({ bridge: typeof window.claudo, node: typeof require })', returnByValue: true,
    });
    assert.deepEqual(globals.result.value, { bridge: 'undefined', node: 'undefined' });
    const { result } = await guest.send('Runtime.evaluate', {
      expression: '(() => { const r = document.querySelector("a").getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()',
      returnByValue: true,
    });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await guest.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...result.value });
    }
    const at = (path) => until(async () => (await targets()).some((target) => target.url === browserUrl + path), 'Browser did not open ' + path);
    await at('/two');
    for (const [label, path] of [['Назад', '/one'], ['Вперёд', '/two']]) {
      const selector = '.workbench-browser [aria-label="' + label + '"]';
      await until(() => read(dom(selector) + '?.disabled === false'), 'Browser navigation button stayed disabled: ' + label);
      await click(selector);
      await at(path);
    }
    await writeFile(guestKey, '');
    await until(() => read('!!' + dom('[data-pane="files"]')), 'Files shortcut was lost when the page had focus');
    await pane('KeyB', 'B', 66, 'browser');
    await at('/two');
    console.log('PASS: browser history works, and the focused page can switch tools without losing its place.');
    const address = '.workbench-address';
    const tabs = '[aria-label="Вкладки браузера"]';
    const tab = (name) => read(`[...document.querySelectorAll(${JSON.stringify(tabs + ' [data-tab-action="select"]')})].find((item)=>item.textContent===${JSON.stringify(name)}).click()`);
    const addressIs = (url) => until(() => read(dom(address) + '?.value === ' + JSON.stringify(url)), 'Address did not update to ' + url);
    async function navigate(url) {
      await read(dom(address) + '.select()');
      await cdp.send('Input.insertText', { text: url });
      await click('.workbench-browser button[type=submit]');
    }
    await addressIs(browserUrl + '/two');
    await click('[aria-label="Новая вкладка браузера"]');
    await addressIs('');
    await navigate(browserUrl + '/three');
    await at('/three');
    await until(() => read(dom(tabs) + '?.textContent.includes("Fixture Three")'), 'Second browser tab did not load');
    assert.equal(await read(dom('.workbench-browser [aria-label="Назад"]') + '.disabled'), true, 'New tab inherited history');
    await tab('Fixture Two');
    await addressIs(browserUrl + '/two');
    assert.equal(await read(dom('.workbench-browser [aria-label="Назад"]') + '.disabled'), false);
    const closeSecond = tabs + ' [aria-label="Закрыть: Fixture Three"]';
    await read(dom(closeSecond) + '.focus()');
    await click(closeSecond);
    assert.equal(await read('document.activeElement.textContent'), 'Fixture Two', 'Keyboard focus did not return to the neighboring browser tab');
    await until(async () => !(await targets()).some((item) => item.url === browserUrl + '/three'), 'Closed browser guest still exists');
    await at('/two');
    const offline = 'http://127.0.0.1:' + await reservePort();
    await click('[aria-label="Новая вкладка браузера"]');
    await navigate(offline);
    await until(() => read(dom('.workbench-browser .workbench-error') + '?.textContent.includes("не загрузилась")'), 'Failed navigation did not report an error');
    await tab('Fixture Two');
    assert.equal(await read(dom('.workbench-browser .workbench-error') + '.hidden'), true, 'Failure leaked to a different tab');
    await addressIs(browserUrl + '/two');
    console.log('PASS: browser tabs keep separate addresses, history, and navigation failures; closing releases just its guest.');
  }
  {
    await pane('KeyJ', 'j', 74, 'terminal', 4);
    const input = '.workbench-terminal-mount textarea';
    await until(() => exists(terminalStart + '.pending'), 'PTY startup did not reach the fixture');
    await read(dom(input) + '.focus()');
    assert.equal(await read('document.activeElement === ' + dom(input)), false, 'A terminal without a PTY must not accept input yet');
    await pane('KeyF', 'F', 70, 'files');
    await pane('KeyJ', 'j', 74, 'terminal', 4);
    await read(dom('#prompt') + '.focus()');
    await cdp.send('Input.insertText', { text: 'Keep my draft here.' });
    await writeFile(terminalStart, '');
    await until(() => read(dom('.workbench-terminal-surface') + '?.inert === false'), 'Terminal did not become ready after returning to it during startup');
    assert.equal(await read('document.activeElement === ' + dom('#prompt')), true, 'An async PTY startup must not take focus from the composer');
    assert.equal(await read(dom('#prompt') + '.value'), 'Keep my draft here.');
    async function shell(text) {
      await until(() => read('!!' + dom(input)), 'Terminal input did not mount');
      await read(dom(input) + '.focus()');
      await cdp.send('Input.insertText', { text });
      await key('Enter', 'Enter', 13);
    }
    const result = (file) => until(() => readFile(join(cwd, file), 'utf8').catch(() => null), 'Terminal did not write ' + file);
    await shell('export QA_WORKBENCH_MARKER=TERMINAL_FIXTURE; pwd -P > terminal-cwd.txt');
    assert.equal((await result('terminal-cwd.txt')).trim(), cwd);
    await pane('KeyF', 'F', 70, 'files');
    await pane('KeyJ', 'j', 74, 'terminal', 4);
    await shell('printf %s "$QA_WORKBENCH_MARKER" > terminal-env.txt');
    assert.equal(await result('terminal-env.txt'), 'TERMINAL_FIXTURE');
    console.log('PASS: the project terminal keeps its PTY and shell environment when another tool opens.');
    const newTerminal = '[aria-label="Новая вкладка терминала"]';
    const terminals = '[aria-label="Вкладки терминала"]';
    const terminalTab = (name) => read(`[...document.querySelectorAll(${JSON.stringify(terminals + ' [data-tab-action="select"]')})].find((item)=>item.textContent===${JSON.stringify(name)}).click()`);
    const ready = () => until(() => read(dom('.workbench-terminal-surface') + '?.inert === false'), 'Selected PTY did not become ready');
    await click(newTerminal);
    await ready();
    await shell('printf %s "${QA_WORKBENCH_MARKER-unset}" > second-env.txt; export QA_WORKBENCH_MARKER=SECOND_PTY');
    assert.equal(await result('second-env.txt'), 'unset');
    await terminalTab('Терминал 1');
    await shell('printf %s "$QA_WORKBENCH_MARKER" > first-return.txt');
    assert.equal(await result('first-return.txt'), 'TERMINAL_FIXTURE');
    await click(terminals + ' [aria-label="Закрыть: Терминал 1"]');
    await shell('printf %s "$QA_WORKBENCH_MARKER" > second-return.txt');
    assert.equal(await result('second-return.txt'), 'SECOND_PTY');
    console.log('PASS: terminal tabs have independent shells; closing one leaves its neighbor running.');

    await read('window.qaExit = null; claudo.subscribe(event => { if (event.type === "terminalExit") window.qaExit = event.exitCode; }); true');
    await writeFile(terminalStart + '.exit', '');
    await read('[...document.querySelectorAll(".workbench-terminal button")].find((item)=>item.textContent==="Перезапустить").click()');
    await until(() => read('window.qaExit === 6'), 'The fixture shell did not exit before returning from startup');
    await writeFile(terminalStart + '.release', '');
    await until(() => read(dom('.workbench-terminal-surface') + '?.inert === false'), 'The exited PTY surface did not finish opening');
    assert.equal(await read('document.activeElement === ' + dom(input)), false, 'An already exited shell should not request input focus');
    console.log('PASS: a terminal that exits during startup leaves its output and does not request input focus.');
    await unlink(terminalStart + '.exit');
    await selectChat(otherChat.title);
    await ready();
    await shell('pwd -P > other-cwd.txt');
    const otherResult = await until(() => readFile(join(otherCwd, 'other-cwd.txt'), 'utf8').catch(() => null), 'New project shell did not write in its workspace');
    assert.equal(otherResult.trim(), otherCwd);
    assert.equal(await read(dom(terminals) + '.textContent.trim()'), 'Терминал 1', 'Project switch retained another project’s tabs');
    console.log('PASS: switching projects starts a clean terminal in the selected workspace.');
  }
  {
    await pane('KeyD', 'D', 68, 'changes');
    await until(() => read('!!' + dom('.workbench-change summary')), 'Missing deletion fixture');
    await click('.workbench-change summary');
    await until(() => read('!!' + dom('.workbench-diff-line button')), 'Missing deletion fixture line');
    await click('.workbench-diff-line button');
    await cdp.send('Input.insertText', { text: 'Remove this abandoned draft with its chat.' });
    await until(async () => await readFile(reviewCount, 'utf8').catch(() => '') === '1', 'Chat comment draft not registered');
    assert.equal((await read('claudo.remove(' + JSON.stringify(otherChat.id) + ')')).value, true);
    await until(async () => await readFile(reviewCount, 'utf8').catch(() => '') === '0', 'Removed chat left a ghost draft');
    console.log('PASS: confirmed chat deletion clears only its abandoned review drafts.');
  }
} catch (error) {
  if (cdp) console.log((await cdp.send('Runtime.evaluate', {expression:'document.body.innerText.slice(-2500)',returnByValue:true})).result.value);
  throw error;
} finally {
  guest?.close();
  server.close();
  cdp?.close();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    if (!await Promise.race([closed.then(() => true), wait(3000).then(() => false)])) {
      child.kill('SIGKILL'); await closed;
    }
  }
  await rm(root, { recursive: true, force: true });
}
