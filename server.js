// gitlab-query — zero-dependency Node server.
// Serves a small web page and proxies read-only queries to GitLab, so the access token
// stays on the server and never reaches the browser.
if (typeof fetch !== 'function') {
  console.error('gitlab-query needs Node.js 18 or newer (you have ' + process.version + '). Download the current LTS from https://nodejs.org and try again.');
  process.exit(1);
}
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3180;
const PUBLIC_DIR = path.join(__dirname, 'public');
const ENV_FILE = path.join(__dirname, '.env');

// Settings come from the environment, falling back to .env next to server.js.
function readEnvFile() {
  const out = {};
  try {
    for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* no .env yet */ }
  return out;
}
function settings() {
  const f = readEnvFile();
  const url = (process.env.GITLAB_URL || f.GITLAB_URL || '').replace(/\/+$/, '');
  const token = process.env.GITLAB_TOKEN || f.GITLAB_TOKEN || '';
  return { url, token };
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// --- GitLab client -------------------------------------------------------------------------
async function gl(apiPath, params = {}, { all = false, maxPages = 20 } = {}) {
  const { url, token } = settings();
  if (!url || !token) throw new HttpError(400, 'GitLab URL and token are not set up yet (use Settings).');
  const results = [];
  let page = 1;
  for (;;) {
    const u = new URL(`${url}/api/v4${apiPath}`);
    for (const [k, v] of Object.entries({ per_page: 100, ...params, page })) {
      if (v !== undefined && v !== '' && v !== null) u.searchParams.set(k, v);
    }
    let res;
    try {
      res = await fetch(u, { headers: { 'PRIVATE-TOKEN': token, Accept: 'application/json' } });
    } catch (err) {
      throw new HttpError(502, `Couldn't reach ${url}: ${err.cause?.message || err.message}`);
    }
    if (!res.ok) {
      let detail = '';
      try { const j = await res.json(); detail = j.message || j.error || ''; if (typeof detail === 'object') detail = JSON.stringify(detail); } catch { /* not json */ }
      const hint = res.status === 401 ? 'token rejected' : res.status === 403 ? 'token lacks access (needs read_api)' : res.status === 404 ? 'not found, or no access' : '';
      throw new HttpError(res.status, `GitLab ${res.status} on ${apiPath}${hint ? ` — ${hint}` : ''}${detail ? `: ${detail}` : ''}`);
    }
    const data = await res.json();
    if (!all) return data;
    results.push(...data);
    const next = res.headers.get('x-next-page');
    if (!next || page >= maxPages) return results;
    page = Number(next);
  }
}

const enc = encodeURIComponent;

// Run fn over items with limited concurrency.
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n], n); }
  }));
  return out;
}

const slimUser = (u) => (u ? { name: u.name, username: u.username } : null);

function slimEpic(e) {
  return {
    id: e.id, iid: e.iid, group_id: e.group_id, title: e.title, state: e.state,
    web_url: e.web_url, labels: e.labels || [], author: slimUser(e.author),
    start_date: e.start_date || null, due_date: e.due_date || null,
    created_at: e.created_at, updated_at: e.updated_at,
    description: e.description || '',
    parent_iid: e.parent_iid || null,
  };
}

async function getNotes(groupId, iid, opts) {
  let notes;
  try {
    notes = await gl(`/groups/${groupId}/epics/${iid}/notes`, { sort: 'asc', order_by: 'created_at' }, { all: true });
  } catch (err) {
    // Some GitLab versions only accept the global epic id here.
    if (err.status === 404 && opts.epicId) {
      notes = await gl(`/groups/${groupId}/epics/${opts.epicId}/notes`, { sort: 'asc', order_by: 'created_at' }, { all: true });
    } else throw err;
  }
  return notes
    .filter((n) => opts.system || !n.system)
    .filter((n) => !opts.since || n.created_at >= opts.since)
    .map((n) => ({ id: n.id, author: slimUser(n.author), created_at: n.created_at, updated_at: n.updated_at, system: !!n.system, body: n.body || '' }));
}

// Build an epic node: details, comments, issues, and (recursively) child epics.
async function buildEpic(groupId, iid, opts, depth, stats) {
  const e = await gl(`/groups/${groupId}/epics/${iid}`);
  const node = slimEpic(e);
  stats.epics++;
  const tasks = [];
  if (opts.comments) {
    tasks.push(getNotes(e.group_id, e.iid, { ...opts, epicId: e.id }).then((n) => { node.notes = n; stats.notes += n.length; })
      .catch((err) => { node.notes = []; node.notesError = err.message; }));
  }
  if (opts.issues) {
    tasks.push(gl(`/groups/${e.group_id}/epics/${e.iid}/issues`, {}, { all: true }).then((list) => {
      node.issues = list.map((i) => ({ iid: i.iid, title: i.title, state: i.state, web_url: i.web_url, labels: i.labels || [], assignees: (i.assignees || []).map(slimUser), due_date: i.due_date || null, project: (i.references?.full || '').replace(/#\d+$/, '') }));
      stats.issues += node.issues.length;
    }).catch((err) => { node.issues = []; node.issuesError = err.message; }));
  }
  let kids = [];
  if (opts.children && depth < opts.depth) {
    tasks.push(gl(`/groups/${e.group_id}/epics/${e.iid}/epics`, {}, { all: true }).then((l) => { kids = l; }));
  }
  await Promise.all(tasks);
  node.children = [];
  if (kids.length) {
    kids.sort((a, b) => a.iid - b.iid);
    node.children = await pool(kids, 4, (k) => buildEpic(k.group_id, k.iid, opts, depth + 1, stats).catch((err) => ({ ...slimEpic(k), children: [], error: err.message })));
  } else if (opts.children && depth >= opts.depth) {
    node.childrenTruncated = true;
  }
  return node;
}

// Accept an epic web address or "group/path&12" / "group/path#12" / "group/path 12".
function parseEpicRef(ref, base) {
  ref = (ref || '').trim();
  let m = ref.match(/^(https?:\/\/[^/]+)(?:\/.*?)?\/groups\/(.+?)\/-\/epics\/(\d+)/);
  if (m) {
    if (base && m[1].toLowerCase() !== base.toLowerCase()) throw new HttpError(400, `That address is on ${m[1]}, not the configured GitLab (${base}). The token is only ever sent to the configured server.`);
    return { group: m[2], iid: Number(m[3]) };
  }
  m = ref.match(/^\/?(.+?)\s*[&#\s]\s*(\d+)$/);
  if (m) return { group: m[1].replace(/^\/|\/$/g, ''), iid: Number(m[2]) };
  throw new HttpError(400, 'Enter an epic address (…/groups/my-group/-/epics/12) or "my-group/sub-group&12".');
}

// --- routes ----------------------------------------------------------------------------------
const bool = (v, d) => (v == null ? d : v === '1' || v === 'true');

async function route(req, res, url) {
  const q = Object.fromEntries(url.searchParams);
  if (url.pathname === '/api/config') {
    const s = settings();
    return { url: s.url, hasToken: !!s.token };
  }
  if (url.pathname === '/api/settings' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req) || '{}');
    const cur = settings();
    const newUrl = String(body.url ?? cur.url).trim().replace(/\/+$/, '');
    const newToken = body.token ? String(body.token).trim() : cur.token;
    if (!/^https?:\/\/[^\s]+$/.test(newUrl)) throw new HttpError(400, 'GitLab URL must start with http:// or https://');
    fs.writeFileSync(ENV_FILE, `GITLAB_URL=${newUrl}\nGITLAB_TOKEN=${newToken}\n`, { mode: 0o600 });
    delete process.env.GITLAB_URL; delete process.env.GITLAB_TOKEN; // .env now wins
    return { url: newUrl, hasToken: !!newToken };
  }
  if (url.pathname === '/api/test') {
    const me = await gl('/user');
    const { url: base } = settings();
    let version = null;
    try { version = (await gl('/version')).version; } catch { /* not allowed */ }
    return { user: me.name, username: me.username, version, url: base };
  }
  if (url.pathname === '/api/epic') {
    const { url: base } = settings();
    const ref = parseEpicRef(q.ref, base);
    const opts = {
      comments: bool(q.comments, true), system: bool(q.system, false), issues: bool(q.issues, false),
      children: bool(q.children, true), depth: Math.min(Math.max(Number(q.depth) || 3, 0), 8),
      since: q.since ? new Date(q.since).toISOString() : '',
    };
    const stats = { epics: 0, notes: 0, issues: 0 };
    const tree = await buildEpic(enc(ref.group), ref.iid, opts, 0, stats);
    return { tree, stats, fetched_at: new Date().toISOString() };
  }
  if (url.pathname === '/api/epics') {
    if (!q.group) throw new HttpError(400, 'Enter a group.');
    const params = { state: q.state || 'opened', search: q.search || undefined, labels: q.labels || undefined, include_descendant_groups: 'true', order_by: 'updated_at', sort: 'desc' };
    const list = await gl(`/groups/${enc(q.group)}/epics`, params, { all: true, maxPages: 3 });
    return { epics: list.map((e) => ({ iid: e.iid, group_id: e.group_id, title: e.title, state: e.state, web_url: e.web_url, labels: e.labels || [], parent_iid: e.parent_iid || null, start_date: e.start_date, due_date: e.due_date, updated_at: e.updated_at, group: (e.web_url.match(/\/groups\/(.+?)\/-\/epics/) || [])[1] || q.group })) };
  }
  throw new HttpError(404, 'Not found');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) { reject(new HttpError(413, 'Too large')); req.destroy(); } });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    try {
      const data = await route(req, res, url);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      res.writeHead(status === 401 ? 502 : status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }
  const file = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
})
  .on('error', (err) => {
    console.error(err.code === 'EADDRINUSE'
      ? `Port ${PORT} is already in use — probably gitlab-query is already running. Open http://localhost:${PORT}, or stop the other copy first.`
      : err.message);
    process.exit(1);
  })
  .listen(PORT, '127.0.0.1', () => {
    const s = settings();
    console.log(`gitlab-query is running — open http://localhost:${PORT} in your browser`);
    console.log(s.url && s.token ? `Connected to ${s.url}` : 'No GitLab connection yet: click Settings in the page and enter your GitLab URL and token.');
  });
