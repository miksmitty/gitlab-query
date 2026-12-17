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

function workItemServer(graphqlPath) {
  const seen = [];
  return listen((req, res) => {
    const path = req.url.split('?')[0];
    seen.push(path);
    if (path.includes('/epics/')) return send(res, 404, { message: '404 Not found' });
    if (path !== graphqlPath) return send(res, 404, { message: '404 Not found' });
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const query = JSON.parse(body).query;
      if (query.includes('workItem')) {
        return send(res, 200, { data: { namespace: { id: 'gid://gitlab/Group/7', workItem: {
          id: 'gid://gitlab/WorkItem/90', iid: '3', title: 'Platform programme', state: 'OPEN', webUrl: 'http://gitlab.test/groups/acme/platform/-/work_items/3',
          author: { name: 'Ann Lee', username: 'ann' },
        } } } });
      }
      return send(res, 200, { errors: [{ message: 'error' }] });
    });
  }).then((fake) => Object.assign(fake, { seen }));
}

test('a visible epic that 404s on the epics API is read as a work item', async () => {
  const fake = await workItemServer('/api/graphql');
  try {
    const loaded = await lookupEpic('acme/platform', 3, { url: fake.url, token: 'local-test-token-value1', caFile: '', proxy: '' });
    assert.equal(loaded.via, 'work-item');
    assert.equal(loaded.epic.title, 'Platform programme');
    assert.equal(loaded.epic.state, 'opened');
    assert.equal(loaded.epic.group_id, 7);
    assert.ok(fake.seen.includes('/api/graphql'));
    assert.equal(fake.seen.includes('/api/v4/graphql'), false);
  } finally {
    await fake.close();
  }
});

test('work item lookup keeps a GitLab deployment prefix on /api/graphql', async () => {
  const fake = await workItemServer('/gitlab/api/graphql');
  try {
    const loaded = await lookupEpic('acme/platform', 3, { url: `${fake.url}/gitlab`, token: 'local-test-token-value1', caFile: '', proxy: '' });
    assert.equal(loaded.via, 'work-item');
    assert.equal(loaded.epic.title, 'Platform programme');
    assert.ok(fake.seen.includes('/gitlab/api/graphql'));
    assert.equal(fake.seen.includes('/gitlab/api/v4/graphql'), false);
    assert.equal(fake.seen.includes('/api/graphql'), false);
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
