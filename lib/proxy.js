// Which proxy and CA a GitLab request should use. Loopback skips an environment proxy
// so the local demo still works on a machine that sets HTTPS_PROXY.
const fs = require('fs');
const path = require('path');
const tls = require('tls');
const { normalizeProxy, operatorCaPath } = require('./settings');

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
  const raw = String(caFile).trim();
  const pem = raw.includes('-----BEGIN CERTIFICATE-----') ? raw : readAllowedCa(raw);
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) {
    throw Object.assign(new Error('That CA value is not a PEM certificate.'), { code: 'CA_FILE' });
  }
  const bundle = [...tls.rootCertificates];
  const extra = process.env.NODE_EXTRA_CA_CERTS;
  if (extra) {
    try { bundle.push(fs.readFileSync(extra, 'utf8')); } catch { /* Node reports this itself at startup */ }
  }
  bundle.push(pem);
  return { ca: bundle };
}

function readAllowedCa(caFile) {
  const operator = operatorCaPath();
  if (operator && caFile === operator) return readCaFile(operator, 'Couldn\'t read the CA certificate configured for this server.');
  if (!/^[A-Za-z0-9._-]+$/.test(caFile) || caFile === '.' || caFile === '..' || caFile.includes('..')) {
    throw Object.assign(new Error('Paste the company CA certificate, or enter only a file name from the certs folder. A file path is not read.'), { code: 'CA_FILE' });
  }
  const base = path.resolve(__dirname, '..', 'certs');
  const full = path.join(base, caFile);
  let real;
  try { real = fs.realpathSync(full); } catch {
    throw Object.assign(new Error('Couldn\'t find that CA certificate file in the certs folder.'), { code: 'CA_FILE' });
  }
  const realBase = fs.realpathSync(base);
  if (real !== full && !real.startsWith(realBase + path.sep)) {
    throw Object.assign(new Error('That certificate file name is not allowed.'), { code: 'CA_FILE' });
  }
  return readCaFile(real, 'Couldn\'t read that CA certificate file in the certs folder.');
}

function readCaFile(file, message) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw Object.assign(new Error(message), { code: 'CA_FILE' });
  }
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
