import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';

const maxBody = 128 * 1024;
const invalid = 'OAuth-сервер вернул неподдерживаемые настройки.';
const reauth = 'Вход в коннектор истёк. Подключите его заново.';

export class McpOAuthConfigurationError extends Error {}

export class McpAuthenticationRequired extends Error {
  constructor(challenge = '') {
    super('The connector requires authentication.');
    const bearer = /(?:^|,\s*)Bearer\s+([^\r\n]{0,8192})/i.exec(challenge)?.[1] ?? '';
    // Values we use are either an HTTPS URI or space-separated RFC 6749 scope tokens.
    this.metadata = /(?:^|,\s*)resource_metadata\s*=\s*"([^"\\]+)"/i.exec(bearer)?.[1];
    this.scope = /(?:^|,\s*)scope\s*=\s*"([^"\\]+)"/i.exec(bearer)?.[1];
  }
}

function https(value) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error(invalid);
  const url = new URL(value);
  const host = url.hostname.replace(/\.$/, '').toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
      !host.includes('.') || isIP(host.replace(/^\[|\]$/g, '')) || /(^|\.)(localhost|local|internal|anthropic\.com|claude\.ai|claude\.com)$/.test(host)) {
    throw new Error(invalid);
  }
  return url;
}

function consistentResource(value, target) {
  const canon = (url) => url.pathname === '/' && !url.search ? url.origin : url.href;
  return canon(https(value)) === canon(target);
}

function secret(value, maximum = 8192) {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\x00-\x20\x7f]/.test(value);
}

export function windowsMcpClientMetadataUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return undefined;
  try {
    const url = https(value);
    if (secret(value, 512) && value === url.href && !value.includes('?') &&
        !value.includes('#') && url.pathname !== '/') return value;
  } catch { /* Report a fixed error without reflecting an invalid URL. */ }
  throw new McpOAuthConfigurationError('Укажите публичный HTTPS-адрес документа OAuth без параметров.');
}

function scopeOf(value) {
  const scopes = Array.isArray(value) ? value : typeof value === 'string' ? value.trim().split(/ +/) : [];
  if (scopes.length > 64 || scopes.some((scope) => typeof scope !== 'string' || !/^[\x21\x23-\x5b\x5d-\x7e]{1,256}$/.test(scope))) throw new Error(invalid);
  return [...new Set(scopes)].join(' ');
}

async function jsonCall(fetcher, endpoint, signal, options = {}) {
  const response = await fetcher(endpoint.href, { ...options, redirect: 'error', credentials: 'omit',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status };
  }
  if (!response.body) throw new Error(invalid);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBody) throw new Error(invalid);
      chunks.push(value);
    }
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(invalid);
    return { status: response.status, value };
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function metadata(fetcher, addresses, signal) {
  for (const address of [...new Set(addresses)]) {
    const { value, status } = await jsonCall(fetcher, https(address), signal);
    if (value) return value;
    if (status !== 404 && status !== 405) throw new Error(invalid);
  }
  throw new Error(invalid);
}

async function discover(fetcher, resource, challenge, signal) {
  const wellKnown = resource.origin + '/.well-known/oauth-protected-resource';
  const addresses = challenge.metadata ? [https(challenge.metadata).href] : [wellKnown + resource.pathname.replace(/\/$/, ''), wellKnown];
  const info = await metadata(fetcher, addresses, signal);
  if (!consistentResource(info.resource, resource) || !Array.isArray(info.authorization_servers) || !info.authorization_servers.length) throw new Error(invalid);
  const issuer = https(info.authorization_servers[0]);
  if (issuer.search) throw new Error(invalid);
  const path = issuer.pathname.replace(/\/$/, '');
  const server = await metadata(fetcher, [
    issuer.origin + '/.well-known/oauth-authorization-server' + path,
    issuer.origin + '/.well-known/openid-configuration' + path,
    issuer.origin + path + '/.well-known/openid-configuration',
  ], signal);
  if (!consistentResource(server.issuer, issuer) || !server.code_challenge_methods_supported?.includes('S256')) throw new Error(invalid);
  const authorization = https(server.authorization_endpoint);
  const token = https(server.token_endpoint);
  const registration = server.registration_endpoint ? https(server.registration_endpoint) : null;
  const authMethods = Array.isArray(server.token_endpoint_auth_methods_supported) ? server.token_endpoint_auth_methods_supported : ['client_secret_basic'];
  return { issuer, authorization, token, registration, authMethods, acceptsMetadataDocument: server.client_id_metadata_document_supported === true,
    scope: challenge.scope === undefined ? scopeOf(info.scopes_supported) : scopeOf(challenge.scope),
    requireResponseIssuer: server.authorization_response_iss_parameter_supported === true, google: issuer.hostname === 'accounts.google.com' };
}

async function callbackReceiver({ port, localhost, state, signal }) {
  signal.throwIfAborted();
  const hostname = localhost ? 'localhost' : '127.0.0.1';
  let resolveCode, rejectCode, address;
  const code = new Promise((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  void code.catch(() => {});
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('connection', 'close');
    res.setHeader('referrer-policy', 'no-referrer');
    let query;
    try {
      if (!address || req.method !== 'GET' || req.headers.host !== address.host || !req.url?.startsWith('/callback?') || req.url.length > 16384) throw new Error();
      const url = new URL(req.url, address);
      if (url.pathname !== '/callback' || url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== state) throw new Error();
      query = url.searchParams;
    } catch { res.writeHead(400).end('Недействительный ответ OAuth.'); return; }
    if (query.has('error') || query.getAll('code').length !== 1 || !secret(query.get('code')) || query.getAll('iss').length > 1) {
      res.writeHead(400).end('Вход не подтверждён. Вернитесь в приложение.');
      rejectCode(new Error('Вход в коннектор не подтверждён.'));
      return;
    }
    res.end('Ответ получен. Вернитесь в приложение.');
    resolveCode({ value: query.get('code'), issuer: query.get('iss') });
  });
  const close = () => {
    signal.removeEventListener('abort', stop);
    server.closeAllConnections();
    server.close();
  };
  const stop = () => { rejectCode(signal.reason); close(); };
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: '127.0.0.1', exclusive: true }, resolve);
  });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) { stop(); signal.throwIfAborted(); }
  address = new URL('http://' + hostname + ':' + server.address().port + '/callback');
  return { uri: address.href, code, close };
}

function tokenRecord(value, previous, now) {
  if (!value || typeof value.token_type !== 'string' || value.token_type.toLowerCase() !== 'bearer' ||
      !secret(value.access_token) || (value.refresh_token !== undefined && !secret(value.refresh_token))) throw new Error(reauth);
  const seconds = Number.isSafeInteger(value.expires_in) && value.expires_in > 0 ? Math.min(value.expires_in, 31_536_000) : null;
  return { ...previous, accessToken: value.access_token, refreshToken: value.refresh_token ?? previous.refreshToken,
    expiresAt: seconds === null ? null : now + seconds * 1000 };
}

async function tokens(record, parameters, signal, fetcher) {
  const form = new URLSearchParams({ ...parameters, resource: record.resource });
  const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (record.method === 'client_secret_basic') {
    const encode = (value) => new URLSearchParams({ x: value }).toString().slice(2);
    headers.authorization = 'Basic ' + Buffer.from(encode(record.clientId) + ':' + encode(record.secret)).toString('base64');
  } else {
    form.set('client_id', record.clientId);
    if (record.method === 'client_secret_post') form.set('client_secret', record.secret);
  }
  const { value } = await jsonCall(fetcher, https(record.tokenEndpoint), signal, { method: 'POST', headers, body: form });
  return tokenRecord(value, record, Date.now());
}

export async function connectWindowsMcpOAuth({ url, challenge, client, signal, confirm, openBrowser, fetcher = fetch }) {
  const resource = https(url);
  const metadataDocument = windowsMcpClientMetadataUrl(client?.clientId);
  if (metadataDocument && (client.secret || client.google)) throw new McpOAuthConfigurationError('Для HTTPS-документа OAuth оставьте Client Secret пустым.');
  const server = await discover(fetcher, resource, challenge, signal);
  if (metadataDocument && !server.acceptsMetadataDocument) throw new McpOAuthConfigurationError('Сервер не поддерживает HTTPS-документ OAuth. Используйте зарегистрированный Client ID или автоматическую регистрацию.');
  if (!client && !server.registration) throw new McpOAuthConfigurationError(server.acceptsMetadataDocument
    ? 'Серверу нужен OAuth Client ID. Вставьте HTTPS-адрес вашего документа OAuth или зарегистрированный Client ID.'
    : 'Сервер требует заранее зарегистрированный OAuth Client ID.');
  // The catalog's Google client credentials must never be sent to a different issuer, even if an endpoint claims them.
  if (client?.google && (!server.google || !['oauth2.googleapis.com', 'accounts.google.com'].includes(server.token.hostname))) throw new Error(invalid);
  if (!await confirm({ issuer: server.issuer.origin, authorization: server.authorization.origin,
    token: server.token.origin, registration: !client && server.registration?.origin, scope: server.scope,
    ...(metadataDocument && { metadataDocument }) })) return null;
  const controller = AbortSignal.any([signal, AbortSignal.timeout(180000)]);
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const listener = await callbackReceiver({ port: client ? 17321 : 0, localhost: Boolean(client) && !metadataDocument, state, signal: controller });
  try {
    let identity = client;
    if (!identity) {
      const { value } = await jsonCall(fetcher, server.registration, controller, { method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ client_name: 'Claude Desktop SSH', redirect_uris: [listener.uri],
          grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
      if (!value || value.client_secret || (value.token_endpoint_auth_method && value.token_endpoint_auth_method !== 'none')) throw new Error(invalid);
      identity = { clientId: value.client_id };
    }
    if (!secret(identity.clientId, 512) || (identity.secret && !secret(identity.secret, 512))) throw new Error(invalid);
    const method = !identity.secret ? 'none' : server.authMethods.includes('client_secret_post') ? 'client_secret_post' : 'client_secret_basic';
    if (identity.secret && !server.authMethods.includes(method)) throw new Error(invalid);
    const authorization = new URL(server.authorization);
    const fields = { response_type: 'code', client_id: identity.clientId, redirect_uri: listener.uri, state,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: resource.href,
      ...(server.scope && { scope: server.scope }), ...(server.google && { access_type: 'offline', prompt: 'consent' }) };
    for (const [key, value] of Object.entries(fields)) authorization.searchParams.set(key, value);
    controller.throwIfAborted();
    await openBrowser(authorization.href);
    const response = await listener.code;
    if (server.requireResponseIssuer || response.issuer !== null) {
      if (!consistentResource(response.issuer, server.issuer)) throw new Error(invalid);
    }
    return await tokens({ resource: resource.href, tokenEndpoint: server.token.href, clientId: identity.clientId,
      secret: identity.secret, method }, { grant_type: 'authorization_code', code: response.value,
      redirect_uri: listener.uri, code_verifier: verifier }, controller, fetcher);
  } finally { listener.close(); }
}

async function waitForToken(task, signal) {
  signal.throwIfAborted();
  let stop;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', stop); }
}

export function createWindowsMcpTokenAccess({ read, write, fetcher = fetch }) {
  const refreshes = new Map();
  return async function authorize(id, url, signal, current, registered = current) {
    signal.throwIfAborted();
    if (!current()) throw new Error(reauth);
    const previous = read(id);
    if (!previous) return;
    if (previous.resource !== url || !secret(previous.accessToken)) throw new Error(reauth);
    if (previous.expiresAt === null || previous.expiresAt > Date.now() + 30000) return previous.accessToken;
    if (!secret(previous.refreshToken)) throw new Error(reauth);
    let task = refreshes.get(id);
    if (!task) {
      // Rotation belongs to the installation, not whichever chat requested a token first.
      task = tokens(previous, { grant_type: 'refresh_token', refresh_token: previous.refreshToken }, AbortSignal.timeout(10000), fetcher)
        .then((updated) => {
          if (!registered() || read(id)?.refreshToken !== previous.refreshToken) throw new Error(reauth);
          write(id, updated);
          return updated;
        }).finally(() => refreshes.delete(id));
      refreshes.set(id, task);
    }
    const next = await waitForToken(task, signal);
    signal.throwIfAborted();
    if (!current() || next.resource !== url) throw new Error(reauth);
    return next.accessToken;
  };
}
