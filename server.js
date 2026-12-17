// gitlab-query — small Node server.
// Serves a small web page and proxies read-only queries to GitLab, so the access token
// stays on the server and never reaches the browser.
if (typeof fetch !== 'function') {
  console.error('gitlab-query needs Node.js 18 or newer (you have ' + process.version + '). Download the current LTS from https://nodejs.org and try again.');
  process.exit(1);
}
const http = require('http');
const fs = require('fs');
const path = require('path');
const { HttpError, gl, parseEpicRef } = require('./lib/gitlab');
const { lookupEpic, lookupEpics, groupSegment } = require('./lib/epic-lookup');
const { testConnection } = require('./lib/connect');
const { loadSettings, writeSettings, applyBody } = require('./lib/settings');
const { assertDestination } = require('./lib/destinations');
const { loadViewerSettings, saveViewerSettings } = require('./lib/db');
const { chooseProxy, redactProxy, proxyHasPassword } = require('./lib/net');

const PORT = process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 3180;
const PUBLIC_DIR = path.join(__dirname, 'public');
const ENV_KEYS = ['GITLAB_URL', 'GITLAB_TOKEN', 'GITLAB_CA_FILE', 'GITLAB_PROXY'];

function configView(saved) {
  let envProxy = '';
  try {
    if (saved.proxy !== 'direct') {
      const sample = saved.url && /^https?:\/\//i.test(saved.url) ? saved.url : 'https://gitlab.example.com';
      const choice = chooseProxy(sample, '');
      if (choice.proxy) envProxy = redactProxy(choice.proxy);
    }
  } catch { /* the connection test reports a bad environment proxy */ }
  const savedProxy = saved.proxy && saved.proxy !== 'direct';
  return {
    url: saved.url,
    hasToken: !!saved.token,
    caFile: String(saved.caFile || '').includes('-----BEGIN CERTIFICATE-----') ? saved.caFile : '',
    direct: saved.proxy === 'direct',
    // A proxy password stays in .env. The field is left blank so a later save cannot drop it.
    proxy: savedProxy && !proxyHasPassword(saved.proxy) ? saved.proxy : '',
    proxySaved: !!savedProxy,
    proxyDisplay: savedProxy ? redactProxy(saved.proxy) : '',
    envProxy,
  };
}

function rememberFileSettings() {
  for (const key of ENV_KEYS) delete process.env[key];
}

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n], n); }
  }));
  return out;
}

const slimUser = (user) => (user ? { name: user.name, username: user.username } : null);

function slimEpic(epic) {
  return {
    id: epic.id, iid: epic.iid, group_id: epic.group_id, title: epic.title, state: epic.state,
    web_url: epic.web_url, labels: epic.labels || [], author: slimUser(epic.author),
    start_date: epic.start_date || null, due_date: epic.due_date || null,
    created_at: epic.created_at, updated_at: epic.updated_at,
    description: epic.description || '',
    parent_iid: epic.parent_iid || null,
  };
}

async function getNotes(groupId, iid, opts) {
  let notes;
  try {
    notes = await gl(`/groups/${groupSegment(groupId)}/epics/${iid}/notes`, { sort: 'asc', order_by: 'created_at' }, { all: true, settings: opts.settings });
  } catch (err) {
    // Some GitLab versions only accept the global epic id here.
    if (err.status === 404 && opts.epicId) {
      notes = await gl(`/groups/${groupSegment(groupId)}/epics/${opts.epicId}/notes`, { sort: 'asc', order_by: 'created_at' }, { all: true, settings: opts.settings });
    } else throw err;
  }
  return notes
    .filter((note) => opts.system || !note.system)
    .filter((note) => !opts.since || note.created_at >= opts.since)
    .map((note) => ({ id: note.id, author: slimUser(note.author), created_at: note.created_at, updated_at: note.updated_at, system: !!note.system, body: note.body || '' }));
}

function keepNotes(notes, opts) {
  return notes
    .filter((note) => opts.system || !note.system)
    .filter((note) => !opts.since || note.created_at >= opts.since);
}

async function buildEpic(groupRef, iid, opts, depth, stats, settings) {
  const loaded = await lookupEpic(groupRef, iid, settings);
  const epic = loaded.epic;
  const node = slimEpic(epic);
  stats.epics++;
  const tasks = [];
  if (opts.comments) {
    if (loaded.notes) {
      node.notes = keepNotes(loaded.notes, opts);
      stats.notes += node.notes.length;
    } else {
      tasks.push(getNotes(epic.group_id, epic.iid, { ...opts, epicId: epic.id, settings }).then((notes) => { node.notes = notes; stats.notes += notes.length; })
        .catch((err) => { node.notes = []; node.notesError = err.message; }));
    }
  }
  if (opts.issues) {
    tasks.push(gl(`/groups/${groupSegment(epic.group_id)}/epics/${epic.iid}/issues`, {}, { all: true, settings }).then((list) => {
      node.issues = list.map((issue) => ({ iid: issue.iid, title: issue.title, state: issue.state, web_url: issue.web_url, labels: issue.labels || [], assignees: (issue.assignees || []).map(slimUser), due_date: issue.due_date || null, project: (issue.references?.full || '').replace(/#\d+$/, '') }));
      stats.issues += node.issues.length;
    }).catch((err) => { node.issues = []; node.issuesError = err.message; }));
  }
  let kids = [];
  if (opts.children && depth < opts.depth) {
    if (loaded.children) kids = loaded.children;
    else tasks.push(gl(`/groups/${groupSegment(epic.group_id)}/epics/${epic.iid}/epics`, {}, { all: true, settings }).then((list) => { kids = list; }).catch((err) => { node.childrenError = err.message; }));
  }
  await Promise.all(tasks);
  node.children = [];
  if (kids.length) {
    kids.sort((a, b) => a.iid - b.iid);
    node.children = await pool(kids, 4, (kid) => buildEpic(kid.groupRef || kid.group_id, kid.iid, opts, depth + 1, stats, settings).catch((err) => ({ ...slimEpic(kid), children: [], error: err.message })));
  } else if (opts.children && depth >= opts.depth) {
    node.childrenTruncated = true;
  }
  return node;
}

const bool = (value, fallback) => (value == null ? fallback : value === '1' || value === 'true');

function guardGitlab(gitlabUrl) {
  if (!gitlabUrl) return;
  let parsed;
  try { parsed = new URL(gitlabUrl); } catch { throw new HttpError(400, 'Enter the GitLab URL, for example https://gitlab.com.'); }
  try { assertDestination(parsed); }
  catch (err) {
    if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return;
    throw new HttpError(400, err.message);
  }
}

function settingsFromBody(saved, body) {
  const merged = applyBody(saved, {
    url: body.url != null ? body.url : saved.url,
    token: body.token,
    caFile: body.caFile != null ? body.caFile : saved.caFile,
    ...(Object.prototype.hasOwnProperty.call(body, 'proxy') ? { proxy: body.proxy } : {}),
  });
  if (merged.error) throw new HttpError(400, merged.error);
  return merged.settings;
}

async function openStore(req) {
  if (!process.env.CURSOR_APP_ID) {
    return {
      current: loadSettings(),
      save(next) {
        writeSettings(next);
        rememberFileSettings();
      },
    };
  }
  const { getIdentity } = await import('./cursor/identity.js');
  let identity;
  try {
    identity = await getIdentity(req);
  } catch {
    throw new HttpError(403, 'Sign in to use GitLab Query.');
  }
  if (!identity || !identity.verified || !identity.sub) throw new HttpError(403, 'Sign in to use GitLab Query.');
  const viewer = `${identity.stage || 'production'}:${identity.sub}`;
  return {
    current: await loadViewerSettings(viewer),
    save(next) { return saveViewerSettings(viewer, next); },
  };
}

async function route(req, url) {
  const query = Object.fromEntries(url.searchParams);
  const store = await openStore(req);
  if (url.pathname === '/api/config' && req.method === 'GET') return configView(store.current);
  if (url.pathname === '/api/settings' && req.method === 'POST') {
    const body = parseJson(await readBody(req));
    const merged = applyBody(store.current, body);
    if (merged.error) throw new HttpError(400, merged.error);
    await store.save(merged.settings);
    return configView(merged.settings);
  }
  if (url.pathname === '/api/test' && (req.method === 'GET' || req.method === 'POST')) {
    const body = req.method === 'POST' ? parseJson(await readBody(req)) : {};
    const candidate = settingsFromBody(store.current, body);
    guardGitlab(candidate.url);
    return testConnection(candidate);
  }
  if (url.pathname === '/api/epic' && req.method === 'GET') {
    const base = store.current.url;
    guardGitlab(base);
    const ref = parseEpicRef(query.ref, base);
    const opts = {
      comments: bool(query.comments, true), system: bool(query.system, false), issues: bool(query.issues, false),
      children: bool(query.children, true), depth: Math.min(Math.max(Number(query.depth) || 3, 0), 8),
      since: query.since ? new Date(query.since).toISOString() : '',
    };
    const stats = { epics: 0, notes: 0, issues: 0 };
    const tree = await buildEpic(ref.group, ref.iid, opts, 0, stats, store.current);
    return { tree, stats, fetched_at: new Date().toISOString() };
  }
  if (url.pathname === '/api/epics' && req.method === 'GET') {
    guardGitlab(store.current.url);
    if (!query.group) throw new HttpError(400, 'Enter a group.');
    const params = { state: query.state || 'opened', search: query.search || undefined, labels: query.labels || undefined, include_descendant_groups: 'true', order_by: 'updated_at', sort: 'desc' };
    const list = await lookupEpics(query.group, params, store.current);
    return { epics: list.map((epic) => ({ iid: epic.iid, group_id: epic.group_id, title: epic.title, state: epic.state, web_url: epic.web_url, labels: epic.labels || [], parent_iid: epic.parent_iid || null, start_date: epic.start_date, due_date: epic.due_date, updated_at: epic.updated_at, group: (epic.web_url.match(/\/groups\/(.+?)\/-\/epics/) || [])[1] || query.group })) };
  }
  throw new HttpError(404, 'Not found');
}

function parseJson(text) {
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'That request was not valid JSON.'); }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 1e6) { reject(new HttpError(413, 'Too large')); req.destroy(); } });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function logConnection(saved) {
  if (!saved.url || !saved.token) {
    console.log('No GitLab connection yet: click Settings in the page and enter your GitLab URL and token.');
    return;
  }
  console.log(`Checking ${saved.url} …`);
  testConnection(saved).then((result) => {
    console.log(result.ok ? result.summary : `✗ ${result.summary}`);
    for (const item of result.checks) {
      if (item.status === 'fail') console.error(`  ${item.detail}${item.fix ? `\n  ${item.fix}` : ''}`);
      else if (item.status === 'warn') console.log(`  ! ${item.title} — ${item.detail}`);
    }
  }).catch((err) => console.error(err.message));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    try {
      const data = await route(req, url);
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
});

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE'
    ? `Port ${PORT} is already in use — probably gitlab-query is already running. Open http://localhost:${PORT}, or stop the other copy first.`
    : err.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const actual = server.address().port;
  console.log(`gitlab-query is running — open http://localhost:${actual} in your browser`);
  logConnection(loadSettings());
});
