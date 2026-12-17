const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { lookupEpic } = require('../lib/epic-lookup');

function send(res, status, body) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(payload);
}

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('a visible epic that 404s on the epics API is read as a work item', async () => {
  const fake = await listen((req, res) => {
    if (req.url.includes('/epics/')) return send(res, 404, { message: '404 Not found' });
    if (req.url !== '/api/v4/graphql') return send(res, 404, { message: '404 Not found' });
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const query = JSON.parse(body).query;
      if (query.includes('workItem')) {
        return send(res, 200, { data: { namespace: { id: 'gid://gitlab/Group/7', workItem: {
          id: 'gid://gitlab/WorkItem/90', iid: '3', title: 'Platform programme', state: 'OPEN', webUrl: 'http://gitlab.test/groups/acme/platform/-/work_items/3',
          author: { name: 'Ann Lee', username: 'ann' },
          features: { description: { description: 'Still here' }, labels: { nodes: [{ title: 'status::amber' }] }, hierarchy: { children: { nodes: [] } }, notes: { discussions: { nodes: [] } } },
        } } } });
      }
      return send(res, 200, { errors: [{ message: "Field 'epic' doesn't exist on type 'Group'" }] });
    });
  });
  try {
    const loaded = await lookupEpic('acme/platform', 3, { url: fake.url, token: 'local-test-token-value1', caFile: '', proxy: '' });
    assert.equal(loaded.via, 'work-item');
    assert.equal(loaded.epic.title, 'Platform programme');
    assert.equal(loaded.epic.state, 'opened');
    assert.deepEqual(loaded.epic.labels, ['status::amber']);
  } finally {
    await fake.close();
  }
});

test('a 404 names the group when the token cannot see it', async () => {
  const fake = await listen((req, res) => send(res, 404, { message: '404 Group Not Found' }));
  try {
    await lookupEpic('secret/group', 1, { url: fake.url, token: 'local-test-token-value1', caFile: '', proxy: '' });
    assert.fail('expected a 404');
  } catch (err) {
    assert.equal(err.status, 404);
    assert.match(err.message, /cannot see the group/);
    assert.match(err.message, /secret\/group/);
  } finally {
    await fake.close();
  }
});
