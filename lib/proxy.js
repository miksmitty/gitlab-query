// Which proxy and CA a GitLab request should use. Loopback skips an environment proxy
// so the local demo still works on a machine that sets HTTPS_PROXY.
const fs = require('fs');
const tls = require('tls');
const { normalizeProxy } = require('./settings');

function redactProxy(proxy) {
  const value = typeof proxy === 'string' ? proxy : (proxy && proxy.href) || '';
  if (!value || value === 'direct') return value || '';
  let parsed;
  try { parsed = new URL(value); } catch { return '(invalid proxy URL)'; }
  const user = parsed.username ? `${decodeURIComponent(parsed.username)}@` : '';
  const port = parsed.port ? `:${parsed.port}` : '';
  return `${parsed.protocol}//${user}${parsed.hostname}${port}`;
}

function proxyHasPassword(value) {
  try { return !!(value && value !== 'direct' && new URL(value).password); } catch { return false; }
}

function noProxyMatch(hostname, noProxy) {
  if (!noProxy) return false;
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return noProxy.split(/[\s,]+/).map((rule) => rule.trim().toLowerCase()).filter(Boolean).some((rule) => {
    if (rule === '*') return true;
    const hostPart = rule.replace(/:\d+$/, '').replace(/^\*\./, '.').replace(/\.$/, '');
    if (!hostPart) return false;
    if (hostPart.startsWith('.')) {
      const suffix = hostPart.slice(1);
      return host === suffix || host.endsWith(`.${suffix}`);
    }
    return host === hostPart || host.endsWith(`.${hostPart}`);
  });
}

function envProxyRaw(protocol) {
  const httpsProxy = process.env.HTTPS_PROXY || process.env.https_proxy || '';
  const httpProxy = process.env.HTTP_PROXY || process.env.http_proxy || '';
  const allProxy = process.env.ALL_PROXY || process.env.all_proxy || '';
  return protocol === 'https:' ? (httpsProxy || allProxy || httpProxy) : (httpProxy || allProxy);
}

function isLoopback(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function chooseProxy(targetUrl, explicit) {
  const target = new URL(targetUrl);
  if (explicit === 'direct') return { proxy: null, source: 'direct' };
  if (!explicit && isLoopback(target.hostname)) return { proxy: null, source: 'direct' };
  if (explicit) {
    const norm = normalizeProxy(explicit);
    if (norm.error) throw Object.assign(new Error(norm.error), { code: /SOCKS/i.test(norm.error) ? 'PROXY_SOCKS' : 'PROXY_URL' });
    if (!norm.proxy) return { proxy: null, source: 'direct' };
    return { proxy: new URL(norm.proxy), source: 'settings' };
  }
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (noProxyMatch(target.hostname, noProxy)) return { proxy: null, source: 'direct', noProxy: true };
  const raw = envProxyRaw(target.protocol);
  if (!raw) return { proxy: null, source: 'direct' };
  const norm = normalizeProxy(raw);
  if (norm.error) throw Object.assign(new Error(norm.error), { code: /SOCKS/i.test(norm.error) ? 'PROXY_SOCKS' : 'PROXY_URL' });
  return { proxy: new URL(norm.proxy), source: 'env' };
}

function caOptions(caFile) {
  if (!caFile) return {};
  let pem;
  try {
    pem = fs.readFileSync(caFile, 'utf8');
  } catch (err) {
    const message = err.code === 'ENOENT'
      ? `Couldn't find the CA certificate file ${caFile}.`
      : `Couldn't read the CA certificate file ${caFile}: ${err.message}`;
    throw Object.assign(new Error(message), { code: 'CA_FILE' });
  }
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) {
    throw Object.assign(new Error(`The CA file ${caFile} is not a PEM certificate. It should contain -----BEGIN CERTIFICATE-----.`), { code: 'CA_FILE' });
  }
  const bundle = [...tls.rootCertificates];
  const extra = process.env.NODE_EXTRA_CA_CERTS;
  if (extra && pathNotEqual(extra, caFile)) {
    try { bundle.push(fs.readFileSync(extra, 'utf8')); } catch { /* Node reports this itself at startup */ }
  }
  bundle.push(pem);
  return { ca: bundle };
}

function pathNotEqual(a, b) {
  try { return fs.realpathSync(a) !== fs.realpathSync(b); } catch { return a !== b; }
}

function proxyAuthHeader(proxy) {
  if (!proxy.username && !proxy.password) return '';
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

module.exports = {
  redactProxy, proxyHasPassword, noProxyMatch, chooseProxy, caOptions, proxyAuthHeader,
};
