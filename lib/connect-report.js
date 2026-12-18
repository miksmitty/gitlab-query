// Checklist rows for the connection test: what we found, and what to do about it.
const { looksLikeHtml, headerValue } = require('./net');
const { apiUrl, gitlabRequest, tryJson } = require('./gitlab');

function check(id, status, title, detail, fix) {
  return { id, status, title, detail: detail || '', fix: fix || '' };
}

function pack(state) {
  const ok = state.checks.every((item) => item.status !== 'fail');
  const failed = state.checks.find((item) => item.status === 'fail');
  let summary = state.summary;
  if (!summary) {
    if (ok && state.user) summary = `Connected as ${state.user}${state.username ? ` (@${state.username})` : ''}${state.version ? ` — GitLab ${state.version}` : ''}.`;
    else if (ok) summary = `Connected to ${state.url || 'GitLab'}${state.version ? ` — GitLab ${state.version}` : ''}.`;
    else summary = failed ? failed.title : 'Connection failed.';
  }
  return {
    ok,
    summary,
    checks: state.checks,
    url: state.url || '',
    user: state.user || null,
    username: state.username || null,
    version: state.version || null,
    tokenSent: !!state.tokenSent,
    trace: state.trace || [],
    tokenInfo: state.tokenInfo || null,
    canForce: !!state.canForce,
  };
}

function seal(result, secrets) {
  const redact = (text) => {
    let out = String(text || '');
    for (const secret of secrets) {
      if (secret && String(secret).length >= 8) out = out.split(secret).join('(token)');
    }
    return out;
  };
  result.summary = redact(result.summary);
  for (const item of result.checks) {
    item.detail = redact(item.detail);
    item.fix = redact(item.fix);
  }
  return result;
}

function baseFromApiUrl(finalUrl) {
  try {
    const url = new URL(finalUrl);
    const pathName = url.pathname.replace(/\/api\/v4(?:\/.*)?$/, '').replace(/\/+$/, '');
    return `${url.origin}${pathName}`;
  } catch {
    return '';
  }
}

function scopesFrom(res, json) {
  const header = headerValue(res.headers, 'www-authenticate');
  const fromHeader = (header.match(/scope="([^"]+)"/i) || [])[1] || '';
  const fromBody = json && typeof json.scope === 'string' ? json.scope : '';
  return (fromHeader || fromBody).split(/\s+/).filter(Boolean);
}

function signInTarget(res) {
  const blob = `${res.redirectBlocked || ''} ${res.finalUrl || ''}`.toLowerCase();
  if (/\/users\/sign_in|\/users\/auth\/|\/oauth\/|\/saml|\/adfs|login\.microsoftonline|okta\.com|accounts\.google|auth0\.com/.test(blob)) return true;
  if (!looksLikeHtml(res)) return false;
  return /sign in|single sign-on|saml/i.test(String(res.body || '').slice(0, 4000));
}

function interpret(res) {
  if (!res) return { type: 'other' };
  if (res.redirectBlocked && signInTarget(res)) return { type: 'signin', res };
  if (res.redirectBlocked) return { type: 'redirect', res };
  if (res.status === 404) return { type: 'miss', res, json: tryJson(res.body) };
  if (signInTarget(res)) return { type: 'signin', res };
  if (looksLikeHtml(res)) return { type: 'html', res };
  const json = tryJson(res.body);
  if (json && (json.version || json.revision || typeof json.enterprise === 'boolean' || json.kas)) return { type: 'gitlab', res, json };
  if (json && (res.status === 401 || res.status === 403 || json.message || json.error)) return { type: 'gitlab', res, json };
  if (json) return { type: 'json', res, json };
  return { type: 'other', res };
}

async function probe(settings, base, timeout) {
  const url = apiUrl(base, '/metadata');
  try {
    const res = await gitlabRequest({ ...settings, token: '' }, url, { auth: false, timeout });
    return { res, url };
  } catch (error) {
    return { error, url };
  }
}

function howReached(res) {
  if (!res || !res.via) return 'directly';
  if (res.via.proxy) return `through ${res.via.proxy}`;
  if (res.via.noProxy) return 'directly (NO_PROXY matches this host)';
  return 'directly';
}

function expiryInfo(expiresAt) {
  if (!expiresAt) return { status: 'ok', detail: 'No expiry date is set on this token.' };
  const end = Date.parse(`${expiresAt}T23:59:59Z`);
  if (Number.isNaN(end)) return { status: 'ok', detail: `Expiry: ${expiresAt}.` };
  const days = Math.floor((end - Date.now()) / 86400000);
  if (days < 0) return { status: 'fail', detail: `This token expired on ${expiresAt}.`, fix: 'Create a new personal access token and paste it here.' };
  if (days <= 14) {
    const when = days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`;
    return { status: 'warn', detail: `This token expires on ${expiresAt} (${when}).`, fix: 'Create a replacement before it expires so queries keep working.' };
  }
  return { status: 'ok', detail: `Expires on ${expiresAt}.` };
}

function planCheck(meta) {
  if (!meta) return null;
  const version = meta.version ? `GitLab ${meta.version}` : 'GitLab';
  const plan = meta.plan || '';
  if (plan === 'free') {
    return check('plan', 'warn', `${version} (free)`, 'This instance reports the Free plan. Epics are a Premium and Ultimate feature, so epic queries will fail.', 'Point the URL at the company GitLab that hosts your epics, if this is a different server.');
  }
  if (plan === 'premium' || plan === 'ultimate') return check('plan', 'ok', `${version} (${plan})`, 'This plan includes epics.');
  if (plan) return check('plan', 'ok', `${version} (${plan})`, 'Epic queries need Premium or Ultimate. If a query says epics are unavailable, the licence does not include them.');
  const detail = meta.enterprise === false
    ? 'This server does not report an Enterprise licence. Epics need GitLab Premium or Ultimate.'
    : 'The plan is decided per group (this is how GitLab.com works). Epics need a Premium or Ultimate group.';
  return check('plan', 'ok', version, detail);
}

function accountCheck(user) {
  const username = user.username || '';
  if (/^project_\d+_bot_/i.test(username)) {
    return check('account', 'warn', `Project access token (@${username})`, 'A project token can only see that one project. Epic reports need a personal access token, or a group access token for the group that contains the epic.', 'Create a personal access token with read_api, or a group access token on the parent group.');
  }
  if (/^group_\d+_bot_/i.test(username)) {
    return check('account', 'ok', `Group access token (@${username})`, 'It can see epics in its group and subgroups, and nowhere else.');
  }
  const name = user.name || username || 'the token owner';
  return check('account', 'ok', `Signed in as ${name}${username ? ` (@${username})` : ''}`, user.bot ? 'The token belongs to a bot user.' : '');
}

module.exports = {
  check, pack, seal, baseFromApiUrl, scopesFrom, signInTarget, interpret, probe, howReached, expiryInfo, planCheck, accountCheck,
};
