// Read-only GitLab API client. The token is sent only to the configured host.
const { HttpError } = require('./http-error');
const { loadSettings } = require('./settings');
const { request, explainNetworkError, chooseProxy, redactProxy, looksLikeHtml, headerValue } = require('./net');

let preferredAuth = 'private-token';

function resetAuthStyle() {
  preferredAuth = 'private-token';
}

function authHeaders(token, style) {
  if (!token) return {};
  if (style === 'bearer') return { Authorization: `Bearer ${token}` };
  return { 'PRIVATE-TOKEN': token };
}

function portOf(url) {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

// Same host and port only, and never follow a sign-in wall.
// http://host → https://host is allowed. A different port is a different service, so the token stays put.
function safeRedirect(from, to) {
  let source;
  let target;
  try {
    source = new URL(from);
    target = new URL(to);
  } catch {
    return false;
  }
  if (source.hostname.toLowerCase() !== target.hostname.toLowerCase()) return false;
  if (source.protocol === 'https:' && target.protocol !== 'https:') return false;
  const upgrade = source.protocol === 'http:' && target.protocol === 'https:' && portOf(source) === '80' && portOf(target) === '443';
  if (portOf(source) !== portOf(target) && !upgrade) return false;
  if (/\/users\/(?:sign_in|auth)\b|\/oauth\/|\/saml\b|\/adfs\b/i.test(target.pathname)) return false;
  if (/login\.microsoftonline\.com|okta\.com|accounts\.google\.com|auth0\.com/i.test(target.hostname)) return false;
  return true;
}

function apiUrl(base, apiPath, params) {
  const root = String(base || '').replace(/\/+$/, '');
  const url = new URL(`${root}/api/v4${apiPath}`);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  return url.href;
}

function tryJson(body) {
  try { return JSON.parse(body); } catch { return null; }
}

function jsonMessage(json) {
  if (!json) return '';
  let message = json.message || json.error_description || json.error || '';
  if (message && typeof message === 'object') message = JSON.stringify(message);
  return String(message || '');
}

async function gitlabRequest(settings, fullUrl, { auth = true, timeout } = {}) {
  const send = (style) => request(fullUrl, {
    headers: { Accept: 'application/json', ...(auth ? authHeaders(settings.token, style) : {}) },
    timeout,
    caFile: settings.caFile || '',
    proxy: settings.proxy || '',
    allowRedirect: safeRedirect,
  });
  if (!auth || !settings.token) return send('private-token');
  const first = preferredAuth;
  const res = await send(first);
  res.authStyle = first;
  if (res.status === 401 && first !== 'bearer') {
    const retry = await send('bearer');
    retry.authStyle = 'bearer';
    retry.retriedBearer = true;
    if (retry.status !== 401) {
      preferredAuth = 'bearer';
      return retry;
    }
  }
  return res;
}

function gitlabHttpError(res, apiPath) {
  if (res.redirectBlocked) {
    return new HttpError(502, `GitLab redirected the request to ${res.redirectBlocked}. The token was not sent there. Open Settings and run the connection test.`);
  }
  if (looksLikeHtml(res)) {
    return new HttpError(502, 'GitLab returned a web page instead of data. A company sign-in page may be in front of the API. Open Settings and run the connection test.');
  }
  const message = jsonMessage(tryJson(res.body));
  if (res.status === 401) {
    const why = /expir/i.test(message) ? 'The token is expired.' : /revok/i.test(message) ? 'The token has been revoked.' : 'GitLab rejected the token.';
    return new HttpError(401, `${why} Open Settings, paste a personal access token with the read_api scope, and run the connection test.${message ? ` GitLab said: ${message}` : ''}`);
  }
  if (res.status === 403) {
    return new HttpError(403, `GitLab refused access (403)${message ? `: ${message}` : ''}. The token likely needs the read_api scope, or your account cannot see this. Open Settings and run the connection test.`);
  }
  if (res.status === 404) return new HttpError(404, `GitLab 404 on ${apiPath} — not found, or no access${message ? `: ${message}` : ''}`);
  if (res.status === 429) {
    const retry = headerValue(res.headers, 'retry-after');
    return new HttpError(429, `GitLab rate limited this request.${retry ? ` Wait ${retry} seconds and try again.` : ' Wait a moment and try again.'}`);
  }
  return new HttpError(res.status || 502, `GitLab ${res.status} on ${apiPath}${message ? `: ${message}` : ''}`);
}

async function callGitlab(settings, fullUrl, opts) {
  let res;
  try {
    res = await gitlabRequest(settings, fullUrl, opts);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    let via = null;
    try {
      const choice = chooseProxy(fullUrl, settings.proxy || '');
      via = { proxy: choice.proxy ? redactProxy(choice.proxy) : '', source: choice.source };
    } catch { /* explain the original error */ }
    const explained = explainNetworkError(err, fullUrl, via);
    throw new HttpError(502, `${explained.title}. ${explained.detail} ${explained.fix}`.replace(/\s+/g, ' ').trim());
  }
  return res;
}

async function gl(apiPath, params = {}, { all = false, maxPages = 20, settings } = {}) {
  const current = settings || loadSettings();
  if (!current.url || !current.token) throw new HttpError(400, 'GitLab URL and token are not set up yet (use Settings).');
  const results = [];
  let page = 1;
  for (;;) {
    const href = apiUrl(current.url, apiPath, { per_page: 100, ...params, page });
    const res = await callGitlab(current, href, { auth: true });
    if (res.status < 200 || res.status >= 300) throw gitlabHttpError(res, apiPath);
    if (looksLikeHtml(res)) throw gitlabHttpError(res, apiPath);
    const data = tryJson(res.body);
    if (data == null) throw new HttpError(502, 'GitLab returned a response that was not JSON. Open Settings and run the connection test.');
    if (!all) return data;
    if (!Array.isArray(data)) return data;
    results.push(...data);
    const next = headerValue(res.headers, 'x-next-page');
    if (!next || page >= maxPages) return results;
    page = Number(next);
  }
}

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

// Accept an epic web address or "group/path&12" / "group/path#12" / "group/path 12".
function parseEpicRef(ref, base) {
  ref = (ref || '').trim();
  let match = ref.match(/^(https?:\/\/[^/\s]+)((?:\/[^?#\s]*?)?)\/groups\/(.+?)\/-\/epics\/(\d+)/i);
  if (match) {
    const pastedRoot = `${match[1]}${match[2] || ''}`.replace(/\/+$/, '');
    if (base) {
      const configured = String(base).replace(/\/+$/, '');
      let configuredUrl;
      let pastedUrl;
      try {
        configuredUrl = new URL(configured);
        pastedUrl = new URL(pastedRoot);
      } catch {
        throw new HttpError(400, 'The configured GitLab address is not a valid URL. Fix it in Settings.');
      }
      if (configuredUrl.origin.toLowerCase() !== pastedUrl.origin.toLowerCase()) {
        throw new HttpError(400, `That address is on ${pastedUrl.origin}, not the configured GitLab (${configuredUrl.origin}). The token is only sent to the configured server.`);
      }
      const configuredPath = configuredUrl.pathname.replace(/\/+$/, '');
      const pastedPath = pastedUrl.pathname.replace(/\/+$/, '');
      if (configuredPath && configuredPath !== '/' && pastedPath.toLowerCase() !== configuredPath.toLowerCase() && !pastedPath.toLowerCase().startsWith(`${configuredPath.toLowerCase()}/`)) {
        throw new HttpError(400, `That address is not under the configured GitLab path (${configured}).`);
      }
    }
    return { group: safeDecode(match[3]), iid: Number(match[4]) };
  }
  match = ref.match(/^\/?(.+?)\s*[&#\s]\s*(\d+)$/);
  if (match) return { group: match[1].replace(/^\/|\/$/g, ''), iid: Number(match[2]) };
  throw new HttpError(400, 'Enter an epic address (…/groups/my-group/-/epics/12) or "my-group/sub-group&12".');
}

module.exports = {
  HttpError,
  gl,
  apiUrl,
  gitlabRequest,
  callGitlab,
  parseEpicRef,
  resetAuthStyle,
  safeRedirect,
  tryJson,
  jsonMessage,
  preferredAuthStyle: () => preferredAuth,
};
