import { redact } from './cli.mjs';
import { documentBudget, matchesImageHeader } from './attachment-snapshot.mjs';
import { McpAuthenticationRequired } from './windows-mcp-oauth.mjs';
import { openWindowsStdioTransport, windowsMcpToolResultFrameLimit } from './windows-stdio-mcp.mjs';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const maxBytes = 512 * 1024;
const maxTools = 64;
const callCeiling = 8 * 60 * 60 * 1000;
const unsupported = 'The connector returned an unsupported MCP response.';
const revoked = 'Access to this connector was revoked.';

export function windowsHttpMcpUrl(configuration) {
  if (configuration?.type !== 'http' || configuration.oauth || configuration.headers) return;
  try {
    const url = new URL(configuration.url);
    const hostname = url.hostname.replace(/\.$/, '');
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
        !/(^|\.)(anthropic\.com|claude\.ai|claude\.com)$/i.test(hostname)) return url.href;
  } catch { /* Invalid persisted configuration. */ }
}

async function reply(response, id, byteLimit) {
  const format = response.headers.get('content-type')?.split(';', 1)[0].trim();
  if (format !== 'application/json' && format !== 'text/event-stream') {
    await response.body?.cancel();
    throw new Error(unsupported);
  }
  if (!response.body) throw new Error(unsupported);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const sseBoundary = /\r?\n\r?\n/g;
  const fragments = [];
  let bytes = 0, tail = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > byteLimit) throw new Error('The connector response exceeded the size limit.');
      const text = decoder.decode(value, { stream: !done });
      if (format === 'application/json') {
        fragments.push(text);
        if (done) return JSON.parse(fragments.join(''));
      } else {
        // Scan only new text; retain three characters for a split CRLF delimiter.
        const chunk = tail + text;
        sseBoundary.lastIndex = 0;
        let start = 0;
        let boundary;
        while ((boundary = sseBoundary.exec(chunk))) {
          fragments.push(chunk.slice(start, boundary.index));
          start = sseBoundary.lastIndex;
          const message = fragments.join('').split(/\r?\n/)
            .filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
          fragments.length = 0;
          if (!message) continue;
          const frame = JSON.parse(message);
          if (frame.id === id && !frame.method) return frame;
        }
        const split = Math.max(start, chunk.length - 3);
        if (split > start) fragments.push(chunk.slice(start, split));
        tail = chunk.slice(split);
      }
      if (done) throw new Error(unsupported);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function initializeMcp(send) {
  const init = await send('initialize', { protocolVersion: versions[0], capabilities: {},
    clientInfo: { name: 'Claude Desktop SSH', version: '1.8.125' } }, 8000);
  if (!versions.includes(init.protocolVersion) || !init.capabilities?.tools) throw new Error(unsupported);
  return init.protocolVersion;
}

function localClient(send, close, privateValues, runtimeSecrets = new Set()) {
  const hidden = [...new Set(privateValues.filter(Boolean).flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))]
    .sort((a, b) => b.length - a.length);
  const clean = (text, key) => [...hidden, ...[...runtimeSecrets].flatMap((value) => [value, JSON.stringify(value).slice(1, -1)])].reduce((value, secret) =>
    value.replaceAll(secret, '[connector data hidden]'), redact(text, key));
  const containsPrivateBytes = (bytes, key) => {
    if ((key && bytes.includes(key)) || hidden.some((value) => bytes.includes(value))) return true;
    for (const token of runtimeSecrets) if (bytes.includes(token)) return true;
    const text = bytes.toString('utf8');
    return redact(text) !== text;
  };
  return { list: (cursor) => send('tools/list', cursor ? { cursor } : {}, 8000),
    call: (name, args) => send('tools/call', { name, arguments: args }, callCeiling), close, clean, containsPrivateBytes };
}

async function openWindowsStdioMcp(configuration, options) {
  const transport = openWindowsStdioTransport(configuration, options);
  try {
    await initializeMcp(transport.send);
    await transport.send('notifications/initialized', undefined, 8000);
    const secretEnv = Object.entries(configuration.env ?? {}).flatMap(([name, value]) =>
      /AUTH|TOKEN|PASSWORD|SECRET|KEY|CREDENTIAL/i.test(name) ? [value] : []);
    return localClient(transport.send, transport.close, [configuration.command, configuration.cwd, ...secretEnv]);
  } catch (error) { await transport.close(); throw error; }
}

// This transport uses the exact user-configured endpoint. Model input never provides an address or headers.
export async function openWindowsHttpMcp(configuration, { signal, allowed, fetcher = fetch, getToken }) {
  const url = windowsHttpMcpUrl(configuration);
  if (!url) throw new Error('This connector does not support native Windows SSH setup.');
  let version, session, sequence = 0;
  let closed = false, credential;
  const usedTokens = new Set();
  const discovery = AbortSignal.any([signal, AbortSignal.timeout(18000)]);
  const header = () => ({
    accept: 'application/json, text/event-stream',
    ...(credential && { authorization: 'Bearer ' + credential }),
    ...(version && { 'mcp-protocol-version': version }),
    ...(session && { 'mcp-session-id': session }),
  });
  async function send(method, params, timeout) {
    signal.throwIfAborted();
    if (closed || !allowed()) throw new Error(revoked);
    const notification = method.startsWith('notifications/');
    const id = notification ? undefined : ++sequence;
    const requestSignal = AbortSignal.any([method === 'tools/call' ? signal : discovery, AbortSignal.timeout(timeout)]);
    if (getToken) {
      credential = await getToken(url, requestSignal, allowed);
      if (credential) {
        if (typeof credential !== 'string' || !credential.trim() || /[^\x21-\x7e]/.test(credential) || usedTokens.size > 256) throw new McpAuthenticationRequired();
        usedTokens.add(credential);
      }
    }
    requestSignal.throwIfAborted();
    if (closed || !allowed()) throw new Error(revoked);
    const response = await fetcher(url, { method: 'POST', redirect: 'error', credentials: 'omit',
      signal: requestSignal,
      headers: { ...header(), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
    if (!response.ok || notification) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw new McpAuthenticationRequired(response.headers.get('www-authenticate') ?? '');
      if (response.ok && notification) return;
      throw new Error('The connector rejected the MCP request.');
    }
    const sessionId = response.headers.get('mcp-session-id');
    if (method === 'initialize' && sessionId !== null) {
      if (!/^[\x21-\x7e]{1,512}$/.test(sessionId)) { await response.body?.cancel(); throw new Error(unsupported); }
      session = sessionId;
    }
    const frame = await reply(response, id, method === 'tools/call' ? windowsMcpToolResultFrameLimit : maxBytes);
    if (!frame || frame.jsonrpc !== '2.0' || frame.id !== id || frame.method || !frame.result || frame.error) throw new Error(unsupported);
    return frame.result;
  }
  async function close() {
    if (closed) return;
    closed = true;
    if (session && allowed()) {
      // Only cooperation from the approved endpoint can cancel its own work.
      const response = await fetcher(url, { method: 'DELETE', redirect: 'error', credentials: 'omit', headers: header(),
        signal: AbortSignal.timeout(2000) }).catch(() => null);
      await response?.body?.cancel().catch(() => {});
    }
  }
  try {
    version = await initializeMcp(send);
    await send('notifications/initialized', undefined, 8000);
    return localClient(send, close, [url, session], usedTokens);
  } catch (error) { await close(); throw error; }
}

function windowsMcpResult(result, client, key) {
  const parts = Array.isArray(result.content) ? result.content : [];
  const text = parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n');
  // Structured fallback can repeat the base64 in an inline image. Forward the typed
  // result instead so that binary bytes are never copied into the textual history.
  const raw = text || (result.structuredContent !== undefined && !parts.some((part) => part?.type === 'image')
    ? JSON.stringify(result.structuredContent) : '');
  const cleaned = client.clean(raw.slice(0, maxBytes), key);
  const output = cleaned.length > 24000 ? cleaned.slice(0, 24000) + '\n[Output truncated]' : cleaned;
  const images = [];
  let omitted = false, remaining = documentBudget;
  for (const part of parts) {
    if (part?.type !== 'image') continue;
    const { data, mimeType } = part;
    if (images.length >= 8 || typeof data !== 'string' || data.length > Math.ceil(remaining / 3) * 4 || data.length % 4 !== 0) {
      omitted = true;
      continue;
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > remaining || bytes.toString('base64') !== data || !matchesImageHeader(mimeType, bytes) || client.containsPrivateBytes(bytes, key)) {
      omitted = true;
      continue;
    }
    remaining -= bytes.length;
    images.push({ type: 'image', source: { type: 'base64', media_type: mimeType, data } });
  }
  const description = [output, omitted && '[Some connector images were not forwarded.]'].filter(Boolean).join('\n');
  if (images.length) return { output: [...(description ? [{ type: 'text', text: description }] : []), ...images], failed: result.isError === true };
  return { output: description || 'The connector returned no supported content.', failed: result.isError === true || !output };
}

export async function discoverWindowsMcp(configurations, { key, signal, canUse, onUnavailable, fetcher, stdioStart, authorize, workspaceRoots }) {
  const entries = Object.entries(configurations).slice(0, 16);
  const opened = await Promise.all(entries.map(async ([id, configuration]) => {
    const allowed = () => canUse(id, configuration) === true;
    if (!/^[a-z][a-z0-9_-]{0,48}$/.test(id) || id.includes('__') || id.endsWith('_') || !allowed()) return;
    let client;
    try {
      client = configuration.type === 'stdio'
        ? await openWindowsStdioMcp(configuration, { signal, allowed, start: stdioStart, workspaceRoots })
        : await openWindowsHttpMcp(configuration, { signal, allowed, fetcher,
          ...(configuration.nativeOAuth && { getToken: (url, requestSignal) => authorize(id, url, requestSignal, allowed) }) });
      const tools = new Map(), cursors = new Set();
      let cursor;
      do {
        const page = await client.list(cursor);
        if (!Array.isArray(page.tools)) throw new Error(unsupported);
        for (const tool of page.tools) {
          if (tools.size >= maxTools) break;
          if (!tool || typeof tool.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) || tool.inputSchema?.type !== 'object') continue;
          const name = 'mcp__' + id + '__' + tool.name;
          const definition = { name, description: typeof tool.description === 'string' ? tool.description.slice(0, 2000) : '',
            input_schema: tool.inputSchema };
          const json = JSON.stringify(definition);
          if (json.length > 24000 || client.clean(json, key) !== json || tools.has(name)) continue;
          tools.set(name, { definition, call: async (args) => {
            if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid connector arguments.');
            const raw = JSON.stringify(args);
            if (raw.length > 12000 || client.clean(raw, key) !== raw) throw new Error('Invalid connector arguments.');
            if (!allowed()) throw new Error(revoked);
            let result;
            try { result = await client.call(tool.name, args); }
            catch {
              signal.throwIfAborted();
              return { failed: true, output: 'The connector did not confirm the result. It may have performed the action. Check the outcome before attempting it again.' };
            }
            signal.throwIfAborted();
            if (!allowed()) return { failed: true, output: 'Access to this connector was revoked before the result could be used.' };
            return windowsMcpResult(result, client, key);
          } });
        }
        cursor = page.nextCursor;
        if (typeof cursor !== 'string' || !cursor || cursor.length > 1024 || cursors.has(cursor) || cursors.size >= 7) break;
        cursors.add(cursor);
      } while (tools.size < maxTools);
      return { tools, close: client.close };
    } catch (error) {
      await client?.close();
      if (!signal.aborted && allowed()) onUnavailable(id, error instanceof McpAuthenticationRequired || error.message.startsWith('Вход в коннектор') ? 'auth' : 'unavailable');
    }
  }));
  const clients = opened.filter(Boolean);
  return { tools: new Map(clients.flatMap(({ tools }) => [...tools]).slice(0, maxTools)),
    close: () => Promise.all(clients.map((client) => client.close())) };
}
