import { readFile } from 'node:fs/promises';
import { CdpClient, wait } from './perf/cdp.mjs';

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Expected the disposable DevTools port.');
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const expected = 'Версия ' + version;
const address = 'http://127.0.0.1:' + port + '/json/list';
const deadline = Date.now() + 40_000;
const remaining = () => Math.max(1, deadline - Date.now());
async function bounded(promise, limit) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('DevTools deadline expired.')), limit);
    })]);
  } finally { clearTimeout(timer); }
}
let ready = false;
do {
  let client;
  try {
    const response = await fetch(address, { signal: AbortSignal.timeout(Math.min(1500, remaining())), redirect: 'error' });
    const target = (await response.json()).find((page) => page.url === 'claudo-desktop://app/');
    if (!target?.webSocketDebuggerUrl) continue;
    const websocket = new URL(target.webSocketDebuggerUrl);
    if (websocket.protocol !== 'ws:' || websocket.hostname !== '127.0.0.1' || Number(websocket.port) !== port) {
      throw new Error('Unexpected DevTools endpoint.');
    }
    client = new CdpClient(websocket.href);
    await bounded(client.connect(), Math.min(3000, remaining()));
    const result = await client.send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const account = document.getElementById('account');
      const menu = document.getElementById('popover');
      if (!window.claudo?.load || !account || !menu) return false;
      const snapshot = await window.claudo.load();
      if (snapshot?.value?.version !== ${JSON.stringify(version)}) return false;
      if (menu.hidden || !menu.textContent.includes(${JSON.stringify(expected)})) account.click();
      return !menu.hidden && menu.textContent.includes(${JSON.stringify(expected)});
    })()` }, { timeoutMs: Math.min(5000, remaining()) });
    if (result?.result?.value === true) { ready = true; break; }
  } catch (error) {
    if (error.message === 'Unexpected DevTools endpoint.') throw error;
  } finally { client?.close(); await wait(250); }
} while (Date.now() < deadline);
if (!ready) throw new Error('Desktop renderer did not initialize its account menu and native IPC.');
console.log('PASS Windows desktop renderer initialized native IPC and rendered its version.');
