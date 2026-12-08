import { randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';

const retryDelays = [0, 1000, 2500, 5000, 8000, 12_000];
const maxBody = 16 * 1024 * 1024;
const unavailable = () => new Error('SSH turn connection unavailable.');

async function beforeAbort(start, signal) {
  if (!signal) return start();
  signal.throwIfAborted();
  let abort;
  try {
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    return await Promise.race([start(), cancelled]);
  } finally { signal.removeEventListener('abort', abort); }
}

// The Mac CLI keeps one HTTP connection to this loopback origin. The SSH
// forward behind it can be replaced without terminating that HTTP response.
export async function createSshTurnTransport({ dial, key, onReconnect, leaseTimeout = 2500 }) {
  const lifetime = new AbortController();
  const bearer = Buffer.from('Bearer ' + key);
  let wire;
  let opening;
  let terminal = false;
  let settleClosed;
  const closed = new Promise((resolve) => { settleClosed = resolve; });
  function invalidate(candidate) {
    if (wire !== candidate) return;
    wire = undefined;
    candidate.close();
  }
  async function connect(reconnect = true) {
    if (terminal || lifetime.signal.aborted) throw unavailable();
    if (wire) return wire;
    if (!opening) {
      if (reconnect) onReconnect?.(true);
      opening = (async () => {
        for (const delay of reconnect ? retryDelays : [0]) {
          lifetime.signal.throwIfAborted();
          if (delay) await wait(delay, undefined, { signal: lifetime.signal });
          try {
            const candidate = await dial(lifetime.signal);
            if (lifetime.signal.aborted) { candidate.close(); throw unavailable(); }
            wire = candidate;
            void candidate.closed.then(() => invalidate(candidate));
            if (reconnect) onReconnect?.(false);
            return candidate;
          } catch { if (lifetime.signal.aborted) throw unavailable(); }
        }
        terminal = true;
        settleClosed();
        throw unavailable();
      })().finally(() => { opening = undefined; });
    }
    return opening;
  }
  function wireFetch(candidate, path, init) {
    const signal = init.signal ? AbortSignal.any([init.signal, lifetime.signal]) : lifetime.signal;
    return fetch(candidate.url + path, { ...init, signal, redirect: 'error' });
  }
  async function request(path, init, { retryGet = false, noReconnect = false } = {}) {
    init.signal?.throwIfAborted();
    let active = noReconnect ? wire : await beforeAbort(connect, init.signal);
    if (!active) throw unavailable();
    init.signal?.throwIfAborted();
    try { return await wireFetch(active, path, init); }
    catch (error) {
      if (!retryGet || init.signal?.aborted || lifetime.signal.aborted) throw error;
      invalidate(active);
      active = await beforeAbort(connect, init.signal);
      return wireFetch(active, path, init);
    }
  }
  const listener = createServer(async (req, res) => {
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (auth.length !== bearer.length || !timingSafeEqual(auth, bearer)) { res.writeHead(401).end(); return; }
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); }
    catch { res.writeHead(400).end(); return; }
    if (req.method !== 'POST' || url.pathname !== '/v1/messages') { res.writeHead(404).end(); return; }
    const downstream = new AbortController();
    res.once('close', () => downstream.abort());
    const signal = AbortSignal.any([lifetime.signal, downstream.signal]);
    const headers = { authorization: bearer.toString(), 'content-type': 'application/json', 'x-bridge-exchange': randomUUID() };
    let offset = 0;
    let isSse = false;
    let lastBytes = 0;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBody) { res.writeHead(413, { 'x-should-retry': 'false' }).end(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks, size);
      for (let replay = 0; replay < 6; replay++) {
        signal.throwIfAborted();
        const active = await beforeAbort(connect, signal);
        try {
          const response = await wireFetch(active, url.pathname + url.search, {
            method: 'POST', headers: { ...headers, 'x-bridge-offset': String(offset) }, body, signal,
          });
          if (response.headers.get('x-bridge-exchange') !== headers['x-bridge-exchange'] ||
              response.headers.get('x-bridge-offset') !== String(offset)) {
            await response.body?.cancel();
            break;
          }
          if (!res.headersSent) {
            const type = response.headers.get('content-type') ?? 'application/json';
            isSse = type === 'text/event-stream';
            res.writeHead(response.status, {
              'content-type': type, 'cache-control': 'no-store', 'x-should-retry': 'false',
            });
          }
          for await (const bytes of response.body ?? []) {
            signal.throwIfAborted();
            if (bytes.length >= 2) lastBytes = bytes.at(-2) * 256 + bytes.at(-1);
            else if (bytes.length === 1) lastBytes = (lastBytes % 256) * 256 + bytes[0];
            offset += bytes.length;
            if (!res.write(bytes)) await once(res, 'drain', { signal });
          }
          res.end();
          return;
        } catch {
          if (signal.aborted) return;
          invalidate(active);
        }
      }
    } catch { if (signal.aborted) return; }
    const message = 'SSH turn connection unavailable.';
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json', 'x-should-retry': 'false' })
      .end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }));
    else if (isSse && (offset === 0 || lastBytes === 0x0a0a)) {
      res.end('event: error\ndata: ' + JSON.stringify({ type: 'error', error: { type: 'api_error', message } }) + '\n\n');
    } else res.destroy();
  });
  let pulse;
  function close() {
    clearInterval(pulse);
    lifetime.abort();
    wire?.close();
    listener.closeAllConnections();
    listener.close();
    settleClosed();
  }
  try {
    await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
    await connect(false);
    let refreshing = false;
    pulse = setInterval(async () => {
      if (refreshing || terminal) return;
      refreshing = true;
      try {
        const active = await connect();
        try {
          const response = await wireFetch(active, '/turn-lease', {
            headers: { authorization: bearer.toString() }, signal: AbortSignal.timeout(leaseTimeout),
          });
          if (!response.ok) invalidate(active);
          await response.body?.cancel();
        } catch { invalidate(active); }
      } catch { /* connect reports a terminal failure through closed. */ }
      finally { refreshing = false; }
    }, 4000);
    pulse.unref();
    return { url: 'http://127.0.0.1:' + listener.address().port, request, close, closed };
  } catch (error) {
    close();
    throw error;
  }
}
