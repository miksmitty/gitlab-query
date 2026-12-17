const dns = require('dns');
const net = require('net');

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.google.com',
  'instance-data',
]);

function hostedApp() {
  return Boolean(process.env.CURSOR_APP_ID);
}

function assertDestination(url, opts = {}) {
  const hosted = opts.hosted != null ? !!opts.hosted : hostedApp();
  const host = hostname(url);
  if (METADATA_HOSTS.has(host)) block(host);
  const literal = ipOf(host);
  if (literal) {
    if (blockedAddress(literal, hosted)) block(host);
    return;
  }
  if (!hosted) return;
  let records;
  try {
    records = dns.lookupSync(host, { all: true, verbatim: true });
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: err.code || 'ENOTFOUND' });
  }
  if (!records.length) block(host);
  for (const record of records) {
    if (blockedAddress(record.address, true)) block(host);
  }
}

function hostname(url) {
  return String(url.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function ipOf(host) {
  if (net.isIP(host)) return host;
  return '';
}

function block(host) {
  throw Object.assign(new Error(`GitLab Query will not call ${host}. Use the GitLab site address.`), { code: 'DESTINATION' });
}

function blockedAddress(address, hosted) {
  const mapped = ipv4FromMapped(address);
  if (mapped) return blockedV4(mapped, hosted);
  if (net.isIP(address) === 6) return blockedV6(address, hosted);
  if (net.isIP(address) === 4) return blockedV4(address, hosted);
  return hosted;
}

function ipv4FromMapped(address) {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return match ? match[1] : '';
}

function blockedV4(address, hosted) {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 169 && b === 254) return true;
  if (a === 0) return true;
  if (!hosted) return false;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a >= 224) return true;
  return false;
}

function blockedV6(address, hosted) {
  const value = address.toLowerCase().split('%')[0];
  if (value === '::' || value.startsWith('fe80:')) return true;
  if (!hosted) return false;
  if (value === '::1' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('ff')) return true;
  return false;
}

module.exports = { assertDestination, hostedApp };
