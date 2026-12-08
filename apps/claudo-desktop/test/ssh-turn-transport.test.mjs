import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readSshReadyPort } from '../ssh-provider.mjs';
import { requestHaikuTitle, titleModel } from '../cli.mjs';
import { createSshTurnTransport } from '../ssh-turn-transport.mjs';
import { test } from 'node:test';

const gateway = fileURLToPath(new URL('../ssh-gateway-server.mjs', import.meta.url));
test('the SSH title worker proves its host and asks Haiku without a transcript or tools', { skip: process.platform === 'win32' }, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'claude-ssh-title-')));
  const bridge = join(home, '.local', 'state', 'code-workbench-bridge');
  const hostId = randomBytes(32).toString('hex');
  const key = randomBytes(32).toString('hex');
  const observed = join(home, 'call.json');
  const binary = join(home, 'fixture.cjs');
  await mkdir(bridge, { recursive: true });
  await writeFile(join(bridge, 'identity'), hostId);
  const credentials = join(home, '.config', 'code-workbench');
  await mkdir(credentials, { recursive: true, mode: 0o700 });
  const credentialPath = join(credentials, 'anthropic-api-key');
  const fixtureKey = 'sk-ant-api03-' + 'fixture-only-not-a-real-credential';
  await writeFile(credentialPath, fixtureKey, { mode: 0o600 });
  await writeFile(binary, '#!' + process.execPath + '\n' + `
    const {writeFileSync}=require('node:fs');
    require('node:readline').createInterface({input:process.stdin}).once('line',line=>{
      const empty = line.includes('Empty title fixture');
      writeFileSync(${JSON.stringify(observed)},JSON.stringify({args:process.argv.slice(2), cwd:process.cwd(), input:JSON.parse(line)}));
      console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:empty ? '' : 'Сжатие видео на Mac'}));
    });
  `, { mode: 0o700 });
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const [prompt, expected, configured] of [['Помоги сжать видео на Mac.', 'Сжатие видео на Mac', true], ['Empty title fixture', null, true], ['Missing API fixture', null, false]]) {
    if (!configured) {
      await writeFile(credentialPath, 'invalid');
      await rm(observed);
    }
    const child = spawn(process.execPath, [gateway], {
      env: { ...process.env, HOME: home, TMPDIR: home, ANTHROPIC_API_KEY: undefined, BRIDGE_QA_CLAUDE: binary, CODE_WORKBENCH_REMOTE_CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CLAUDE_DESKTOP_BRIDGE: JSON.stringify({ key, model: titleModel, effort: 'low', sideOnly: true, ephemeralTitle: true }) },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const closed = once(child, 'close');
    t.after(async () => { child.kill('SIGTERM'); await closed; });
    const port = await readSshReadyPort(child, AbortSignal.timeout(6000));
    const origin = 'http://127.0.0.1:' + port;
    const authorization = { authorization: 'Bearer ' + key };
    const status = await (await fetch(origin + '/qa-status', { headers: authorization })).json();
    assert.equal(status.hostId, hostId);
    assert.equal(status.apiKeyConfigured, configured);
    assert.ok(!JSON.stringify(status).includes(fixtureKey));
    assert.equal(await requestHaikuTitle(origin, authorization, prompt, AbortSignal.timeout(3000)), expected);
    if (!configured) {
      await assert.rejects(readFile(observed), { code: 'ENOENT' });
      continue;
    }
    const { args, cwd, input } = JSON.parse(await readFile(observed, 'utf8'));
    assert.equal(args[args.indexOf('--model') + 1], 'haiku');
    assert.ok(args.includes('--no-session-persistence'));
    assert.equal(args.includes('--resume') || args.includes('--session-id') || args.includes('--mcp-config'), false);
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.notEqual(cwd, bridge);
    assert.ok(input.message.content[0].text.includes(prompt));
  }
});

test('the SSH worker reattaches to the same turn at an exact byte offset without starting Claude twice', { skip: process.platform === 'win32' }, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'claude-ssh-exchange-')));
  const workspace = join(home, '.local', 'state', 'code-workbench-bridge');
  const config = join(home, '.claude');
  const key = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  const trace = join(home, 'calls');
  const finish = join(home, 'finish');
  const binary = join(home, 'fixture.cjs');
  const clock = join(home, 'clock.cjs');
  await mkdir(workspace, { recursive: true });
  await mkdir(config);
  await writeFile(join(workspace, 'identity'), randomBytes(32).toString('hex'));
  await writeFile(clock, `
    const timer = global.setTimeout;
    global.setTimeout = (fn, delay, ...args) =>
      timer(fn, delay === 14 * 60_000 ? 1200 : delay, ...args);
  `);
  await writeFile(binary, '#!' + process.execPath + '\n' + `
    const {appendFileSync,existsSync}=require('node:fs');
    const {createInterface}=require('node:readline');
    const event=(v)=>console.log(JSON.stringify({...v,session_id:${JSON.stringify(sessionId)}}));
    const input=createInterface({input:process.stdin});
    input.once('line',()=>{
      appendFileSync(${JSON.stringify(trace)},'1');
      event({type:'assistant',message:{id:'test1',content:[{type:'text',text:'First 🌙.'}]}});
      const timer=setInterval(()=>{
        if(!existsSync(${JSON.stringify(finish)}))return;
        clearInterval(timer);
        event({type:'assistant',message:{id:'test2',content:[{type:'text',text:'Last.'}]}});
        event({type:'result',subtype:'success',is_error:false,result:'Done'});
        input.close();
        process.stdin.destroy();
      },10);
    });
  `, { mode: 0o700 });
  const child = spawn(process.execPath, [gateway], {
    env: { ...process.env, HOME: home, TMPDIR: home, CODE_WORKBENCH_REMOTE_CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: 'sk-ant-api03-' + 'fixture-only-not-a-real-credential', BRIDGE_QA_CLAUDE: binary,
      NODE_OPTIONS: '--require=' + clock,
      CLAUDE_DESKTOP_BRIDGE: JSON.stringify({ key, sessionId, model: 'claude-sonnet-5-5', effort: 'medium', mode: 'plan',
        sideOnly: true, resumableTurn: true }) },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill('SIGTERM'); await closed; await rm(home, { recursive: true, force: true }); });
  const port = await readSshReadyPort(child, AbortSignal.timeout(6000));
  const origin = 'http://127.0.0.1:' + port;
  const exchange = randomUUID();
  const body = { model: 'claude-sonnet-5-5', stream: true, messages: [{ role: 'user', content: 'Continue once.' }] };
  const submit = (offset, input = body, auth = key) => fetch(origin + '/v1/messages', {
    method: 'POST', signal: AbortSignal.timeout(5000), body: JSON.stringify(input),
    headers: { authorization: 'Bearer ' + auth, 'x-bridge-exchange': exchange, 'x-bridge-offset': String(offset), 'content-type': 'application/json' },
  });
  const unauthorized = await submit(0, body, randomBytes(32).toString('hex'));
  assert.equal(unauthorized.status, 401);
  const initial = await submit(0);
  assert.equal(initial.headers.get('x-bridge-exchange'), exchange);
  const reader = initial.body.getReader();
  const pieces = [];
  let total = Buffer.alloc(0);
  const marker = Buffer.from('🌙');
  while (!total.includes(marker)) {
    const next = await reader.read();
    assert.equal(next.done, false);
    pieces.push(Buffer.from(next.value));
    total = Buffer.concat(pieces);
  }
  await reader.cancel();
  // The shortened legacy 14-minute deadline must not retire an ordinary
  // leased turn. The native CLI is still working and has not seen Finish.
  await wait(1500);
  const offset = total.indexOf(marker) + 1;
  const wrongBody = await submit(offset, { ...body, model: 'wrong' });
  assert.equal(wrongBody.status, 409);
  const wrongOffset = await submit(total.length + 100);
  assert.equal(wrongOffset.status, 409);
  await writeFile(finish, '');
  const resumed = await submit(offset);
  assert.equal(resumed.headers.get('x-bridge-offset'), String(offset));
  const result = Buffer.concat([total.subarray(0, offset), Buffer.from(await resumed.arrayBuffer())]).toString('utf8');
  assert.equal(result.split('First 🌙.').length, 2);
  assert.equal(result.split('Last.').length, 2);
  assert.equal(result.split('event: message_stop').length, 2);
  assert.equal(await readFile(trace, 'utf8'), '1');
  const status = await (await fetch(origin + '/qa-status', { headers: { authorization: 'Bearer ' + key } })).json();
  assert.equal(status.requests, 1);
  assert.equal(status.succeeded, true);
});

test('the Mac transport rejects a malformed URL and reports a terminal SSE failure without a new exchange', async (t) => {
  const key = randomBytes(32).toString('hex');
  const sent = 'event: first\ndata: {}\n\n';
  const seen = [];
  let drop;
  const upstream = createServer((req, res) => {
    req.resume();
    seen.push([req.headers['x-bridge-exchange'], req.headers['x-bridge-offset']]);
    if (seen.length === 1) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-bridge-exchange': seen[0][0],
        'x-bridge-offset': seen[0][1],
      });
      res.write(sent);
      drop = () => res.destroy();
    } else res.writeHead(409).end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const address = 'http://127.0.0.1:' + upstream.address().port;
  const transport = await createSshTurnTransport({ key, dial: async () => ({ url: address, close() {}, closed: new Promise(() => {}) }) });
  t.after(() => transport.close());
  const raw = connect(Number(new URL(transport.url).port), '127.0.0.1');
  raw.setEncoding('utf8');
  let malformed = '';
  raw.on('data', (text) => { malformed += text; });
  raw.end('POST http://[ HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ' + key + '\r\nConnection: close\r\n\r\n');
  await once(raw, 'close');
  assert.match(malformed, /^HTTP\/1\.1 400/);
  const response = await fetch(transport.url + '/v1/messages', {
    method: 'POST', headers: { authorization: 'Bearer ' + key }, body: '{}', signal: AbortSignal.timeout(6000),
  });
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString('utf8'), sent);
  drop();
  let trailing = '';
  for (;;) {
    const data = await reader.read();
    if (data.done) break;
    trailing += Buffer.from(data.value).toString('utf8');
  }
  assert.match(trailing, /^event: error\ndata: .*SSH turn connection unavailable/);
  assert.deepEqual(seen, [[seen[0][0], '0'], [seen[0][0], String(Buffer.byteLength(sent))]]);
});
