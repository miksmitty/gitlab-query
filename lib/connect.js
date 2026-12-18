// Connection test. It checks the address, the token shape, reachability, TLS, proxy,
// scopes, and expiry — and it does not send the token until the host has answered.
const { normalizeUrl, normalizeToken, classifyToken, normalizeProxy, PAT_FIX } = require('./settings');
const { chooseProxy, redactProxy, explainNetworkError, isCertError, looksLikeHtml, headerValue, caOptions } = require('./net');
const { apiUrl, gitlabRequest, resetAuthStyle, tryJson, jsonMessage } = require('./gitlab');
const {
  check, pack, seal, baseFromApiUrl, scopesFrom, signInTarget, interpret, probe, howReached, expiryInfo, planCheck, accountCheck,
} = require('./connect-report');

const READ_SCOPES = new Set(['api', 'read_api']);

function isLoopback(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

async function testConnection(input = {}) {
  resetAuthStyle();
  const state = { checks: [], url: '', user: null, username: null, version: null, tokenSent: false, trace: [], tokenInfo: null, canForce: false };
  const log = (label, res, sent) => {
    if (!res) return;
    const blocked = res.redirectBlocked || '';
    state.trace.push({ label, url: res.finalUrl || '', status: res.status || 0, type: headerValue(res.headers, 'content-type').split(';')[0], redirect: blocked, sentToken: !!sent, header: sent ? (res.authStyle === 'bearer' ? 'Authorization: Bearer' : 'PRIVATE-TOKEN') : '', via: res.via && res.via.proxy ? res.via.proxy : 'direct' });
  };
  const secrets = [];
  const finish = () => seal(pack(state), secrets);

  const norm = normalizeUrl(input.url);
  if (norm.error) {
    state.checks.push(check('address', 'fail', 'GitLab address', norm.error, 'Use the site you open in the browser, for example https://gitlab.mycompany.com, with no epic path.'));
    return finish();
  }
  state.url = norm.url;
  state.checks.push(check('address', 'ok', norm.url, norm.notes.join(' ') || 'Address looks usable.'));

  const tokenNorm = normalizeToken(input.token);
  if (tokenNorm.token) secrets.push(tokenNorm.token);
  const kind = classifyToken(tokenNorm.token);
  if (tokenNorm.token) state.tokenInfo = { preview: `${tokenNorm.token.slice(0, 6)}…${tokenNorm.token.slice(-2)}`, length: tokenNorm.token.length };
  if (!kind.ok) {
    const title = kind.kind === 'missing' ? 'Token is missing' : `Cannot use this ${kind.label}`;
    state.checks.push(check('token', 'fail', title, '', kind.fix));
    state.checks.push(check('held', 'ok', 'Token was not sent', 'Nothing was sent to GitLab.'));
    return finish();
  }
  const tokenDetail = [kind.label.charAt(0).toUpperCase() + kind.label.slice(1) + '.', kind.note, ...tokenNorm.notes].filter(Boolean).join(' ');
  state.checks.push(check('token', kind.kind === 'unusual' ? 'warn' : 'ok', 'Token shape is usable', tokenDetail));

  const proxyNorm = normalizeProxy(input.proxy || '');
  if (proxyNorm.error) {
    state.checks.push(check('proxy', 'fail', 'Proxy address', proxyNorm.error, proxyNorm.error));
    state.checks.push(check('held', 'ok', 'Token was not sent', 'Nothing was sent to GitLab.'));
    return finish();
  }
  const settings = { url: state.url, token: tokenNorm.token, caFile: String(input.caFile || '').trim(), proxy: proxyNorm.proxy };
  if (input.proxy && String(input.proxy).includes('@')) secrets.push(String(input.proxy));

  let choice;
  try {
    choice = chooseProxy(state.url, settings.proxy);
  } catch (err) {
    const explained = explainNetworkError(err, state.url, null);
    state.checks.push(check('proxy', 'fail', explained.title, explained.detail, explained.fix));
    state.checks.push(check('held', 'ok', 'Token was not sent', 'Nothing was sent to GitLab.'));
    return finish();
  }
  if (settings.caFile) {
    try {
      caOptions(settings.caFile);
      state.checks.push(check('ca', 'ok', 'Company CA certificate found', 'Pasted PEM certificate.'));
    } catch (err) {
      const explained = explainNetworkError(err, state.url, null);
      state.checks.push(check('ca', 'fail', explained.title, explained.detail, explained.fix));
      state.checks.push(check('held', 'ok', 'Token was not sent', 'Nothing was sent to GitLab.'));
      return finish();
    }
  }
  if (choice.proxy) {
    state.checks.push(check('proxy', 'ok', `Using proxy ${redactProxy(choice.proxy)}`, choice.source === 'env' ? 'From HTTPS_PROXY / HTTP_PROXY. Choose “Connect directly” if GitLab is only reachable on the VPN.' : 'From Settings.'));
  } else if (settings.proxy === 'direct') {
    state.checks.push(check('proxy', 'ok', 'Connecting directly', 'The environment proxy is ignored for GitLab.'));
  }

  const urlObject = new URL(state.url);
  if (urlObject.protocol === 'http:' && !isLoopback(urlObject.hostname)) {
    const httpsUrl = `https://${urlObject.host}${urlObject.pathname === '/' ? '' : urlObject.pathname}`;
    const upgraded = await probe(settings, httpsUrl, 5000);
    if (upgraded.error && isCertError(upgraded.error)) {
      state.url = httpsUrl;
      settings.url = httpsUrl;
      state.checks.push(check('https', 'warn', 'Switched the address to https://', 'The server has a certificate, but it is not trusted yet. The next check explains how to add the company CA. The token is not sent over plain HTTP.'));
    } else if (!upgraded.error && ['gitlab', 'html', 'signin', 'miss'].includes(interpret(upgraded.res).type)) {
      state.url = httpsUrl;
      settings.url = httpsUrl;
      state.checks.push(check('https', 'ok', 'Switched the address to https://', 'The token will not be sent over plain HTTP.'));
    } else {
      state.checks.push(check('https', 'warn', 'This address is http://', 'https:// did not answer, so a token would travel in clear text.', 'Use the https:// address from your browser if GitLab has one.'));
    }
  }

  let reached = await probe(settings, state.url, 20000);
  if (reached.error) {
    const explained = explainNetworkError(reached.error, reached.url, choice.proxy ? { proxy: redactProxy(choice.proxy) } : null);
    state.checks.push(check('network', 'fail', explained.title, explained.detail, explained.fix));
    state.checks.push(check('held', 'ok', 'Token was not sent', 'The token stayed on this machine because GitLab never answered.'));
    return finish();
  }

  log('Reachability check, no token', reached.res, false);
  let seen = interpret(reached.res);
  if (seen.type === 'miss') {
    const pathName = new URL(state.url).pathname;
    if (pathName && pathName !== '/') {
      const origin = new URL(state.url).origin;
      const again = await probe(settings, origin, 20000);
      if (!again.error && interpret(again.res).type === 'gitlab') {
        state.url = origin;
        settings.url = origin;
        reached = again;
        seen = interpret(again.res);
        state.checks.push(check('path', 'ok', `GitLab answered at ${origin}`, 'The extra path was not part of the API, so it was dropped. Saving will store this shorter address.'));
      }
    }
  }

  if (!reached.error && seen.res && seen.res.finalUrl) {
    const adopted = baseFromApiUrl(seen.res.finalUrl);
    if (adopted && adopted !== state.url && interpret(seen.res).type === 'gitlab') {
      state.checks.push(check('path', 'ok', `GitLab lives at ${adopted}`, 'The server redirected the API there. Saving will store this address. The token is not sent anywhere else.'));
      state.url = adopted;
      settings.url = adopted;
    }
  }

  const forced = !!input.sendAnyway && (seen.type === 'signin' || seen.type === 'html');
  if (forced) {
    state.checks.push(check('forced', 'warn', 'Sent the token anyway, as you asked', `A sign-in or web page answered the check made without a token. The token was sent only to ${new URL(state.url).host}, never to the sign-in address.`, 'The result below shows whether the token gets through that page.'));
  } else if (seen.type === 'signin') {
    state.canForce = true;
    state.checks.push(check('network', 'fail', 'A sign-in page answered instead of the GitLab API', `The address redirected to ${seen.res.redirectBlocked || 'a sign-in page'}. That check was made without the token, so this does not yet say whether the token works.`, 'Use “Try with token anyway” to send the token to this host only and see what happens. Otherwise check the URL is the GitLab site itself, ask IT whether /api/v4 accepts a personal access token, and connect the VPN if GitLab is internal.'));
    state.checks.push(check('held', 'ok', 'Token was not sent', 'The token stayed on this machine. It was not sent to the sign-in page.'));
    return finish();
  }
  if (seen.type === 'redirect') {
    state.checks.push(check('network', 'fail', 'GitLab redirected to a different address', `The API redirected to ${seen.res.redirectBlocked}. The token is only sent to ${new URL(state.url).host}.`, 'Use the GitLab address you see after signing in in the browser. If GitLab is under a subpath, include it, for example https://git.company.com/gitlab.'));
    state.checks.push(check('held', 'ok', 'Token was not sent', 'The token stayed on this machine and was not sent to the other address.'));
    return finish();
  }
  if (!forced && (seen.type === 'html' || seen.type === 'other' || seen.type === 'miss')) {
    if (seen.type === 'html') state.canForce = true;
    state.checks.push(check('network', 'fail', 'That address is not the GitLab API', seen.type === 'html' ? 'The server returned a web page.' : `The server responded with HTTP ${seen.res ? seen.res.status : 'an unexpected result'}.`, 'Use only the site root, for example https://gitlab.mycompany.com. If GitLab is served from a subpath, include it (https://git.company.com/gitlab).'));
    state.checks.push(check('held', 'ok', 'Token was not sent', 'The token stayed on this machine.'));
    return finish();
  }

  const versionHint = seen.json && seen.json.version ? ` GitLab ${seen.json.version}.` : '';
  if (!forced) state.checks.push(check('network', 'ok', `Reached the GitLab API ${howReached(reached.res)}`, `The server answered before the token was sent.${versionHint}`));

  state.tokenSent = true;
  const selfUrl = apiUrl(state.url, '/personal_access_tokens/self');
  let self;
  try {
    self = await gitlabRequest(settings, selfUrl);
  } catch (err) {
    const explained = explainNetworkError(err, selfUrl, choice.proxy ? { proxy: redactProxy(choice.proxy) } : null);
    state.checks.push(check('auth', 'fail', explained.title, `${explained.detail} The token was sent only to ${new URL(state.url).host}.`, explained.fix));
    return finish();
  }
  log('Token check (personal_access_tokens/self)', self, true);

  if (self.redirectBlocked || signInTarget(self) || looksLikeHtml(self)) {
    const sentOnly = `The token was sent only to ${new URL(state.url).host}.`;
    if (self.redirectBlocked && !signInTarget(self)) {
      state.checks.push(check('auth', 'fail', 'GitLab redirected the token request', `The API redirected to ${self.redirectBlocked}. The token was not sent there. ${sentOnly}`, 'Use the GitLab address you see in the browser after any redirect. The token is never forwarded to a different host.'));
    } else {
      state.checks.push(check('auth', 'fail', 'A sign-in page intercepted the API', `GitLab or a proxy in front of it redirected the token request${self.redirectBlocked ? ` toward ${self.redirectBlocked}` : ''}. ${sentOnly}`, 'Ask IT whether /api/v4 is excluded from the company sign-in proxy. Personal access tokens cannot pass a browser sign-in wall.'));
    }
    return finish();
  }

  const selfJson = tryJson(self.body) || {};
  const selfMessage = jsonMessage(selfJson);
  if (self.status === 401) {
    const why = /expir/i.test(selfMessage) ? 'GitLab says this token is expired.' : /revok/i.test(selfMessage) ? 'GitLab says this token has been revoked.' : 'GitLab rejected the token.';
    state.checks.push(check('auth', 'fail', 'Token was rejected', `${why}${selfMessage ? ` GitLab said: ${selfMessage}` : ''}`, 'Create a new personal access token and paste the whole value. GitLab shows it only once. Check it is for this GitLab site, not gitlab.com, if you use a company server.'));
    return finish();
  }
  if (self.status === 429) {
    const retry = headerValue(self.headers, 'retry-after');
    state.checks.push(check('auth', 'fail', 'GitLab rate limited the test', retry ? `Wait ${retry} seconds and test again.` : 'Wait a moment and test again.', ''));
    return finish();
  }

  let meta = seen.json && seen.json.version ? seen.json : null;
  const loadMeta = async () => {
    if (meta && meta.version) return;
    try {
      const res = await gitlabRequest(settings, apiUrl(state.url, '/metadata'));
      const json = tryJson(res.body);
      if (res.status >= 200 && res.status < 300 && json) meta = json;
      else {
        const versionRes = await gitlabRequest(settings, apiUrl(state.url, '/version'));
        const versionJson = tryJson(versionRes.body);
        if (versionRes.status >= 200 && versionRes.status < 300 && versionJson) meta = versionJson;
      }
    } catch { /* plan is optional */ }
  };

  if (self.status === 404) {
    return finish(await legacyAuth(state, settings, selfMessage));
  }
  if (self.status === 403) {
    const needed = scopesFrom(self, selfJson);
    const list = needed.length ? needed.join(' or ') : 'read_api';
    state.checks.push(check('scope', 'fail', 'Token is missing read_api', `GitLab accepted the token but refused this API.${selfMessage ? ` ${selfMessage}` : ''} It needs one of: ${list}.`, `${PAT_FIX} read_api is the one this tool needs.`));
    return finish();
  }
  if (self.status < 200 || self.status >= 300 || !selfJson.scopes && !selfJson.granular_scopes && !selfJson.name) {
    state.checks.push(check('auth', 'fail', `GitLab returned HTTP ${self.status}`, selfMessage || 'The token could not be checked.', 'Run the test again. If it persists, confirm the address is the API of the GitLab you sign in to.'));
    return finish();
  }

  if (selfJson.revoked || selfJson.active === false) {
    state.checks.push(check('auth', 'fail', 'Token is not active', selfJson.revoked ? 'GitLab says this token has been revoked.' : 'GitLab says this token is not active.', PAT_FIX));
    return finish();
  }

  const expiry = expiryInfo(selfJson.expires_at);
  const tokenName = selfJson.name ? `“${selfJson.name}”` : 'the token';
  state.checks.push(check('auth', expiry.status === 'fail' ? 'fail' : 'ok', expiry.status === 'fail' ? 'Token is expired' : `Token ${tokenName} was accepted`, expiry.detail, expiry.fix));
  if (expiry.status === 'fail') return finish();
  if (expiry.status === 'warn') state.checks.push(check('expiry', 'warn', 'Token expires soon', expiry.detail, expiry.fix));

  const scopes = Array.isArray(selfJson.scopes) ? selfJson.scopes : [];
  const granular = Array.isArray(selfJson.granular_scopes) ? selfJson.granular_scopes : [];
  const bearerNote = self.retriedBearer ? ' The PRIVATE-TOKEN header was rejected and Bearer worked, which usually means a company proxy removes PRIVATE-TOKEN. Later requests use Bearer.' : '';
  if (scopes.some((scope) => READ_SCOPES.has(scope))) {
    const broad = scopes.includes('api') ? ' The api scope can change data; this tool only sends read requests. read_api would have been enough.' : '';
    state.checks.push(check('scope', 'ok', scopes.includes('read_api') ? 'read_api is enabled' : 'api scope is enabled', `Epic queries can use this token.${broad}${bearerNote}`));
  } else if (granular.length) {
    state.checks.push(check('scope', 'warn', 'Fine-grained token', `This token does not have the read_api scope. It has fine-grained permissions instead. Epic queries work only if those permissions include read access to the group that owns the epics.${bearerNote}`, 'If a query returns 403, edit the token and allow read access to that group, or create a token with read_api.'));
  } else {
    state.checks.push(check('scope', 'fail', 'Token cannot read the API', `Scopes on this token: ${scopes.length ? scopes.join(', ') : 'none'}. Epic queries need read_api.`, PAT_FIX));
    return finish();
  }

  await loadMeta();
  if (meta && meta.version) state.version = meta.version;
  const plan = planCheck(meta);
  if (plan) state.checks.push(plan);

  const canReadUser = scopes.includes('api') || scopes.includes('read_user') || granular.length > 0 || scopes.length === 0;
  if (canReadUser) {
    try {
      const userRes = await gitlabRequest(settings, apiUrl(state.url, '/user'));
      const user = tryJson(userRes.body);
      if (userRes.status >= 200 && userRes.status < 300 && user) {
        state.user = user.name || null;
        state.username = user.username || null;
        state.checks.push(accountCheck(user));
      } else if (userRes.status === 403) {
        state.checks.push(check('account', 'ok', 'Name not available', 'The token has no read_user scope, so your name is hidden. Queries do not need that scope.'));
      }
    } catch { /* name is optional */ }
  } else {
    state.checks.push(check('account', 'ok', 'Name not available', 'The token has no read_user scope, so your name is hidden. Queries do not need that scope.'));
  }

  return finish();

  async function legacyAuth(current, currentSettings, priorMessage) {
    let userRes;
    try {
      userRes = await gitlabRequest(currentSettings, apiUrl(current.url, '/user'));
    } catch (err) {
      const explained = explainNetworkError(err, current.url, null);
      current.checks.push(check('auth', 'fail', explained.title, explained.detail, explained.fix));
      return pack(current);
    }
    const user = tryJson(userRes.body) || {};
    if (userRes.status === 401) {
      current.checks.push(check('auth', 'fail', 'Token was rejected', jsonMessage(user) || priorMessage || 'GitLab rejected the token.', PAT_FIX));
      return pack(current);
    }
    if (userRes.status >= 200 && userRes.status < 300 && (user.username || user.name)) {
      current.user = user.name || null;
      current.username = user.username || null;
      current.checks.push(check('auth', 'ok', 'Token was accepted', 'This GitLab version does not report token scopes. If a query returns 403, edit the token and enable read_api.'));
      current.checks.push(accountCheck(user));
      await loadMeta();
      if (meta && meta.version) current.version = meta.version;
      const plan = planCheck(meta);
      if (plan) current.checks.push(plan);
      return pack(current);
    }
    if (userRes.status === 403) {
      current.checks.push(check('scope', 'fail', 'Token cannot read this API', jsonMessage(user) || 'GitLab refused /user.', PAT_FIX));
      return pack(current);
    }
    current.checks.push(check('auth', 'fail', `GitLab returned HTTP ${userRes.status}`, jsonMessage(user) || priorMessage || 'The token could not be checked.', PAT_FIX));
    return pack(current);
  }
}

module.exports = { testConnection };
