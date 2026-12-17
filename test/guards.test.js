const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assertDestination } = require('../lib/destinations');
const { caOptions } = require('../lib/proxy');

test('metadata and hosted-only private addresses are refused before a connection', () => {
  assert.throws(() => assertDestination(new URL('http://169.254.169.254/')), /will not call/);
  assert.throws(() => assertDestination(new URL('http://metadata.google.internal/'), { hosted: false }), /will not call/);
  assert.doesNotThrow(() => assertDestination(new URL('http://127.0.0.1:9/'), { hosted: false }));
  assert.doesNotThrow(() => assertDestination(new URL('http://10.1.2.3/'), { hosted: false }));
  assert.throws(() => assertDestination(new URL('http://10.1.2.3/'), { hosted: true }), /will not call/);
  assert.throws(() => assertDestination(new URL('http://127.0.0.1/'), { hosted: true }), /will not call/);
  assert.throws(() => assertDestination(new URL('http://192.168.1.1/'), { hosted: true }), /will not call/);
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
