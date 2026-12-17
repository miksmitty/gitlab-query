// Proxy-aware HTTP for GitLab. Node's fetch ignores HTTPS_PROXY unless a very new
// Node flag is set, and it follows redirects onto other hosts. Work networks need both handled.
const http = require('http');
const https = require('https');
const net = require('net');
const { chooseProxy, redactProxy, proxyHasPassword, noProxyMatch, caOptions, proxyAuthHeader } = require('./proxy');
const { assertDestination } = require('./destinations');
const { explainNetworkError, isCertError } = require('./diagnose');

const MAX_BODY = 2_000_000;
const REDIRECT = new Set([301, 302, 303, 307, 308]);

function headerValue(headers, name) {
  const value = headers && headers[String(name).toLowerCase()];
  if (Array.isArray(value)) return value[0] || '';
  return value || '';
}

function looksLikeHtml(res) {
  const type = headerValue(res.headers, 'content-type');
  if (/text\/html|application\/xhtml/i.test(type)) return true;
  const head = String(res.body || '').slice(0, 400).trim().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<head');
}

function dispatch(req, via, timeout, stage) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error(`Timed out after ${Math.round(timeout / 1000)} seconds`), { code: 'ETIMEDOUT', stage }));
    }, timeout);
    const fail = (err) => {
      clearTimeout(timer);
      if (err && !err.stage) err.stage = stage;
      reject(err);
    };
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          res.destroy();
          fail(Object.assign(new Error('The response was larger than 2 MB and was stopped.'), { code: 'EBODY', stage }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), via });
      });
      res.on('error', fail);
    });
    req.on('error', fail);
    req.end();
  });
}

function checkedHost(proxy) {
  const address = assertDestination(proxy)[0];
  return { address, family: net.isIP(address) || undefined, hostname: proxy.hostname };
}

function connectTunnel(proxy, proxyAddress, host, port, timeout) {
  const connectHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const target = `${connectHost}:${port}`;
  const headers = { Host: target };
  const auth = proxyAuthHeader(proxy);
  if (auth) headers['Proxy-Authorization'] = auth;
  const lib = proxy.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request({
      host: proxyAddress.address,
      family: proxyAddress.family,
      port: Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80)),
      method: 'CONNECT',
      path: target,
      headers,
      timeout,
      servername: proxy.hostname,
    });
    const fail = (err) => {
      if (err && !err.stage) err.stage = 'proxy';
      err.peer = redactProxy(proxy);
      reject(err);
    };
    req.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        const err = new Error(res.statusCode === 407
          ? `The proxy ${redactProxy(proxy)} asked for a username and password (HTTP 407).`
          : `The proxy ${redactProxy(proxy)} refused the tunnel to ${target} (HTTP ${res.statusCode}).`);
        err.code = res.statusCode === 407 ? 'PROXY_AUTH' : 'PROXY_TUNNEL';
        fail(err);
        return;
      }
      if (head && head.length) socket.unshift(head);
      resolve(socket);
    });
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error(`Timed out reaching the proxy ${redactProxy(proxy)}.`), { code: 'ETIMEDOUT', stage: 'proxy', peer: redactProxy(proxy) }));
    });
    req.on('error', fail);
    req.end();
  });
}

async function requestOnce(targetUrl, opts) {
  const url = new URL(targetUrl);
  const addresses = assertDestination(url);
  const connectHost = addresses[0];
  const family = net.isIP(connectHost) || undefined;
  const timeout = opts.timeout ?? 20000;
  const isHttps = url.protocol === 'https:';
  const port = Number(url.port || (isHttps ? 443 : 80));
  const choice = chooseProxy(targetUrl, opts.proxy || '');
  const tlsOpts = caOptions(opts.caFile || '');
  const headers = {
    Accept: 'application/json',
    ...opts.headers,
    Host: url.host,
    Connection: 'close',
  };
  if (opts.body != null) {
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(opts.body);
  }
  const via = { source: choice.source, proxy: choice.proxy ? redactProxy(choice.proxy) : '', noProxy: !!choice.noProxy };
  const pathAndQuery = `${url.pathname}${url.search}`;
  const payload = opts.body != null ? opts.body : undefined;

  if (choice.proxy && isHttps) {
    const proxyHost = checkedHost(choice.proxy);
    const socket = await connectTunnel(choice.proxy, proxyHost, connectHost, port, timeout);
    const req = https.request({
      host: connectHost,
      family,
      port,
      servername: url.hostname,
      method: opts.method || 'GET',
      path: pathAndQuery,
      headers,
      agent: false,
      socket,
      timeout,
      ...tlsOpts,
    });
    if (payload != null) req.write(payload);
    return dispatch(req, via, timeout, 'target');
  }

  if (choice.proxy) {
    const proxyHeaders = { ...headers };
    const auth = proxyAuthHeader(choice.proxy);
    if (auth) proxyHeaders['Proxy-Authorization'] = auth;
    const lib = choice.proxy.protocol === 'https:' ? https : http;
    const proxyHost = checkedHost(choice.proxy);
    const req = lib.request({
      host: proxyHost.address,
      family: proxyHost.family,
      port: Number(choice.proxy.port || (choice.proxy.protocol === 'https:' ? 443 : 80)),
      method: opts.method || 'GET',
      path: targetUrl,
      headers: proxyHeaders,
      timeout,
      servername: choice.proxy.hostname,
    });
    if (payload != null) req.write(payload);
    return dispatch(req, via, timeout, 'proxy');
  }

  const lib = isHttps ? https : http;
  const req = lib.request({
    host: connectHost,
    family,
    port,
    servername: url.hostname,
    method: opts.method || 'GET',
    path: pathAndQuery,
    headers,
    timeout,
    agent: false,
    ...tlsOpts,
  });
  if (payload != null) req.write(payload);
  return dispatch(req, via, timeout, 'target');
}

async function request(targetUrl, opts = {}) {
  let current = targetUrl;
  const redirects = [];
  for (let hop = 0; hop <= 5; hop++) {
    const res = await requestOnce(current, opts);
    res.finalUrl = current;
    res.redirects = redirects.slice();
    if (!REDIRECT.has(res.status)) return res;
    const location = headerValue(res.headers, 'location');
    if (!location) return res;
    const next = new URL(location, current);
    const allowed = opts.allowRedirect ? opts.allowRedirect(current, next.href) : false;
    if (!allowed) {
      res.redirectBlocked = next.href;
      return res;
    }
    redirects.push({ from: current, to: next.href, status: res.status });
    if (redirects.length > 5) throw Object.assign(new Error('Too many redirects talking to GitLab.'), { code: 'EREDIRECT' });
    current = next.href;
  }
  throw Object.assign(new Error('Too many redirects talking to GitLab.'), { code: 'EREDIRECT' });
}

module.exports = {
  request,
  chooseProxy,
  redactProxy,
  proxyHasPassword,
  noProxyMatch,
  caOptions,
  explainNetworkError,
  isCertError,
  looksLikeHtml,
  headerValue,
};
