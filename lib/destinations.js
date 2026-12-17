const dns = require('dns');
const net = require('net');

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.google.com',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
]);

function hostedApp() {
  return Boolean(process.env.CURSOR_APP_ID);
}

// Every GitLab and proxy connection has to pass this before a socket opens.
// Metadata and link-local addresses are always refused. Private and loopback
// addresses are refused on the published app, where CURSOR_APP_ID is set, so a
// saved token cannot be sent to the host's own network. A local run can still
// reach a company GitLab on a private address and the demo on 127.0.0.1.
function assertDestination(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') block(hostname(url) || url.protocol);
  const host = hostname(url);
  if (!host) block(host);
  if (METADATA_HOSTS.has(host)) block(host);
  const hosted = hostedApp();
  const addresses = addressesFor(host);
  for (const address of addresses) {
    if (addressBlocked(address, hosted)) block(host);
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

function addressBlocked(address, hosted) {
  const mapped = ipv4FromMapped(address);
  if (mapped) return addressBlocked(mapped, hosted);
  if (net.isIP(address) === 6) return blockedV6(address, hosted);
  if (net.isIP(address) === 4) return blockedV4(address, hosted);
  return true;
}

function ipv4FromMapped(address) {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(String(address));
  return match ? match[1] : '';
}

function blockedV4(address, hosted) {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 255) return true;
  if (a === 169 && b === 254) return true;
  if (a >= 224) return true;
  if (a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return hosted;
  return false;
}

function blockedV6(address, hosted) {
  const value = address.toLowerCase().split('%')[0];
  if (value === '::' || value.startsWith('fe80:') || value.startsWith('ff')) return true;
  if (value === '::1' || value.startsWith('fc') || value.startsWith('fd')) return hosted;
  return false;
}

module.exports = { assertDestination, screenTarget, addressBlocked, hostedApp };
