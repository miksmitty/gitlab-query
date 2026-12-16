// Fake GitLab (REST v4 subset) for trying gitlab-query without a real server.
// node mock/mock-gitlab.js   ->  http://localhost:3181, token "glpat-demo-token-local-only"
const http = require('http');
const PORT = process.env.MOCK_PORT || 3181;
const BASE = `http://localhost:${PORT}`;
const TOKEN = 'glpat-demo-token-local-only';
const people = { ann: { name: 'Ann Lee', username: 'ann' }, raj: { name: 'Raj Patel', username: 'raj' }, sam: { name: 'Sam Cole', username: 'sam' }, bot: { name: 'GitLab Bot', username: 'bot' } };

const mk = (iid, title, parent, o = {}) => ({
  id: 9000 + iid, iid, group_id: 7, title, state: 'opened', parent_iid: parent,
  web_url: `${BASE}/groups/acme/platform/-/epics/${iid}`, labels: [], author: people.ann,
  start_date: '2026-01-05', due_date: '2026-12-18', created_at: '2026-01-02T09:00:00Z', updated_at: '2026-12-08T16:00:00Z',
  description: 'Scope and success measures for this piece of the programme.', ...o,
});
const epics = [
  mk(1, 'Platform Modernisation Programme', null, { labels: ['status::amber', 'programme'], description: '## Goal\nRetire the legacy estate and move to the new platform by **Q1 2027**.\n\n- Cutover plan\n- Decommission' }),
  mk(2, 'Data migration', 1, { labels: ['status::green'] }),
  mk(3, 'Identity & access', 1, { labels: ['status::red'] }),
  mk(4, 'Decommission legacy hosting', 1, { state: 'closed', labels: ['status::green'] }),
  mk(5, 'Customer data cutover', 2, { labels: ['status::green'] }),
  mk(6, 'Single sign-on rollout', 3, { labels: ['status::red'] }),
];
const note = (id, who, at, body, system = false) => ({ id, author: people[who], created_at: at, updated_at: at, system, body });
const notes = {
  1: [
    note(1, 'ann', '2026-10-30T09:00:00Z', '## Reporting update — October\n**RAG:** Green\n- Migration design signed off\n- Identity vendor selected'),
    note(2, 'bot', '2026-11-02T09:00:00Z', 'added ~"status::amber" label', true),
    note(3, 'ann', '2026-11-27T09:00:00Z', '## Reporting update — November\n**RAG:** Amber\n- SSO slipped two weeks, see [child epic](' + BASE + '/groups/acme/platform/-/epics/6)\n- Migration on track\n\n**Ask:** decision on vendor contract by 4 Dec.'),
    note(4, 'raj', '2026-12-04T14:00:00Z', 'Contract decision approved, SSO back on plan for January.'),
  ],
  2: [note(5, 'raj', '2026-11-20T10:00:00Z', '## Update\nDry-run 2 complete, 99.7% records reconciled.')],
  3: [note(6, 'sam', '2026-11-25T10:00:00Z', '## Update\n**RAG:** Red\n- Vendor onboarding blocked on security review'), note(7, 'sam', '2026-12-05T10:00:00Z', '## Update\nSecurity review passed; unblocked.')],
  5: [note(8, 'raj', '2026-12-01T10:00:00Z', 'Cutover rehearsal scheduled for 14 Dec.')],
  6: [note(9, 'sam', '2026-12-06T10:00:00Z', 'Pilot group of 40 users planned for w/c 11 Jan.')],
};
const issues = { 5: [{ iid: 14, title: 'Reconcile customer addresses', state: 'opened', web_url: BASE + '/acme/data/-/issues/14', labels: [], assignees: [people.raj], due_date: '2026-12-12', references: { full: 'acme/data#14' } }] };

http.createServer((req, res) => {
  const u = new URL(req.url, BASE); const p = u.pathname.replace(/^\/api\/v4/, '');
  res.setHeader('content-type', 'application/json');
  const send = (o, s = 200) => { res.statusCode = s; res.end(JSON.stringify(o)); };
  const bearer = req.headers.authorization === `Bearer ${TOKEN}`;
  const authed = req.headers['private-token'] === TOKEN || bearer;
  let m;
  if (p === '/metadata' || p === '/version') return send({ version: '17.0.0-mock', revision: 'mock', enterprise: true, plan: 'ultimate' });
  if (!authed) return send({ message: '401 Unauthorized' }, 401);
  if (p === '/personal_access_tokens/self') {
    const soon = new Date(Date.now() + 180 * 86400000).toISOString().slice(0, 10);
    return send({ id: 1, name: 'gitlab-query demo', revoked: false, created_at: '2026-01-01T00:00:00Z', scopes: ['read_api', 'read_user'], user_id: 1, active: true, expires_at: soon });
  }
  if (p === '/user') return send({ ...people.ann, id: 1 });
  if ((m = p.match(/^\/groups\/[^/]+\/epics\/(\d+)$/))) { const e = epics.find((x) => x.iid == m[1]); return e ? send(e) : send({ message: '404 Not found' }, 404); }
  if ((m = p.match(/^\/groups\/[^/]+\/epics\/(\d+)\/epics$/))) return send(epics.filter((x) => x.parent_iid == m[1]));
  if ((m = p.match(/^\/groups\/[^/]+\/epics\/(\d+)\/notes$/))) return send(notes[m[1]] || []);
  if ((m = p.match(/^\/groups\/[^/]+\/epics\/(\d+)\/issues$/))) return send(issues[m[1]] || []);
  if (/^\/groups\/[^/]+\/epics$/.test(p)) {
    const s = (u.searchParams.get('search') || '').toLowerCase(), st = u.searchParams.get('state') || 'opened';
    return send(epics.filter((e) => (st === 'all' || e.state === st) && e.title.toLowerCase().includes(s)));
  }
  send({ message: '404 Not found' }, 404);
}).listen(PORT, '127.0.0.1', () => console.log(`mock GitLab on ${BASE} (token: ${TOKEN})`));
