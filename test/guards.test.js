const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assertDestination, addressBlocked } = require('../lib/destinations');
const { caOptions } = require('../lib/proxy');
const { request } = require('../lib/net');
const dns = require('dns');
const http = require('http');
const { normalizeToken } = require('../lib/settings');

test('metadata and link-local addresses are refused before a connection', async () => {
  await assert.rejects(assertDestination(new URL('http://169.254.169.254/')), /will not call/);
  await assert.rejects(assertDestination(new URL('http://metadata.google.internal/')), /will not call/);
  await assert.doesNotReject(assertDestination(new URL('http://127.0.0.1:9/')));
  await assert.doesNotReject(assertDestination(new URL('http://10.1.2.3/')));
  assert.equal(addressBlocked('10.1.2.3'), false);
  assert.equal(addressBlocked('127.0.0.1'), false);
  assert.equal(addressBlocked('192.168.1.1'), false);
  assert.equal(addressBlocked('169.254.169.254'), true);
  assert.equal(addressBlocked('8.8.8.8'), false);
});

test('a certificate path outside the certs folder is not read', () => {
  assert.throws(() => caOptions('/etc/passwd'), (err) => {
    assert.equal(err.code, 'CA_FILE');
    assert.doesNotMatch(err.message, /passwd/);
    return true;
  });
  assert.throws(() => caOptions('../server.js'), (err) => {
    assert.equal(err.code, 'CA_FILE');
    return true;
  });
  const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
  const bundle = caOptions(pem).ca;
  assert.ok(Array.isArray(bundle) ? bundle.includes(pem) : String(bundle).includes(pem));
});

test('a hostname is looked up with DNS', async (t) => {
  t.mock.method(dns.promises, 'lookup', async () => [{ address: '10.0.0.5', family: 4 }]);
  assert.deepEqual(await assertDestination(new URL('https://gitlab.company.test')), ['10.0.0.5']);
});

test('through a proxy the target is named, even when this machine cannot resolve it', async () => {
  const seen = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => { seen.push(req.url); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  await assert.rejects(request('https://gitlab.company.invalid/api/v4/user', { proxy: `http://127.0.0.1:${proxy.address().port}` }), /refused the tunnel/);
  proxy.close();
  assert.deepEqual(seen, ['gitlab.company.invalid:443']);
});

test('a routable token keeps its dots, and a trailing full stop is dropped', () => {
  const token = `glpat-${'A'.repeat(27)}.01.0w1abcdef`;
  assert.equal(normalizeToken(token).token, token);
  assert.equal(normalizeToken(`my token is ${token}.`).token, token);
});

test('a token in .env is cleaned before it goes into a header', () => {
  const os = require('os');
  const fsx = require('fs');
  const pathx = require('path');
  const { loadSettings } = require('../lib/settings');
  const dir = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'glq-'));
  const file = pathx.join(dir, '.env');
  const tok = 'glpat-abcdefghijklmnopqrst';
  const cases = [
    `GITLAB_TOKEN=${tok} # my token\n`,
    `export GITLAB_TOKEN=${tok}\n`,
    `GITLAB_TOKEN=" ${tok} "\n`,
    `GITLAB_TOKEN=Bearer ${tok}\n`,
    `GITLAB_TOKEN=${tok.slice(0, 8)}\u200B${tok.slice(8)}\r\n`,
  ];
  for (const text of cases) {
    fsx.writeFileSync(file, text);
    assert.equal(loadSettings(file, {}).token, tok, JSON.stringify(text));
  }
  fsx.rmSync(dir, { recursive: true, force: true });
});
