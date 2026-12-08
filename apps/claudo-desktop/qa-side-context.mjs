import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CdpClient, reservePort, wait } from '../../scripts/perf/cdp.mjs';

if (process.platform !== 'darwin') throw new Error('Run this check on macOS.');
const app = fileURLToPath(new URL('.', import.meta.url));
const electron = fileURLToPath(new URL('../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url));
const cli = join(homedir(),'.local/bin/claude');
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'claude-side-context-')));
const cwd = join(scratch,'project');
const alias = process.argv[2];
const dropFirstSsh = process.env.QA_DROP_FIRST_SSH === '1';
assert.ok(!dropFirstSsh || alias, 'QA_DROP_FIRST_SSH needs a trusted SSH alias');
const switchChat = process.env.QA_SWITCH === '1';
const switchGate = join(scratch, 'switch-release');
let remoteRoot, reverse;
const remote = (script, input) => execFileSync('/usr/bin/ssh', ['-T', '-o', 'BatchMode=yes', alias, script], { encoding: 'utf8', input, timeout: 10000 });
const profile = join(scratch,'profile');
const mainId = randomUUID();
const mainMarker = 'REFERENCE_FIGMENT_INDIGO_COVE';
const secondMarker = 'ASK_MAIN_NEXT';
const sideMarker = 'ASK_FROM_SIDE';
const sideAnswer = 'SIDE_SAW_CONTEXT. Open [the source](project.txt#L1).';
const first = 'Remember ' + mainMarker;
const otherId = randomUUID();
const side = 'What did I ask you to remember? ' + sideMarker;
const main = { id: mainId, title:'Disposable primary chat', cwd, model:'claude-sonnet-5-5',
  mode:'manual', effort:'medium', directories:[], resumable:false, updated:Date.now() };
let cdp, child, closed, seenSide, sideRequest, heldMain;
let firstTurnRequests = 0;
const server = createServer(async (req,res) => {
  if(req.method!=='POST' || !req.url?.startsWith('/v1/messages')) {res.writeHead(404).end();return;}
  const chunks=[];
  for await(const chunk of req) chunks.push(chunk);
  const body=JSON.parse(Buffer.concat(chunks));
  const content = body.messages.map((message)=> JSON.stringify(message.content));
  const recent = body.messages.findLastIndex((message) => message.role === 'user');
  const last = content[recent];
  if (last?.includes(mainMarker) && body.stream) firstTurnRequests++;
  let text = 'PRIMARY_SAVED_FIRST';
  if(last?.includes(sideMarker)) {
    seenSide=content.slice(0,recent).some(text=>text.includes(mainMarker));
    sideRequest=body;
    text=seenSide?sideAnswer:'SIDE_MISSING_CONTEXT';
  } else if (last?.includes(secondMarker)) {
    await new Promise((resolve) => { heldMain = resolve; });
    text = 'PRIMARY_FINISHED_SECOND';
  }
  const msg={id:'msg_side_'+randomUUID().replaceAll('-',''),type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:100,output_tokens:1}};
  if(!body.stream){ res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({...msg,content:[{type:'text',text}],stop_reason:'end_turn'}));return; }
  res.writeHead(200,{'content-type':'text/event-stream'});
  const evt=(type,payload)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...payload})+'\n\n');
  evt('message_start',{message:msg});
  evt('content_block_start',{index:0,content_block:{type:'text',text:''}});
  evt('content_block_delta',{index:0,delta:{type:'text_delta',text}});
  evt('content_block_stop',{index:0});
  evt('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:2}});
  evt('message_stop',{});
  res.end();
});
async function until(fn,label,ms=12000) {
  const end=Date.now()+ms; do { const value=await fn(); if(value)return value; await wait(60); } while(Date.now()<end); throw new Error(label);
}
try {
  await mkdir(join(profile,'history'),{recursive:true}); await mkdir(cwd);
  await writeFile(join(cwd, 'project.txt'), 'Side fixture');
  if (alias) {
    const { probeSsh } = await import(pathToFileURL(join(app,'ssh-provider.mjs')));
    Object.assign(main, {provider:'ssh',sshAlias:alias,sshHostId:await probeSsh(alias),sshMode:'acceptEdits'});
  }
  const sessions = switchChat ? [main, { ...main, id: otherId, title: 'Disposable separate chat' }] : [main];
  await writeFile(join(profile,'sessions.json'),JSON.stringify({sessions,cwd}));
  await writeFile(join(scratch,'package.json'), '{"type":"module","main":"entry.mjs"}');
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const endpoint='http://127.0.0.1:'+server.address().port;
  if(alias){
    reverse=spawn('/usr/bin/ssh',['-NT','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-R','127.0.0.1:0:127.0.0.1:'+server.address().port,alias],{stdio:['ignore','ignore','pipe']});
    let status=''; reverse.stderr.on('data',data=>{status+=data;});
    const match=await until(()=>/Allocated port (\d+) for remote forward/.exec(status),'Remote loopback forwarding did not start');
    remoteRoot=remote('umask 077; mktemp -d /tmp/claude-side-qa.XXXXXXXX').trim();
    assert.match(remoteRoot,/^\/tmp\/claude-side-qa\.[a-zA-Z0-9]+$/);
    remote('mkdir '+remoteRoot+'/profile; cat > '+remoteRoot+'/claude; chmod 700 '+remoteRoot+'/claude',
      '#!/bin/sh\nif [ "$ANTHROPIC_BASE_URL" != "http://127.0.0.1:0" ]; then\n' +
      ' export ANTHROPIC_BASE_URL=http://127.0.0.1:'+Number(match[1])+' ANTHROPIC_AUTH_TOKEN=side-qa-local\n' +
      'fi\nexec claude "$@"\n');
  }
  await writeFile(join(scratch,'entry.mjs'),`
    import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    import {ipcMain} from 'electron';
    import {access, readFile, writeFile} from 'node:fs/promises';
    import {setTimeout} from 'node:timers/promises';
    if (${JSON.stringify(switchChat)}) {
      const handle = ipcMain.handle.bind(ipcMain);
      ipcMain.handle = (channel, handler) => handle(channel, async (event, method, value) => {
        const reply = await handler(event, method, value);
        if (channel === 'claudo:request' && method === 'create' && value.sideOf && !reply.error) {
          await writeFile(${JSON.stringify(switchGate + '.pending')}, '');
          while (!(await access(${JSON.stringify(switchGate)}).then(() => true, () => false))) await setTimeout(30);
        }
        if (channel === 'claudo:request' && method === 'history' &&
            value === await readFile(${JSON.stringify(switchGate + '.history-id')}, 'utf8').catch(() => undefined)) {
          await writeFile(${JSON.stringify(switchGate + '.history-pending')}, '');
          while (!(await access(${JSON.stringify(switchGate + '.history-release')}).then(() => true, () => false))) await setTimeout(30);
        }
        return reply;
      });
    }
    const spawn=cp.spawn;
    let dropFirstSsh=${JSON.stringify(dropFirstSsh)};
    cp.spawn=(binary,args,options)=> {
      const remoteRoot=${JSON.stringify(remoteRoot)};
      if(remoteRoot && binary==='/usr/bin/ssh' && args.at(-1)?.startsWith('bash -c ')) {
        if (dropFirstSsh) {
          dropFirstSsh = false;
          const connection = spawn(binary,args,options);
          connection.kill('SIGTERM');
          return connection;
        }
        const flags='BRIDGE_QA_CLAUDE='+remoteRoot+'/claude CLAUDE_CONFIG_DIR='+remoteRoot+'/profile ';
        return spawn(binary,[...args.slice(0,-1),flags+args.at(-1)],options);
      }
      if(binary==='claude' && args[0]==='--print' && !remoteRoot){
        const fixture = args.includes('--fork-session') ? 'http://127.0.0.1:0' : ${JSON.stringify(endpoint)};
        return spawn(${JSON.stringify(cli)},args,{...options,env:{...options.env,ANTHROPIC_BASE_URL:fixture}});
      }
      return spawn(binary,args,options);
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(pathToFileURL(join(app,'main.mjs')).href)});
  `);
  const port=await reservePort();
  child=spawn(electron,['--remote-debugging-address=127.0.0.1','--remote-debugging-port='+port,scratch],{env:{...process.env,CODE_WORKBENCH_PROFILE:profile,CLAUDO_API_KEY:'side-qa-local'},stdio:'ignore'});
  closed=once(child,'close'); void closed.catch(()=>{});
  const address=await until(async()=>{
    const r=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(700)}).catch(()=>null);
    return r?.ok && (await r.json()).find(t=>t.url==='claudo-desktop://app/')?.webSocketDebuggerUrl;
  },'Electron window did not mount');
  cdp=new CdpClient(address); await cdp.connect();
  const read=async(expression)=>{
    const {exceptionDetails,result}=await cdp.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(exceptionDetails) throw new Error(exceptionDetails.exception?.description??exceptionDetails.text); return result?.value;
  };
  const dom=(selector)=>'document.querySelector('+JSON.stringify(selector)+')';
  const click=(selector)=>read(dom(selector)+'.click()');
  async function send(input,button,text){await read(dom(input)+'.focus()');await cdp.send('Input.insertText',{text});await click(button);}
  const index=async()=>JSON.parse(await readFile(join(profile,'sessions.json'),'utf8')).sessions;
  const history=async(id)=>JSON.parse(await readFile(join(profile,'history',id+'.json'),'utf8'));
  await until(()=>read('!!'+dom('.session-row')),'Missing session fixture');
  const select = (title) => read(`[...document.querySelectorAll('.session-row')].find((item) => item.textContent.includes(${JSON.stringify(title)})).click()`);
  await click('#new');
  await send('#prompt','#send','/btw This has no primary chat.');
  await until(() => read(dom('#notice')+'?.textContent.includes("Сначала отправьте сообщение")'), 'A project draft must not launch an unrestricted side chat');
  assert.equal((await index()).length,sessions.length);
  await select(main.title);
  if (dropFirstSsh) await read(`(() => {
    const status = document.querySelector('#send-status');
    window.qaSawReconnect = false;
    const observer = new MutationObserver(() => {
      if (!status.hidden && status.textContent.includes('Восстанавливаю связь с SSH')) {
        window.qaSawReconnect = true;
        observer.disconnect();
      }
    });
    observer.observe(status, { attributes: true, childList: true });
  })()`);
  await send('#prompt','#send',first);
  await until(async()=> (await index()).find(e=>e.id===mainId)?.outcome==='done','The native first turn failed');
  const original=await history(mainId);
  assert.ok(original.some(record=>record.text==='PRIMARY_SAVED_FIRST'));
  if (dropFirstSsh) {
    assert.ok(await read('window.qaSawReconnect'), 'The composer did not show SSH reconnecting');
    assert.equal(firstTurnRequests, 1, 'The recovered turn must reach the model once');
    assert.equal(original.filter(({type,text}) => type === 'user' && text === first).length, 1);
  }
  if(process.env.QA_PARALLEL==='1'){
    await send('#prompt','#send',secondMarker);
    await until(()=>Boolean(heldMain),'Primary request did not reach the model');
  }
  if(process.env.QA_BTW==='1') {
    await send('#prompt','#send','/btw '+side);
  } else {
    for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,code:'Semicolon',key:';',windowsVirtualKeyCode:186,modifiers:4});
    await until(()=>read('!!'+dom('.workbench-side-form textarea')),'Side pane did not open');
    await send('.workbench-side-form textarea','.workbench-side-form button[type=submit]',side);
  }
  if (switchChat) {
    await until(() => access(switchGate + '.pending').then(() => true, () => false), 'Side transcript was not prepared');
    await select('Disposable separate chat');
    await writeFile(switchGate, '');
    await until(async () => (await index()).find(e => e.sideOf === mainId)?.outcome === 'done', 'Side question did not finish in the background', 30000);
    assert.equal(await read(dom('.workbench-side-messages') + '?.textContent.includes("SIDE_SAW_CONTEXT")'), false);
    await select(main.title);
  }
  await until(()=>read(dom('.workbench-side-messages')+'?.textContent.includes("SIDE_")'),'Side reply did not render',20000);
  assert.equal(seenSide,true,'Side model must see earlier primary messages');
  assert.equal(await read(dom('.workbench-side-messages')+'.textContent.includes("PRIMARY_SAVED_FIRST")'),false,'Do not duplicate primary bubbles in side pane');
  assert.equal((sideRequest.tools??[]).length,0,'The side query does not need tools');
  assert.equal(JSON.stringify(sideRequest.messages).includes(secondMarker),false,'The unfinished main turn must not leak into side context');
  const sideEntry=(await index()).find(e=>e.sideOf===mainId);
  assert.ok(sideEntry?.id && sideEntry.id!==mainId);
  await until(async()=> (await index()).find(e=>e.id===sideEntry.id)?.outcome==='done','Side session did not finish');
  const sideRef = dom('.workbench-side-messages .record-reference');
  await until(() => read('!!' + sideRef), 'The side reply did not render a file reference');
  await read(sideRef + '.focus()');
  for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', {
    type, key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8,
  });
  const popup = dom('#popover');
  assert.equal(await read(popup + '.hidden'), false);
  assert.equal(await read(popup + '.textContent.includes("Приложить к запросу")'), false);
  assert.ok(await read(popup + '.textContent.includes("Относительный путь")'));
  const other = (await index()).find((entry) => entry.id === otherId);
  if (other) {
    await read(sideRef + '.dataset.sideTest = "original"');
    await read('claudo.sessionFlags(' + JSON.stringify({ id: other.id, pinned: true }) + ')');
    await until(() => read("document.querySelector('.session-row')?.textContent.includes('Disposable separate chat')"),
      'The unrelated chat did not move to pinned');
    await read('new Promise(requestAnimationFrame)');
    assert.equal(await read(sideRef + '.dataset.sideTest'), 'original', 'An unrelated index update destroyed the active context-menu anchor');
  }
  for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', {
    type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  });
  assert.equal(await read('document.activeElement === ' + sideRef), true, 'Closing the side file menu did not restore focus');

  const source=await history(mainId);
  if(!heldMain) assert.deepEqual(source,original);
  else {
    assert.equal(source.some(r=>r.text===side||r.text===sideAnswer),false);
    assert.ok(source.some(r=>r.text===secondMarker));
    assert.equal(source.some(r=>r.text==='PRIMARY_FINISHED_SECOND'),false);
    heldMain();
    await until(async()=> (await index()).find(e=>e.id===mainId)?.outcome==='done','Primary turn did not finish separately');
  }
  const branch=await history(sideEntry.id);
  assert.deepEqual(branch.filter(r=>['user','assistant'].includes(r.type)).map(r=>r.text),[side,sideAnswer]);
  if (switchChat) {
    const followedUp = 'Follow up in the same side chat. ' + sideMarker;
    await select('Disposable separate chat');
    await click('.workbench-header [aria-label="Скрыть рабочую область"]');
    await select(main.title);
    await writeFile(switchGate + '.history-id', sideEntry.id);
    const parentBefore = await history(mainId);
    await send('#prompt', '#send', '/btw ' + followedUp);
    await until(() => access(switchGate + '.history-pending').then(() => true, () => false), 'Side history read did not reach the fixture');
    await select('Disposable separate chat');
    await until(async () => (await history(sideEntry.id)).filter((record) =>
      record.type === 'assistant' && record.text === sideAnswer).length === 2, 'The follow-up waited for rendering the side chat', 30000);
    await writeFile(switchGate + '.history-release', '');
    assert.deepEqual(await history(mainId), parentBefore);
    assert.ok(JSON.stringify(sideRequest.messages).includes(side));
  }
  console.log('PASS: side query sees native context, has no tools and does not change primary history.');
} catch(error){ if(cdp) console.error((await cdp.send('Runtime.evaluate',{expression:'document.body.innerText.slice(-2500)',returnByValue:true})).result.value); throw error; }
finally {
  heldMain?.(); cdp?.close();
  if(child?.pid && child.exitCode===null && child.signalCode===null){child.kill('SIGTERM');if(!await Promise.race([closed.then(()=>true),wait(3000).then(()=>false)])){child.kill('SIGKILL');await closed;}}
  reverse?.kill('SIGTERM');
  server.close(); server.closeAllConnections();
  try {
    if (remoteRoot && /^\/tmp\/claude-side-qa\.[a-zA-Z0-9]+$/.test(remoteRoot)) {
      remote('node -e '+JSON.stringify('require(\'node:fs\').rmSync('+JSON.stringify(remoteRoot)+',{recursive:true,force:true})'));
    }
  } finally { await rm(scratch,{recursive:true,force:true}); }
}
