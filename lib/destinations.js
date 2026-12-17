const dns = require('dns');
const net = require('net');

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.google.com',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
]);

// Metadata and link-local addresses are refused. A company GitLab on a private address is allowed.
function assertDestination(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') block(hostname(url) || url.protocol);
  const host = hostname(url);
  if (!host) block(host);
  if (METADATA_HOSTS.has(host)) block(host);
  const addresses = addressesFor(host);
  for (const address of addresses) {
    if (addressBlocked(address)) block(host);
  }
  const v4 = addresses.filter((address) => net.isIP(address) === 4);
  const rest = addresses.filter((address) => net.isIP(address) !== 4);
  return v4.length ? [...v4, ...rest] : addresses;
}

function screenTarget(urlString) {
  let url;
  try { url = new URL(urlString); } catch { return 'Enter the GitLab URL, for example https://gitlab.com.'; }
  try { assertDestination(url); }
  catch (err) {
    if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return '';
    return err.message;
  }
  return '';
}

function addressesFor(host) {
  if (host === 'localhost') return ['127.0.0.1', '::1'];
  if (net.isIP(host)) return [host];
  let records;
  try {
    records = dns.lookupSync(host, { all: true, verbatim: true });
  } catch (err) {
    throw Object.assign(new Error(err.message), { code: err.code || 'ENOTFOUND' });
  }
  if (!records.length) block(host);
  return records.map((record) => record.address);
}

function hostname(url) {
  return String(url.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function block(host) {
  throw Object.assign(new Error(`GitLab Query will not call ${host || 'that address'}. Use the GitLab site address.`), { code: 'DESTINATION' });
}

function addressBlocked(address) {
  const mapped = ipv4FromMapped(address);
  if (mapped) return addressBlocked(mapped);
  if (net.isIP(address) === 6) return blockedV6(address);
  if (net.isIP(address) === 4) return blockedV4(address);
  return true;
}

function ipv4FromMapped(address) {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(String(address));
  return match ? match[1] : '';
}

function blockedV4(address) {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 255) return true;
  if (a === 169 && b === 254) return true;
  if (a >= 224) return true;
  return false;
}

function blockedV6(address) {
  const value = address.toLowerCase().split('%')[0];
  if (value === '::' || value.startsWith('fe80:') || value.startsWith('ff')) return true;
  return false;
}

module.exports = { assertDestination, screenTarget, addressBlocked };
