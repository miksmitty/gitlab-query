const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assertDestination, addressBlocked } = require('../lib/destinations');
const { caOptions } = require('../lib/proxy');

test('metadata and link-local addresses are refused before a connection', () => {
  assert.throws(() => assertDestination(new URL('http://169.254.169.254/')), /will not call/);
  assert.throws(() => assertDestination(new URL('http://metadata.google.internal/')), /will not call/);
  assert.doesNotThrow(() => assertDestination(new URL('http://127.0.0.1:9/')));
  assert.doesNotThrow(() => assertDestination(new URL('http://10.1.2.3/')));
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
