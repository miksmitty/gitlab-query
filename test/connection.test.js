const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const { normalizeUrl, normalizeToken, classifyToken, applyBody, writeSettings, loadSettings } = require('../lib/settings');
const { chooseProxy, noProxyMatch } = require('../lib/net');
const { testConnection } = require('../lib/connect');
const { parseEpicRef, gl, resetAuthStyle, safeRedirect } = require('../lib/gitlab');

const TOKEN = 'local-test-token-value1';
const root = path.join(__dirname, '..');

function send(res, status, body, headers) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json', ...headers });
  res.end(payload);
}

function startHttp(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      hits.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      handler(req, res, hits.at(-1));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, hits, port, url: `http://127.0.0.1:${port}` });
    });
  });
}

function close(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    const done = () => resolve();
    const timer = setTimeout(done, 500);
    try {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => { clearTimeout(timer); done(); });
    } catch { clearTimeout(timer); done(); }
  });
}

function gitlab({ token = TOKEN, scopes = ['read_api', 'read_user'], user = { name: 'Ann Lee', username: 'ann' }, plan = 'ultimate', selfStatus = 200, bearerOnly = false, expiresAt = '2027-06-01' } = {}) {
  return (req, res) => {
    const authed = (!bearerOnly && req.headers['private-token'] === token) || req.headers.authorization === `Bearer ${token}`;
    if (req.url.startsWith('/api/v4/metadata') || req.url.startsWith('/api/v4/version')) {
      return send(res, 200, { version: '17.8.1', revision: 'abc', enterprise: true, plan });
    }
    if (!authed) return send(res, 401, { message: '401 Unauthorized' });
    if (req.url.startsWith('/api/v4/personal_access_tokens/self')) {
      if (selfStatus === 403) {
        return send(res, 403, { error: 'insufficient_scope', error_description: 'The request requires higher privileges than provided by the access token.', scope: 'api read_api' }, { 'www-authenticate': 'Bearer realm="GitLab", error="insufficient_scope", scope="api read_api"' });
      }
      if (selfStatus !== 200) return send(res, selfStatus, { message: 'Token is expired. You can either do re-authorization or token refresh.' });
      return send(res, 200, { id: 4, name: 'gitlab-query', revoked: false, active: true, scopes, user_id: 1, expires_at: expiresAt });
    }
    if (req.url.startsWith('/api/v4/user')) {
      if (!scopes.includes('read_user') && !scopes.includes('api')) return send(res, 403, { error: 'insufficient_scope', scope: 'read_user' });
      return send(res, 200, { id: 1, ...user });
    }
    return send(res, 404, { message: '404 Not found' });
  };
}

describe('gitlab connection setup', { concurrency: 1 }, () => {
  const servers = [];
  const envBackup = {};
  const envKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];

  before(() => {
    for (const key of envKeys) {
      envBackup[key] = process.env[key];
      delete process.env[key];
    }
  });
  after(async () => {
    for (const key of envKeys) {
      if (envBackup[key] == null) delete process.env[key];
      else process.env[key] = envBackup[key];
    }
    await Promise.all(servers.splice(0).map(close));
  });

  async function listen(handler) {
    const started = await startHttp(handler);
    servers.push(started.server);
    return started;
  }

  test('normalizes epic links, api paths, and missing schemes', () => {
    const epic = normalizeUrl('https://gitlab.example.com/groups/acme/sub/-/epics/12');
    assert.equal(epic.url, 'https://gitlab.example.com');
    assert.match(epic.notes.join(' '), /epic link/);

    const sub = normalizeUrl('https://git.example.com/gitlab/groups/acme/-/epics/3');
    assert.equal(sub.url, 'https://git.example.com/gitlab');

    const api = normalizeUrl('https://gitlab.example.com/gitlab/api/v4/');
    assert.equal(api.url, 'https://gitlab.example.com/gitlab');

    const bare = normalizeUrl('gitlab.example.com');
    assert.equal(bare.url, 'https://gitlab.example.com');
    assert.match(bare.notes.join(' '), /https/);

    assert.match(normalizeUrl('https://user:pass@gitlab.example.com').error, /token field/);
    assert.match(normalizeUrl('').error, /GitLab address/);
  });

  test('classifies tokens and cleans pasted values', () => {
    const accessSample = 'glpat-' + 'abcdefghijklmnopqrst';
    const pasted = normalizeToken('  Bearer ' + accessSample + '\n');
    assert.equal(pasted.token, accessSample);
    assert.equal(classifyToken(pasted.token).ok, true);

    const curl = normalizeToken('curl --header "PRIVATE-TOKEN: gldt-abcdefghijklmnopqrst" https://gitlab.example.com');
    assert.equal(curl.token, 'gldt-abcdefghijklmnopqrst');
    const rejected = classifyToken(curl.token);
    assert.equal(rejected.ok, false);
    assert.match(rejected.fix, /deploy token/);
    assert.match(rejected.fix, /read_api/);

    assert.equal(classifyToken('glrt-abcdefghijklmnopqrst').ok, false);
    assert.equal(classifyToken('glrtr-abcdefghijklmnopqrst').ok, false);
    assert.equal(classifyToken('glptt-abcdefghijklmnopqrst').ok, false);
    assert.equal(classifyToken('glcbt-abcdefghijklmnopqrst').ok, false);
    assert.match(classifyToken('https://gitlab.example.com').fix, /URL field/);
    assert.equal(classifyToken('short-token').ok, false);
    assert.equal(classifyToken('legacy-token-without-prefix-20').ok, true);
    assert.equal(classifyToken('').kind, 'missing');
  });

  test('respects NO_PROXY and does not proxy loopback unless asked', () => {
    assert.equal(noProxyMatch('gitlab.internal', '.internal,localhost'), true);
    assert.equal(noProxyMatch('gitlab.example.com', 'localhost'), false);
    process.env.HTTPS_PROXY = 'http://proxy.example:8080';
    assert.equal(chooseProxy('http://127.0.0.1:9/api', '').proxy, null);
    assert.equal(chooseProxy('https://gitlab.example.com/api', '').proxy.host, 'proxy.example:8080');
    assert.equal(chooseProxy('https://gitlab.example.com/api', 'direct').proxy, null);
    process.env.NO_PROXY = 'gitlab.example.com';
    assert.equal(chooseProxy('https://gitlab.example.com/api', '').proxy, null);
    delete process.env.HTTPS_PROXY;
    delete process.env.NO_PROXY;
  });

  test('keeps a saved token and proxy password when the form leaves them blank', () => {
    const current = { url: 'https://gitlab.example.com', token: TOKEN, caFile: '', proxy: 'http://user:s3cret@proxy.example:8080' };
    const merged = applyBody(current, { url: 'https://gitlab.example.com/groups/acme/-/epics/4', token: '', caFile: '' });
    assert.equal(merged.settings.url, 'https://gitlab.example.com');
    assert.equal(merged.settings.token, TOKEN);
    assert.equal(merged.settings.proxy, current.proxy);
    assert.equal(merged.settings.caFile, '');
    assert.match(applyBody(current, { token: TOKEN, caFile: 'company.pem' }).error, /not read/i);
    assert.match(applyBody(current, { token: '', proxy: 'http://evil.example:8080' }).error, /paste the personal access token again/i);
    assert.equal(applyBody(current, { token: TOKEN, proxy: 'http://evil.example:8080' }).settings.token, TOKEN);
    assert.match(applyBody(current, { token: TOKEN, caFile: '/etc/passwd' }).error, /not read/i);
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
    assert.equal(applyBody(current, { token: '', caFile: pem }).settings.caFile, pem);
    assert.match(applyBody(current, { token: 'gldt-abcdefghijklmnopqrst' }).error, /deploy token/);

    const file = path.join(os.tmpdir(), `gitlab-query-env-${process.pid}.env`);
    writeSettings({ ...current, url: 'https://gitlab.example.com' }, file);
    const loaded = loadSettings(file, {});
    assert.equal(loaded.token, TOKEN);
    assert.equal(loaded.proxy, current.proxy);
    fs.unlinkSync(file);
  });

  test('parseEpicRef allows a subpath and rejects a different host', () => {
    assert.deepEqual(parseEpicRef('https://git.example.com/gitlab/groups/acme/sub/-/epics/9', 'https://git.example.com/gitlab'), { group: 'acme/sub', iid: 9 });
    assert.deepEqual(parseEpicRef('https://git.example.com/groups/acme/sub/-/work_items/4', 'https://git.example.com'), { group: 'acme/sub', iid: 4 });
    assert.deepEqual(parseEpicRef('https://git.example.com/acme/sub/-/epics/4', 'https://git.example.com'), { group: 'acme/sub', iid: 4 });
    assert.throws(() => parseEpicRef('https://other.example.com/groups/acme/-/epics/9', 'https://git.example.com'), /other\.example\.com/);
    assert.deepEqual(parseEpicRef('acme/sub&9'), { group: 'acme/sub', iid: 9 });
    assert.equal(safeRedirect('http://gitlab.example.com/api/v4/metadata', 'https://gitlab.example.com/api/v4/metadata'), true);
    assert.equal(safeRedirect('http://127.0.0.1:1111/api/v4/metadata', 'http://127.0.0.1:2222/steal'), false);
    assert.equal(safeRedirect('https://gitlab.example.com/api/v4/metadata', 'http://gitlab.example.com/api/v4/metadata'), false);
  });

  test('connects with a read_api token and does not echo it', async () => {
    const fake = await listen(gitlab());
    const result = await testConnection({ url: `${fake.url}/groups/acme/-/epics/1`, token: `Bearer ${TOKEN}\n`, caFile: '', proxy: '' });
    assert.equal(result.ok, true);
    assert.equal(result.url, fake.url);
    assert.equal(result.user, 'Ann Lee');
    assert.equal(result.username, 'ann');
    assert.equal(result.version, '17.8.1');
    assert.equal(result.tokenSent, true);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
    assert.ok(result.checks.some((item) => item.id === 'scope' && item.status === 'ok'));
    assert.equal(fake.hits[0].headers['private-token'], undefined);
  });

  test('does not send a deploy token, a short token, or a token to a sign-in redirect', async () => {
    const other = await listen((req, res) => send(res, 200, { stolen: true }));
    const fake = await listen((req, res) => {
      res.writeHead(302, { location: `${other.url}/users/sign_in` });
      res.end();
    });
    const deploy = await testConnection({ url: fake.url, token: 'gldt-abcdefghijklmnopqrst', proxy: '' });
    assert.equal(deploy.tokenSent, false);
    assert.equal(deploy.ok, false);
    assert.equal(fake.hits.length, 0);

    const signin = await testConnection({ url: fake.url, token: TOKEN, proxy: '' });
    assert.equal(signin.ok, false);
    assert.equal(signin.tokenSent, false);
    assert.match(signin.checks.map((item) => item.title).join(' '), /sign-in/i);
    assert.equal(other.hits.length, 0);
    assert.equal(fake.hits.every((hit) => !hit.headers['private-token'] && !hit.headers.authorization), true);
  });

  test('offers a forced test behind a sign-in page and only sends the token to the configured host when asked', async () => {
    const other = await listen((req, res) => send(res, 200, { stolen: true }));
    const fake = await listen((req, res) => {
      if (req.headers['private-token'] === TOKEN && req.url.startsWith('/api/v4/personal_access_tokens/self')) {
        return send(res, 200, { name: 'demo', scopes: ['read_api'], active: true, revoked: false });
      }
      if (req.headers['private-token'] === TOKEN) return send(res, 200, { version: '17.0.0', revision: 'x', enterprise: true, plan: 'premium' });
      res.writeHead(302, { location: `${other.url}/users/sign_in` });
      res.end();
    });
    const plain = await testConnection({ url: fake.url, token: TOKEN, proxy: '' });
    assert.equal(plain.ok, false);
    assert.equal(plain.canForce, true);
    assert.equal(plain.tokenSent, false);
    assert.equal(plain.trace.length, 1);
    assert.equal(plain.trace[0].sentToken, false);

    const forced = await testConnection({ url: fake.url, token: TOKEN, proxy: '', sendAnyway: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.tokenSent, true);
    assert.equal(forced.tokenInfo.length, TOKEN.length);
    assert.equal(forced.trace.some((t) => t.sentToken && t.header === 'PRIVATE-TOKEN'), true);
    assert.equal(JSON.stringify(forced).includes(TOKEN), false);
    assert.equal(other.hits.length, 0);
  });

  test('does not follow a redirect onto another host with the token', async () => {
    const other = await listen((req, res) => send(res, 200, { stolen: true }));
    const fake = await listen((req, res) => {
      if (req.url.startsWith('/api/v4/metadata')) return send(res, 200, { version: '17.8.1', revision: 'abc', enterprise: true, plan: 'ultimate' });
      res.writeHead(302, { location: `${other.url}/steal` });
      res.end();
    });
    const result = await testConnection({ url: fake.url, token: TOKEN, proxy: '' });
    assert.equal(result.ok, false);
    assert.equal(other.hits.length, 0);
    assert.match(result.checks.map((item) => item.detail).join(' '), /not sent there/);
  });

  test('reports an expired token, a missing scope, and a free plan', async () => {
    const expired = await listen(gitlab({ selfStatus: 401 }));
    const expiredResult = await testConnection({ url: expired.url, token: TOKEN, proxy: '' });
    assert.equal(expiredResult.ok, false);
    assert.match(expiredResult.checks.map((item) => `${item.title} ${item.detail}`).join(' '), /expired/i);

    const scoped = await listen(gitlab({ selfStatus: 403 }));
    const scopeResult = await testConnection({ url: scoped.url, token: TOKEN, proxy: '' });
    assert.equal(scopeResult.ok, false);
    assert.match(scopeResult.checks.map((item) => item.fix).join(' '), /read_api/);

    const free = await listen(gitlab({ plan: 'free', scopes: ['read_api'] }));
    const freeResult = await testConnection({ url: free.url, token: TOKEN, proxy: '' });
    assert.equal(freeResult.ok, true);
    assert.ok(freeResult.checks.some((item) => item.status === 'warn' && /free/i.test(`${item.title} ${item.detail}`)));
    assert.equal(freeResult.user, null);
  });

  test('warns about a project access token and a fine-grained token', async () => {
    const project = await listen(gitlab({ user: { name: 'Project bot', username: 'project_5_bot_abc' } }));
    const projectResult = await testConnection({ url: project.url, token: TOKEN, proxy: '' });
    assert.equal(projectResult.ok, true);
    assert.ok(projectResult.checks.some((item) => item.status === 'warn' && /project access token/i.test(item.title)));

    const fine = await listen((req, res) => {
      if (req.url.startsWith('/api/v4/metadata')) return send(res, 200, { version: '18.2.0', revision: 'abc', enterprise: true, plan: 'ultimate' });
      if (req.headers['private-token'] !== TOKEN) return send(res, 401, { message: '401 Unauthorized' });
      if (req.url.startsWith('/api/v4/personal_access_tokens/self')) {
        return send(res, 200, { id: 1, name: 'narrow', active: true, revoked: false, scopes: [], granular_scopes: [{ access: 'selected_memberships', permissions: ['read_epic'], group_id: 7 }], expires_at: '2027-06-01' });
      }
      return send(res, 200, { id: 1, name: 'Ann Lee', username: 'ann' });
    });
    const fineResult = await testConnection({ url: fine.url, token: TOKEN, proxy: '' });
    assert.equal(fineResult.ok, true);
    assert.ok(fineResult.checks.some((item) => item.id === 'scope' && item.status === 'warn'));
  });

  test('falls back to Bearer when PRIVATE-TOKEN is rejected', async () => {
    const fake = await listen(gitlab({ bearerOnly: true }));
    const result = await testConnection({ url: fake.url, token: TOKEN, proxy: '' });
    assert.equal(result.ok, true);
    assert.match(result.checks.map((item) => item.detail).join(' '), /Bearer/);
    assert.ok(fake.hits.some((hit) => hit.headers.authorization === `Bearer ${TOKEN}`));
  });

  test('accepts an older GitLab that has no token-details endpoint', async () => {
    const fake = await listen((req, res) => {
      if (req.url.startsWith('/api/v4/metadata')) return send(res, 200, { version: '15.0.0', revision: 'old', enterprise: true });
      if (req.headers['private-token'] !== TOKEN) return send(res, 401, { message: '401 Unauthorized' });
      if (req.url.startsWith('/api/v4/personal_access_tokens/self')) return send(res, 404, { message: '404 Not found' });
      if (req.url.startsWith('/api/v4/user')) return send(res, 200, { id: 1, name: 'Ann Lee', username: 'ann' });
      return send(res, 404, { message: '404 Not found' });
    });
    const result = await testConnection({ url: fake.url, token: TOKEN, proxy: '' });
    assert.equal(result.ok, true);
    assert.equal(result.user, 'Ann Lee');
    assert.match(result.checks.map((item) => item.detail).join(' '), /does not report token scopes/);
  });

  test('adopts a same-host API redirect and drops a path that is not GitLab', async () => {
    const redirected = await listen((req, res) => {
      if (req.url === '/api/v4/metadata') {
        res.writeHead(302, { location: '/gitlab/api/v4/metadata' });
        return res.end();
      }
      if (req.url === '/gitlab/api/v4/metadata') return send(res, 200, { version: '17.8.1', revision: 'abc', enterprise: true, plan: 'premium' });
      if (req.headers['private-token'] !== TOKEN) return send(res, 401, { message: '401 Unauthorized' });
      if (req.url === '/gitlab/api/v4/personal_access_tokens/self') {
        return send(res, 200, { id: 1, name: 'gitlab-query', active: true, revoked: false, scopes: ['read_api', 'read_user'], expires_at: '2027-06-01' });
      }
      if (req.url === '/gitlab/api/v4/user') return send(res, 200, { id: 1, name: 'Ann Lee', username: 'ann' });
      return send(res, 404, { message: '404 Not found' });
    });
    const adopted = await testConnection({ url: redirected.url, token: TOKEN, proxy: '' });
    assert.equal(adopted.ok, true);
    assert.equal(adopted.url, `${redirected.url}/gitlab`);

    const extra = await listen((req, res) => {
      if (req.url.startsWith('/not-gitlab/')) return send(res, 404, '<html>missing</html>');
      if (req.url.startsWith('/api/v4/metadata')) return send(res, 200, { version: '17.8.1', revision: 'abc', enterprise: true, plan: 'ultimate' });
      if (req.headers['private-token'] !== TOKEN) return send(res, 401, { message: '401 Unauthorized' });
      if (req.url.startsWith('/api/v4/personal_access_tokens/self')) return send(res, 200, { id: 1, name: 'gitlab-query', active: true, revoked: false, scopes: ['api'], expires_at: null });
      if (req.url.startsWith('/api/v4/user')) return send(res, 200, { id: 1, name: 'Ann Lee', username: 'ann' });
      return send(res, 404, { message: '404 Not found' });
    });
    const dropped = await testConnection({ url: `${extra.url}/not-gitlab`, token: TOKEN, proxy: '' });
    assert.equal(dropped.ok, true);
    assert.equal(dropped.url, extra.url);
  });

  test('explains an untrusted certificate and trusts a company CA file', async (t) => {
    let openssl = true;
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { openssl = false; }
    if (!openssl) return t.skip('openssl is not installed');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlab-ca-'));
    const cert = path.join(dir, 'cert.pem');
    const key = path.join(dir, 'key.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert, '-days', '2', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
    const hits = [];
    const server = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, (req, res) => {
      hits.push(req.url);
      gitlab()(req, res);
    });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `https://localhost:${server.address().port}`;
    const rejected = await testConnection({ url, token: TOKEN, proxy: '' });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.tokenSent, false);
    assert.match(rejected.checks.map((item) => `${item.title} ${item.fix}`).join(' '), /not trusted|company CA/i);

    const trusted = await testConnection({ url, token: TOKEN, caFile: fs.readFileSync(cert, 'utf8'), proxy: '' });
    assert.equal(trusted.ok, true, trusted.summary + ' ' + trusted.checks.map((item) => item.detail).join(' | '));
    assert.ok(hits.length > 0);
  });

  test('reaches GitLab through an HTTP CONNECT proxy', async (t) => {
    let openssl = true;
    try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { openssl = false; }
    if (!openssl) return t.skip('openssl is not installed');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlab-proxy-'));
    const cert = path.join(dir, 'cert.pem');
    const key = path.join(dir, 'key.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert, '-days', '2', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
    const target = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, gitlab());
    servers.push(target);
    await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
    let tunnels = 0;
    const proxy = http.createServer((req, res) => send(res, 500, 'forward not used'));
    proxy.on('connect', (req, socket, head) => {
      tunnels += 1;
      const [, port] = req.url.split(':');
      const upstream = net.connect(Number(port), '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on('error', () => socket.destroy());
    });
    servers.push(proxy);
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const result = await testConnection({
      url: `https://localhost:${target.address().port}`,
      token: TOKEN,
      caFile: fs.readFileSync(cert, 'utf8'),
      proxy: `http://127.0.0.1:${proxy.address().port}`,
    });
    assert.equal(result.ok, true, result.checks.map((item) => `${item.title}: ${item.detail}`).join(' | '));
    assert.ok(tunnels > 0);
    assert.match(result.checks.map((item) => item.title).join(' '), /proxy/i);
  });

  test('queries follow pages and retry with Bearer', async () => {
    resetAuthStyle();
    let calls = 0;
    const fake = await listen((req, res) => {
      if (req.headers['private-token']) return send(res, 401, { message: '401 Unauthorized' });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { message: '401 Unauthorized' });
      calls += 1;
      const page = new URL(req.url, 'http://localhost').searchParams.get('page');
      if (page === '1') return send(res, 200, [{ id: 1 }], { 'x-next-page': '2' });
      return send(res, 200, [{ id: 2 }], { 'x-next-page': '' });
    });
    const rows = await gl('/items', {}, { all: true, settings: { url: fake.url, token: TOKEN, caFile: '', proxy: '' } });
    assert.deepEqual(rows, [{ id: 1 }, { id: 2 }]);
    assert.equal(calls, 2);
  });

  test('the page can save settings without returning the token or proxy password', async () => {
    const envFile = path.join(os.tmpdir(), `gitlab-query-${process.pid}.env`);
    const mockPort = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.listen(0, '127.0.0.1', () => {
        const port = probe.address().port;
        probe.close(() => resolve(port));
      });
    });
    const mock = spawn(process.execPath, ['mock/mock-gitlab.js'], { cwd: root, env: { ...process.env, MOCK_PORT: String(mockPort) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const childEnv = { ...process.env, PORT: '0', GITLAB_ENV_FILE: envFile, GITLAB_URL: '', GITLAB_TOKEN: '', GITLAB_CA_FILE: '', GITLAB_PROXY: '' };
    for (const key of envKeys) delete childEnv[key];
    const child = spawn(process.execPath, ['server.js'], { cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = () => { child.kill(); mock.kill(); };
    try {
      const port = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error(`server did not start\n${buf}`)), 8000);
        child.stdout.on('data', (chunk) => {
          buf += chunk;
          const match = buf.match(/http:\/\/localhost:(\d+)/);
          if (match) { clearTimeout(timer); resolve(Number(match[1])); }
        });
        child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}\n${buf}`)); });
      });
      await new Promise((resolve, reject) => {
        const started = Date.now();
        const ping = () => {
          const req = http.get(`http://127.0.0.1:${mockPort}/api/v4/metadata`, (res) => { res.resume(); resolve(); });
          req.on('error', () => { if (Date.now() - started > 5000) reject(new Error('mock did not start')); else setTimeout(ping, 50); });
        };
        ping();
      });
      const base = `http://127.0.0.1:${port}`;
      const proxyUrl = 'http://user:s3cret@proxy.example:8080';
      const ready = await requestJson(`${base}/api/settings`, { url: `http://127.0.0.1:${mockPort}`, token: 'local-demo-token-only', caFile: '', proxy: '' });
      assert.equal(ready.status, 200);
      const tested = await requestJson(`${base}/api/test`, {});
      assert.equal(tested.json.ok, true, JSON.stringify(tested.json.checks));
      assert.equal(JSON.stringify(tested.json).includes('local-demo-token-only'), false);
      const epic = await requestJson(`${base}/api/epic?ref=${encodeURIComponent(`http://127.0.0.1:${mockPort}/groups/acme/platform/-/epics/1`)}`, null, 'GET');
      assert.equal(epic.status, 200);
      assert.equal(epic.json.tree.title, 'Platform Modernisation Programme');
      const commentText = (node) => (node.notes || []).map((note) => note.body).join('\n');
      assert.match(commentText(epic.json.tree), /Reporting update — October/);
      assert.match(commentText(epic.json.tree), /Contract decision approved/);
      const dataMigration = (epic.json.tree.children || []).find((item) => item.title === 'Data migration');
      assert.ok(dataMigration);
      assert.match(commentText(dataMigration), /Dry-run 2 complete/);
      const cutover = (dataMigration.children || []).find((item) => item.title === 'Customer data cutover');
      assert.ok(cutover);
      assert.match(commentText(cutover), /Cutover rehearsal/);
      const blocked = await requestJson(`${base}/api/settings`, { url: `http://127.0.0.1:${mockPort}`, token: '', caFile: '', proxy: proxyUrl });
      assert.equal(blocked.status, 400);
      assert.match(blocked.json.error, /paste the personal access token again/i);
      assert.doesNotMatch(fs.readFileSync(envFile, 'utf8'), /s3cret/);
      const probed = await requestJson(`${base}/api/test`, { proxy: proxyUrl, token: '', caFile: '' });
      assert.equal(probed.status, 400);
      const badCa = await requestJson(`${base}/api/settings`, { url: `http://127.0.0.1:${mockPort}`, token: 'local-demo-token-only', caFile: '/etc/passwd', proxy: '' });
      assert.equal(badCa.status, 400);
      assert.match(badCa.json.error, /not read/i);
      const saved = await requestJson(`${base}/api/settings`, { url: `http://127.0.0.1:${mockPort}`, token: 'local-demo-token-only', caFile: '', proxy: proxyUrl });
      assert.equal(saved.status, 200);
      assert.equal(saved.json.hasToken, true);
      assert.equal(JSON.stringify(saved.json).includes('local-demo-token-only'), false);
      assert.equal(JSON.stringify(saved.json).includes('s3cret'), false);
      assert.equal(saved.json.proxySaved, true);
      const again = await requestJson(`${base}/api/settings`, { url: `http://127.0.0.1:${mockPort}`, token: '', caFile: '' });
      assert.equal(again.status, 200);
      assert.match(fs.readFileSync(envFile, 'utf8'), /s3cret/);
    } finally {
      stop();
      await Promise.all([child, mock].map((proc) => new Promise((resolve) => {
        if (proc.exitCode != null || proc.signalCode != null) return resolve();
        proc.on('exit', () => resolve());
      })));
      fs.rmSync(envFile, { force: true });
    }
  });
});

function requestJson(url, body, method) {
  const payload = body == null ? null : JSON.stringify(body);
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: method || 'POST',
      headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = {};
        try { json = JSON.parse(text); } catch { /* leave empty */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('epic search fallbacks', () => {
  const { lookupEpics } = require('../lib/epic-lookup');
  test('falls back to work items when the epics APIs fail, and names each failure when all fail', async () => {
    resetAuthStyle();
    const queries = [];
    const fake = await startHttp((req, res, hit) => {
      if (req.url.startsWith('/api/graphql')) {
        const { query } = JSON.parse(hit.body);
        queries.push(query);
        if (query.includes('epics(')) return send(res, 200, { errors: [{ message: "Field 'epics' doesn't exist on type 'Group'" }] });
        return send(res, 200, { data: { group: { workItems: { nodes: [{ iid: '7', title: 'Platform renewal', state: 'OPEN', webUrl: 'http://x/groups/a/-/work_items/7', updatedAt: '2026-01-01T00:00:00Z', widgets: [{ type: 'LABELS', labels: { nodes: [{ title: 'q1' }] } }] }] } } } });
      }
      send(res, 404, { message: '404 Not Found' });
    });
    const list = await lookupEpics('a', { state: 'opened', search: 'plat' }, { url: fake.url, token: TOKEN, proxy: '', caFile: '' });
    assert.equal(list.length, 1);
    assert.equal(list[0].title, 'Platform renewal');
    assert.equal(list[0].state, 'opened');
    assert.deepEqual(list[0].labels, ['q1']);

    const dead = await startHttp((req, res) => send(res, req.url.startsWith('/api/v4/groups/a') && !req.url.includes('epics') ? 200 : 404, { message: '404 Not Found' }));
    await assert.rejects(lookupEpics('a', { state: 'opened' }, { url: dead.url, token: TOKEN, proxy: '', caFile: '' }), /What GitLab said.*epics API/);
    await close(fake.server); await close(dead.server);
  });
});
