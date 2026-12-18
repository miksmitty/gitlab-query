// GitLab URL, token, proxy, and CA settings. The token is never returned to the browser.
const fs = require('fs');
const path = require('path');

const ENV_FILE = process.env.GITLAB_ENV_FILE || path.join(__dirname, '..', '.env');
const { screenTarget } = require('./destinations');

const PAT_FIX = 'Create a personal access token: in GitLab, avatar → Edit profile → Access tokens → Add new token. Enable read_api. Enable read_user only if you want your name shown. Copy the token when GitLab shows it — it is shown once.';

// Longest prefix first so glrtr- is not classified as glrt-.
const REJECTED_PREFIXES = [
  ['gljsrt-', 'job-scoped runner token'],
  ['glrtr-', 'runner registration token'],
  ['glagent-', 'GitLab agent token'],
  ['glffct-', 'feature flag client token'],
  ['glsoat-', 'SCIM token'],
  ['glcbt-', 'CI/CD job token'],
  ['glptt-', 'pipeline trigger token'],
  ['glimt-', 'incoming mail token'],
  ['gloas-', 'OAuth application secret'],
  ['gldt-', 'deploy token'],
  ['glft-', 'feed token'],
  ['glrt-', 'runner authentication token'],
  ['glwt-', 'workspace token'],
];

const URL_SUFFIXES = [
  { re: /\/groups\/.+\/-\/epics\/\d+\/?$/i, note: 'Used the GitLab site from the epic link. Paste that link in the query box, not in Settings.' },
  { re: /\/api\/v4\/?$/i, note: 'Removed /api/v4. The tool adds the API path itself.' },
  { re: /\/api\/?$/i, note: 'Removed /api. The tool adds the API path itself.' },
  { re: /\/users\/sign_in\/?$/i, note: 'Removed the sign-in page from the address.' },
  { re: /\/users\/auth\/.*$/i, note: 'Removed the sign-in path from the address.' },
  { re: /\/-\/profile(?:\/.*)?$/i, note: 'Removed the profile path from the address.' },
  { re: /\/dashboard(?:\/.*)?$/i, note: 'Removed /dashboard from the address.' },
];

function unescapeQuoted(value) {
  return value.replace(/\\(.)/g, (_, ch) => (ch === 'n' ? '\n' : ch));
}

function readEnvFile(file = ENV_FILE) {
  const out = {};
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.replace(/^export\s+/, '').match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = unescapeQuoted(value.slice(1, -1));
    else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '').trim();
    out[match[1]] = value;
  }
  return out;
}

function quoteEnv(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

function writeSettings(settings, file = ENV_FILE) {
  const lines = [
    '# gitlab-query settings. Private to this machine. Do not commit this file.',
    `GITLAB_URL=${quoteEnv(settings.url || '')}`,
    `GITLAB_TOKEN=${quoteEnv(settings.token || '')}`,
    `GITLAB_CA_FILE=${quoteEnv(settings.caFile || '')}`,
    `GITLAB_PROXY=${quoteEnv(settings.proxy || '')}`,
    '',
  ];
  fs.writeFileSync(file, lines.join('\n'), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
}

function pick(env, file, key) {
  if (env[key] != null && env[key] !== '') return env[key];
  return file[key] || '';
}

// GITLAB_CA_FILE is set by whoever runs the server and may name a PEM file. The settings form may not.
function certificateText(value) {
  if (!value || value.includes('-----BEGIN CERTIFICATE-----')) return value;
  try { return fs.readFileSync(value, 'utf8').trim(); } catch { return value; }
}

function loadSettings(file = ENV_FILE, env = process.env) {
  const saved = readEnvFile(file);
  return {
    url: String(pick(env, saved, 'GITLAB_URL')).replace(/\/+$/, ''),
    token: normalizeToken(pick(env, saved, 'GITLAB_TOKEN')).token,
    caFile: certificateText(String(pick(env, saved, 'GITLAB_CA_FILE') || '').trim()),
    proxy: String(pick(env, saved, 'GITLAB_PROXY') || '').trim(),
  };
}

function normalizeUrl(input) {
  const notes = [];
  let raw = String(input ?? '').trim();
  if (!raw) return { url: '', notes, error: 'Enter the GitLab address, for example https://gitlab.mycompany.com.' };
  if (/\s/.test(raw)) {
    raw = raw.replace(/\s+/g, '');
    notes.push('Removed spaces from the address.');
  }
  if (!/^https?:\/\//i.test(raw)) {
    raw = `https://${raw.replace(/^\/+/, '')}`;
    notes.push('Added https://.');
  }
  let parsed;
  try { parsed = new URL(raw); } catch { return { url: '', notes, error: 'That GitLab address is not a valid URL.' }; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return { url: '', notes, error: 'GitLab URL must start with http:// or https://.' };
  if (parsed.username || parsed.password) {
    return { url: '', notes, error: 'The address contains a username or password. Paste the token in the token field instead.' };
  }
  if (parsed.search) notes.push('Ignored extra query parameters.');
  if (parsed.hash) notes.push('Ignored the #… part of the address.');
  let pathName = parsed.pathname.replace(/\/+$/, '');
  for (const suffix of URL_SUFFIXES) {
    if (suffix.re.test(pathName)) {
      pathName = pathName.replace(suffix.re, '').replace(/\/+$/, '');
      notes.push(suffix.note);
      break;
    }
  }
  const url = `${parsed.origin}${pathName}`;
  return { url, notes, error: null };
}

function normalizeToken(input) {
  const notes = [];
  if (input == null) return { token: '', notes };
  let raw = String(input).replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').trim();
  if (!raw) return { token: '', notes };
  const embedded = raw.match(/\bgl(?:pat|dt|rt|rtr|cbt|ptt|ft|imt|oas|agent|ffct|soat|wt|jsrt)-[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/);
  if (embedded && raw !== embedded[0]) {
    raw = embedded[0];
    notes.push('Extracted the token from the pasted text. Only the token itself is needed.');
  }
  const unquoted = raw.replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
  if (unquoted !== raw) notes.push('Removed quotes around the token.');
  raw = unquoted;
  const stripped = raw.replace(/^(?:PRIVATE-TOKEN|JOB-TOKEN|Authorization)\s*[:=]\s*/i, '').replace(/^Bearer\s+/i, '').trim();
  if (stripped !== raw) notes.push('Removed a header prefix. Only the token itself is needed.');
  raw = stripped;
  if (/\s/.test(raw)) {
    raw = raw.replace(/\s+/g, '');
    notes.push('Removed spaces and line breaks. Copying a token from chat or email often adds them.');
  }
  return { token: raw, notes };
}

function classifyToken(token) {
  if (!token) return { ok: false, kind: 'missing', label: 'not set', fix: PAT_FIX };
  if (/^https?:\/\//i.test(token)) {
    return { ok: false, kind: 'url', label: 'web address', fix: 'That looks like a web address. Put the GitLab site in the URL field and paste only the token here.' };
  }
  if (/_gitlab_session(?:=|$)/i.test(token)) {
    return { ok: false, kind: 'cookie', label: 'session cookie', fix: `That is a browser session cookie. ${PAT_FIX}` };
  }
  const rejected = REJECTED_PREFIXES.find(([prefix]) => token.startsWith(prefix));
  if (rejected) {
    return { ok: false, kind: rejected[0], label: rejected[1], fix: `That is a ${rejected[1]}, and it cannot call the API this tool uses. ${PAT_FIX}` };
  }
  if (token.startsWith('glpat-')) {
    if (token.length < 20) {
      return { ok: false, kind: 'short', label: 'incomplete access token', fix: 'The token looks cut off. Paste the full value GitLab showed when you created it.' };
    }
    return { ok: true, kind: 'access', label: 'personal, group, or project access token' };
  }
  if (token.length < 20) {
    return { ok: false, kind: 'short', label: 'too short', fix: 'That value is shorter than a GitLab access token. Paste the whole token. GitLab shows it only once, when you create it.' };
  }
  if (/[^\x21-\x7E]/.test(token)) {
    return { ok: false, kind: 'characters', label: 'token with unusual characters', fix: 'The token contains characters that cannot be sent in a header. Copy it again straight from GitLab.' };
  }
  if (!/^[A-Za-z0-9_\-.]+$/.test(token)) {
    return { ok: true, kind: 'unusual', label: 'unrecognised token', note: 'This does not look like a typical GitLab token. The connection test will still try it. Self-managed GitLab can use a custom token prefix.' };
  }
  return { ok: true, kind: 'opaque', label: 'token without a glpat- prefix', note: 'No glpat- prefix. That is normal for older tokens and for servers with a custom prefix.' };
}

function normalizeProxy(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { proxy: '', error: null };
  if (raw === 'direct') return { proxy: 'direct', error: null };
  let parsed;
  try { parsed = new URL(raw); } catch { return { proxy: '', error: 'Proxy URL must look like http://proxy.company.com:8080.' }; }
  if (/^socks/i.test(parsed.protocol)) {
    return { proxy: '', error: 'SOCKS proxies are not supported. Use an HTTP proxy, for example http://proxy.company.com:8080, or choose “Connect directly”.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { proxy: '', error: 'Proxy URL must start with http:// or https://.' };
  }
  if (!parsed.hostname) return { proxy: '', error: 'Proxy URL needs a hostname.' };
  return { proxy: parsed.href.replace(/\/$/, ''), error: null };
}

// Merge a settings form onto the saved settings. A blank token keeps the saved token.
// A new proxy does not: the saved token is not sent through a proxy it was not saved with.
function applyBody(current, body) {
  const urlIn = body.url != null && String(body.url).trim() ? String(body.url) : current.url;
  const norm = normalizeUrl(urlIn);
  if (norm.error) return { error: norm.error };
  const blocked = screenTarget(norm.url);
  if (blocked) return { error: blocked };
  let token = current.token;
  if (body.token != null && String(body.token).trim()) {
    const normalized = normalizeToken(body.token);
    const kind = classifyToken(normalized.token);
    if (!kind.ok) return { error: kind.fix };
    token = normalized.token;
  }
  if (!token) return { error: PAT_FIX };
  let proxy = current.proxy || '';
  const tokenProvided = body.token != null && String(body.token).trim() !== '';
  if (Object.prototype.hasOwnProperty.call(body, 'proxy')) {
    const normalized = normalizeProxy(body.proxy);
    if (normalized.error) return { error: normalized.error };
    const next = normalized.proxy;
    const carries = next && next !== 'direct';
    if (carries && next !== (current.proxy || '') && !tokenProvided) {
      return { error: 'Paste the personal access token again when you change the proxy. The saved token stays on this server and is not sent through a new proxy.' };
    }
    proxy = normalized.proxy;
  }
  const ca = acceptCa(body.caFile != null ? body.caFile : (current.caFile || ''));
  if (ca.error) return { error: ca.error };
  return { settings: { url: norm.url, token, caFile: ca.caFile, proxy } };
}

function acceptCa(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { caFile: '' };
  if (raw.includes('-----BEGIN CERTIFICATE-----')) {
    if (!raw.includes('-----END CERTIFICATE-----')) return { error: 'The certificate text is incomplete. Paste the whole PEM, including the END line.' };
    return { caFile: raw };
  }
  return { error: 'Paste the company CA certificate (the text starts with -----BEGIN CERTIFICATE-----). A file path is not read.' };
}

module.exports = {
  ENV_FILE,
  PAT_FIX,
  readEnvFile,
  writeSettings,
  loadSettings,
  normalizeUrl,
  normalizeToken,
  classifyToken,
  normalizeProxy,
  applyBody,
};
