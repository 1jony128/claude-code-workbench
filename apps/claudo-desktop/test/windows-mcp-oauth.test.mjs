import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { McpAuthenticationRequired, connectWindowsMcpOAuth, createWindowsMcpTokenAccess } from '../windows-mcp-oauth.mjs';
import { discoverWindowsMcp } from '../windows-ssh-mcp.mjs';

const resource = 'https://mcp.example.test/api';
const issuer = 'https://accounts.example.test/tenant';
const tokenEndpoint = 'https://accounts.example.test/token';
const accessToken = 'fixture-oauth-access-token';
const refreshToken = 'fixture-oauth-refresh-token';
const challenge = new McpAuthenticationRequired('Bearer resource_metadata="https://mcp.example.test/info", scope="files:read"');
const documentId = 'https://app.example.test/oauth/client.json';

function oauthFixture({ signedResource = resource, advertisedIssuer = issuer } = {}) {
  const calls = [];
  let auth;
  const fetcher = async (target, options) => {
    calls.push(target);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    if (target === 'https://mcp.example.test/info') {
      return Response.json({ resource: signedResource, authorization_servers: [advertisedIssuer], scopes_supported: ['all-files'] });
    }
    if (target === 'https://accounts.example.test/.well-known/oauth-authorization-server/tenant') {
      return new Response(null, { status: 404 });
    }
    if (target === 'https://accounts.example.test/.well-known/openid-configuration/tenant') {
      return Response.json({ issuer, authorization_endpoint: 'https://accounts.example.test/authorize',
        token_endpoint: tokenEndpoint, registration_endpoint: 'https://accounts.example.test/register',
        code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true,
        token_endpoint_auth_methods_supported: ['none'] });
    }
    if (target.endsWith('/register')) {
      const client = JSON.parse(options.body);
      assert.equal(client.token_endpoint_auth_method, 'none');
      assert.match(client.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      return Response.json({ client_id: 'fixture-client', token_endpoint_auth_method: 'none' });
    }
    assert.equal(target, tokenEndpoint);
    assert.equal(options.headers.authorization, undefined);
    assert.equal(options.body.get('code'), 'fixture-approved-code');
    assert.equal(options.body.get('resource'), resource);
    assert.equal(options.body.get('redirect_uri'), auth.searchParams.get('redirect_uri'));
    const pkce = createHash('sha256').update(options.body.get('code_verifier')).digest('base64url');
    assert.equal(pkce, auth.searchParams.get('code_challenge'));
    return Response.json({ token_type: 'Bearer', access_token: accessToken, refresh_token: refreshToken, expires_in: 3600 });
  };
  async function openBrowser(url) {
    auth = new URL(url);
    assert.equal(auth.origin, 'https://accounts.example.test');
    assert.equal(auth.searchParams.get('resource'), resource);
    assert.equal(auth.searchParams.get('scope'), 'files:read');
    const callback = new URL(auth.searchParams.get('redirect_uri'));
    callback.searchParams.set('state', 'not-the-current-state');
    callback.searchParams.set('code', 'not-approved');
    assert.equal((await fetch(callback)).status, 400);
    callback.searchParams.set('state', auth.searchParams.get('state'));
    callback.searchParams.set('code', 'fixture-approved-code');
    callback.searchParams.set('iss', issuer);
    assert.equal((await fetch(callback)).status, 200);
  }
  return { calls, fetcher, openBrowser };
}

test('Windows OAuth uses discovery, DCR, a real localhost callback, state and PKCE', { timeout: 5000 }, async () => {
  const { calls, fetcher, openBrowser } = oauthFixture();
  const record = await connectWindowsMcpOAuth({ url: resource, challenge, fetcher, openBrowser,
    signal: new AbortController().signal, confirm: async (target) => {
      assert.deepEqual(target, { issuer: 'https://accounts.example.test', authorization: 'https://accounts.example.test',
        token: 'https://accounts.example.test', registration: 'https://accounts.example.test', scope: 'files:read' });
      assert.equal(calls.length, 3, 'Do not register or open a browser before consent.');
      return true;
    } });
  assert.equal(record.resource, resource);
  assert.equal(record.accessToken, accessToken);
  assert.equal(record.refreshToken, refreshToken);
  assert.equal(calls.at(-1), tokenEndpoint);
});

test('Windows OAuth signs in with a published Client ID Metadata Document without DCR', { timeout: 5000 }, async () => {
  const calls = [];
  let browser;
  const record = await connectWindowsMcpOAuth({ url: resource, challenge, client: { clientId: documentId },
    signal: AbortSignal.timeout(4500),
    confirm(target) { assert.equal(target.metadataDocument, documentId); return true; },
    async fetcher(target, options) {
      calls.push(target);
      if (target.endsWith('/info')) return Response.json({ resource, authorization_servers: [issuer] });
      if (target.includes('/.well-known/')) return Response.json({ issuer, authorization_endpoint: 'https://accounts.example.test/authorize',
        token_endpoint: tokenEndpoint, code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true });
      assert.equal(target, tokenEndpoint, 'The authorization server, not the desktop app, fetches the public document');
      assert.equal(options.body.get('client_id'), documentId);
      assert.equal(options.body.get('client_secret'), null);
      assert.equal(options.body.get('resource'), resource);
      assert.equal(options.body.get('redirect_uri'), browser.searchParams.get('redirect_uri'));
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), browser.searchParams.get('code_challenge'));
      return Response.json({ token_type: 'Bearer', access_token: accessToken, refresh_token: refreshToken });
    },
    async openBrowser(url) {
      browser = new URL(url);
      assert.equal(browser.searchParams.get('client_id'), documentId);
      const callback = new URL(browser.searchParams.get('redirect_uri'));
      assert.equal(callback.href, 'http://127.0.0.1:17321/callback');
      callback.searchParams.set('state', browser.searchParams.get('state'));
      callback.searchParams.set('code', 'document-code');
      assert.equal((await fetch(callback)).status, 200);
    },
  });
  assert.equal(record.method, 'none');
  assert.equal(record.clientId, documentId);
  assert.equal(record.accessToken, accessToken);
  assert.equal(calls.length, 3);
});

test('Windows OAuth rejects unapproved metadata documents before registration or browser sign-in', async () => {
  for (const [client, supported, error, expectedCalls] of [
    [{ clientId: 'https://127.0.0.1/auth.json' }, true, /публичный HTTPS/, 0],
    [{ clientId: documentId + '?password=hidden' }, true, /без параметров/, 0],
    [{ clientId: documentId, secret: 'example-secret' }, true, /Client Secret пустым/, 0],
    [{ clientId: documentId }, false, /не поддерживает HTTPS-документ/, 2],
    [undefined, true, /Вставьте HTTPS-адрес/, 2],
  ]) {
    let calls = 0;
    await assert.rejects(connectWindowsMcpOAuth({ url: resource, challenge, client, signal: AbortSignal.timeout(2000),
      confirm: () => assert.fail('Unexpected consent'),
      openBrowser: () => assert.fail('Unexpected browser navigation'),
      fetcher: async (target) => {
        calls++;
        if (target.endsWith('/info')) return Response.json({ resource, authorization_servers: [issuer] });
        if (target.includes('/.well-known/')) return Response.json({ issuer, authorization_endpoint: 'https://accounts.example.test/authorize',
          token_endpoint: tokenEndpoint, code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: supported });
        assert.fail('Do not fetch a client document or register a client here');
      },
    }), error);
    assert.equal(calls, expectedCalls);
  }
});

test('Windows OAuth refuses an unrelated resource and HTTP or local issuers before browser sign-in', async () => {
  for (const settings of [
    { signedResource: 'https://other.example.test/api' }, { advertisedIssuer: 'http://accounts.example.test' },
    { advertisedIssuer: 'https://127.0.0.1' }, { advertisedIssuer: 'https://claude.ai' },
  ]) {
    const { calls, fetcher } = oauthFixture(settings);
    await assert.rejects(connectWindowsMcpOAuth({ url: resource, challenge, fetcher,
      signal: new AbortController().signal, confirm: () => assert.fail('Unexpected consent'),
      openBrowser: () => assert.fail('Unexpected browser navigation') }), /неподдерживаемые настройки/);
    assert.deepEqual(calls, ['https://mcp.example.test/info']);
  }
  const { fetcher, calls } = oauthFixture();
  assert.equal(await connectWindowsMcpOAuth({ url: resource, challenge, fetcher, signal: new AbortController().signal,
    confirm: () => false, openBrowser: () => assert.fail('Unexpected browser navigation') }), null);
  assert.equal(calls.length, 3);
});

test('Windows OAuth refreshes once across concurrent requests, pins the resource and stops on revoked access', async () => {
  const signal = new AbortController().signal;
  let stored = { resource, tokenEndpoint, method: 'none', clientId: 'fixture-client', accessToken, refreshToken, expiresAt: 0 };
  let requests = 0, released;
  const decision = new Promise((resolve) => { released = resolve; });
  let allowed = true;
  const authorize = createWindowsMcpTokenAccess({ read: () => stored, write: (_id, record) => { stored = record; },
    fetcher: async (where, options) => {
      requests++;
      assert.equal(where, tokenEndpoint);
      assert.equal(options.body.get('refresh_token'), refreshToken);
      assert.equal(options.body.get('resource'), resource);
      await decision;
      return Response.json({ token_type: 'bearer', access_token: 'fixture-new-access-token', refresh_token: 'fixture-new-refresh-token', expires_in: 900 });
    } });
  await assert.rejects(authorize('fixture', 'https://other.example.test/api', signal, () => allowed));
  const first = authorize('fixture', resource, signal, () => allowed);
  const second = authorize('fixture', resource, signal, () => allowed);
  released();
  assert.deepEqual(await Promise.all([first, second]), Array(2).fill('fixture-new-access-token'));
  assert.equal(requests, 1);
  assert.equal(stored.refreshToken, 'fixture-new-refresh-token');
  allowed = false;
  await assert.rejects(authorize('fixture', resource, signal, () => allowed));
  assert.equal(requests, 1);
});

test('Windows connector only sends OAuth credentials to its endpoint and scrubs echoed tokens', async () => {
  const signal = new AbortController().signal;
  const configuration = { type: 'http', url: resource, nativeOAuth: true };
  const clients = await discoverWindowsMcp({ fixture: configuration }, { signal, key: '', canUse: () => true,
    onUnavailable: () => assert.fail('The authenticated connector should be available'),
    authorize(id, url) {
      assert.equal(id, 'fixture'); assert.equal(url, resource); return accessToken;
    },
    fetcher: async (target, options) => {
      assert.equal(target, resource);
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.authorization, 'Bearer ' + accessToken);
      const { method, id } = JSON.parse(options.body);
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      const result = method === 'initialize' ? { protocolVersion: '2025-11-25', capabilities: { tools: {} } } :
        method === 'tools/list' ? { tools: [{ name: 'good', inputSchema: { type: 'object' } },
          { name: 'bad', description: accessToken, inputSchema: { type: 'object' } }] } :
          { content: [{ type: 'text', text: 'echo:' + accessToken }] };
      return Response.json({ jsonrpc: '2.0', id, result });
    },
  });
  assert.deepEqual([...clients.tools.keys()], ['mcp__fixture__good']);
  assert.deepEqual(await clients.tools.get('mcp__fixture__good').call({}), { failed: false, output: 'echo:[connector data hidden]' });
  await clients.close();
});

test('Stopping one SSH chat does not lose a rotated token for another authorized chat', async () => {
  let stored = { resource, tokenEndpoint, method: 'none', clientId: 'fixture-client', accessToken, refreshToken, expiresAt: 0 };
  let release;
  const response = new Promise((resolve) => { release = resolve; });
  let count = 0;
  let installed = true;
  const authorize = createWindowsMcpTokenAccess({ read: () => stored, write: (_, record) => { stored = record; },
    fetcher: async (_, options) => {
      count++;
      await response;
      assert.equal(options.signal.aborted, false);
      return Response.json({ token_type: 'bearer', access_token: 'rotated', refresh_token: 'rotated-refresh', expires_in: 900 });
    } });
  const firstChat = new AbortController();
  const first = authorize('fixture', resource, firstChat.signal, () => !firstChat.signal.aborted, () => installed);
  const second = authorize('fixture', resource, new AbortController().signal, () => true, () => installed);
  firstChat.abort();
  await assert.rejects(first, { name: 'AbortError' });
  release();
  assert.equal(await second, 'rotated');
  assert.equal(stored.refreshToken, 'rotated-refresh');
  assert.equal(count, 1);
  stored.expiresAt = 0;
  const disconnected = authorize('fixture', resource, new AbortController().signal, () => true, () => installed);
  installed = false;
  await assert.rejects(disconnected, /истёк/);
});

test('A registered client exchanges its secret only with the approved token endpoint', { timeout: 5000 }, async (t) => {
  const calls = [];
  const clientSecret = 'registered-client-secret';
  const record = await connectWindowsMcpOAuth({ url: resource, challenge, client: { clientId: 'registered-client', secret: clientSecret },
    signal: new AbortController().signal, confirm: async (target) => {
      assert.equal(target.registration, false);
      assert.equal(target.token, 'https://accounts.example.test');
      return true;
    },
    fetcher: async (target, options) => {
      calls.push(target);
      if (target.endsWith('/info')) return Response.json({ resource, authorization_servers: [issuer] });
      if (target.includes('/.well-known/')) return Response.json({ issuer, authorization_endpoint: 'https://accounts.example.test/authorize',
        token_endpoint: tokenEndpoint, code_challenge_methods_supported: ['S256'] });
      assert.equal(target, tokenEndpoint);
      assert.equal(options.headers.authorization, 'Basic ' + Buffer.from('registered-client:' + clientSecret).toString('base64'));
      assert.equal(options.body.get('client_secret'), null);
      return Response.json({ token_type: 'bearer', access_token: accessToken, refresh_token: refreshToken });
    },
    async openBrowser(url) {
      assert.doesNotMatch(url, /registered-client-secret/);
      const original = new URL(url);
      const callback = new URL(original.searchParams.get('redirect_uri'));
      assert.equal(callback.origin, 'http://localhost:17321');
      callback.searchParams.set('state', original.searchParams.get('state'));
      callback.searchParams.set('code', 'registered-code');
      assert.equal((await fetch(callback)).status, 200);
    },
  }).catch((error) => {
    if (error.code !== 'EADDRINUSE') throw error;
    t.skip('The registered OAuth callback port is in use.');
  });
  if (!record) return;
  assert.equal(record.accessToken, accessToken);
  assert.ok(calls.every((target) => !target.includes('/register')));
});
