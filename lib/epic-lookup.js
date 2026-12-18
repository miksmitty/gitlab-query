// The epics REST API 404s for two different reasons: the token cannot see the
// group (GitLab hides that as 404), and current GitLab serves the epic as a work
// item. Try the older API, then the work item API, and say which one it was.
const { HttpError } = require('./http-error');
const { gl, apiUrl, graphqlUrl, callGitlab, tryJson } = require('./gitlab');
const { loadSettings } = require('./settings');

const LEGACY_EPIC = `query ($fullPath: ID!, $iid: ID!) {
  group(fullPath: $fullPath) {
    id
    fullPath
    epic(iid: $iid) {
      id iid title state webUrl description startDate dueDate createdAt updatedAt
      author { name username }
      parent { iid }
    }
  }
}`;

const WORK_ITEM = `query ($fullPath: ID!, $iid: String!) {
  namespace(fullPath: $fullPath) {
    id
    workItem(iid: $iid) {
      id iid title state webUrl
      author { name username }
    }
  }
}`;

const EPIC_LIST = `query ($fullPath: ID!, $state: EpicState) {
  group(fullPath: $fullPath) {
    epics(state: $state, first: 100) {
      nodes { iid title state webUrl updatedAt startDate dueDate parent { iid } labels { nodes { title } } group { id } }
    }
  }
}`;

function workItemList(withLabels, withLabelFilter) {
  const widgets = withLabels ? ' widgets { type ... on WorkItemWidgetLabels { labels { nodes { title } } } }' : '';
  return `query ($fullPath: ID!, $state: IssuableState, $search: String${withLabelFilter ? ', $labelName: [String!]' : ''}) {
  group(fullPath: $fullPath) {
    workItems(types: [EPIC], state: $state, search: $search, includeDescendants: true, first: 100${withLabelFilter ? ', labelName: $labelName' : ''}) {
      nodes { iid title state webUrl updatedAt${widgets} }
    }
  }
}`;
}

function groupSegment(group) {
  const value = String(group ?? '').trim();
  if (/^\d+$/.test(value)) return value;
  return value.split('/').filter(Boolean).map((part) => {
    try { return encodeURIComponent(decodeURIComponent(part)); } catch { return encodeURIComponent(part); }
  }).join('%2F');
}

function gidNumber(id) {
  const match = String(id || '').match(/(\d+)$/);
  return match ? Number(match[1]) : id;
}

function normalizeState(state) {
  const value = String(state || '').toLowerCase();
  if (value === 'open') return 'opened';
  if (value === 'close') return 'closed';
  return value;
}

function isSchemaError(errors) {
  return (errors || []).some((error) => /Cannot query field|doesn't exist|is not defined|Selections can't be made|Unknown argument/i.test(error.message || ''));
}

function usefulDetail(text) {
  const value = String(text || '').trim();
  if (!value || /^error$/i.test(value) || /^internal server error$/i.test(value)) return '';
  return value;
}

async function graphql(settings, query, variables) {
  let res;
  try {
    res = await callGitlab(settings, graphqlUrl(settings.url), { auth: true, method: 'POST', body: JSON.stringify({ query, variables }) });
  } catch (err) {
    return { unsupported: true, detail: err.message };
  }
  if (res.status === 401 || res.status === 403) {
    throw new HttpError(res.status, `GitLab rejected the token while looking up the epic (HTTP ${res.status}). Paste a personal access token with read_api from the same account that can open the epic.`);
  }
  if (res.status < 200 || res.status >= 300) return { unsupported: true, detail: `HTTP ${res.status}` };
  const body = tryJson(res.body) || {};
  if (body.errors && !body.data) {
    if (isSchemaError(body.errors)) return { schema: true, detail: usefulDetail(body.errors.map((error) => error.message).filter(Boolean).join(' ')) };
    return { unsupported: true, detail: usefulDetail(body.errors.map((error) => error.message).filter(Boolean).join(' ')) };
  }
  return { body };
}

async function tryLegacyEpic(settings, group, iid) {
  let result;
  try {
    result = await graphql(settings, LEGACY_EPIC, { fullPath: String(group), iid: String(iid) });
  } catch (err) {
    if (err instanceof HttpError && (err.status === 404 || err.status === 502)) return null;
    throw err;
  }
  if (!result || result.unsupported || result.schema) return null;
  const found = result.body?.data?.group;
  if (!found?.epic) return null;
  const epic = found.epic;
  const groupId = gidNumber(found.id);
  const groupRef = found.fullPath || String(group);
  return {
    via: 'graphql',
    epic: {
      id: gidNumber(epic.id),
      iid: Number(epic.iid),
      group_id: /^\d+$/.test(String(groupId)) ? groupId : groupRef,
      title: epic.title,
      state: normalizeState(epic.state),
      web_url: epic.webUrl,
      labels: [],
      author: epic.author,
      start_date: epic.startDate || null,
      due_date: epic.dueDate || null,
      created_at: epic.createdAt,
      updated_at: epic.updatedAt,
      description: epic.description || '',
      parent_iid: epic.parent?.iid ? Number(epic.parent.iid) : null,
    },
    notes: null,
    children: null,
  };
}

function fromWorkItem(item, group, namespaceId) {
  const groupId = gidNumber(namespaceId);
  return {
    via: 'work-item',
    epic: {
      id: gidNumber(item.id),
      iid: Number(item.iid),
      group_id: /^\d+$/.test(String(groupId)) ? groupId : group,
      title: item.title,
      state: normalizeState(item.state),
      web_url: item.webUrl || '',
      labels: [],
      author: item.author,
      start_date: null,
      due_date: null,
      created_at: item.createdAt || null,
      updated_at: item.updatedAt || null,
      description: item.description || '',
      parent_iid: null,
    },
    notes: null,
    children: null,
  };
}

async function tryWorkItem(settings, group, iid) {
  let result;
  try {
    result = await graphql(settings, WORK_ITEM, { fullPath: String(group), iid: String(iid) });
  } catch (err) {
    if (err instanceof HttpError && err.status !== 401 && err.status !== 403) return null;
    throw err;
  }
  if (!result || result.unsupported || result.schema) return null;
  const item = result.body?.data?.namespace?.workItem;
  if (!item?.title) return null;
  return fromWorkItem(item, String(group), result.body.data.namespace.id);
}

async function missingEpic(settings, group, iid, segment) {
  const groupRes = await callGitlab(settings, apiUrl(settings.url, `/groups/${segment}`), { auth: true });
  const what = iid == null ? 'the epic list' : `epic ${iid}`;
  if (groupRes.status === 404) {
    throw new HttpError(404, `GitLab 404 for group "${group}". GitLab uses 404 when this token cannot see the group, even if you can open it in the browser while signed in. Use a personal access token from that same account with the read_api scope, and paste the epic address from the browser.`);
  }
  if (groupRes.status >= 200 && groupRes.status < 300) {
    throw new HttpError(404, `The token can see group "${group}", but ${what} was not found on the epics API or the work item API. Copy the address from the epic page. A confidential epic, or one in a subgroup this token cannot read, also comes back as 404.`);
  }
  throw new HttpError(groupRes.status || 502, `GitLab ${groupRes.status} looking up group "${group}".`);
}

async function lookupEpic(group, iid, settings = loadSettings()) {
  const segment = groupSegment(group);
  try {
    const epic = await gl(`/groups/${segment}/epics/${iid}`, {}, { settings });
    return { via: 'rest', epic, notes: null, children: null };
  } catch (err) {
    if (!(err instanceof HttpError) || err.status !== 404) throw err;
  }
  const legacy = await tryLegacyEpic(settings, group, iid);
  if (legacy) return legacy;
  const work = await tryWorkItem(settings, group, iid);
  if (work) return work;
  throw await missingEpic(settings, group, iid, segment);
}

async function lookupEpics(group, params, settings = loadSettings()) {
  const segment = groupSegment(group);
  const tried = [];
  try {
    return await gl(`/groups/${segment}/epics`, params, { all: true, maxPages: 3, settings });
  } catch (err) {
    if (!(err instanceof HttpError) || err.status === 401) throw err;
    tried.push(`epics API: ${err.message}`);
  }
  const state = params.state || 'opened';
  const labels = String(params.labels || '').split(',').map((label) => label.trim()).filter(Boolean);
  const attempt = async (name, query, variables) => {
    let result;
    try {
      result = await graphql(settings, query, variables);
    } catch (err) {
      if (!(err instanceof HttpError) || err.status === 401) throw err;
      tried.push(`${name}: ${err.message}`);
      return null;
    }
    if (result.body?.errors?.length && !result.body?.data?.group) tried.push(`${name}: ${usefulDetail(result.body.errors.map((e) => e.message).join(' '))}`);
    else if (result.unsupported || result.schema) tried.push(`${name}: ${result.detail || (result.schema ? 'not supported by this GitLab version' : 'no answer')}`);
    return result.body || null;
  };

  const legacy = await attempt('GraphQL epics', EPIC_LIST, { fullPath: String(group), state });
  const nodes = legacy?.data?.group?.epics?.nodes;
  if (nodes) {
    const search = String(params.search || '').toLowerCase();
    return nodes.filter((epic) => {
      if (search && !String(epic.title || '').toLowerCase().includes(search)) return false;
      const titles = (epic.labels?.nodes || []).map((label) => label.title);
      return labels.every((label) => titles.includes(label));
    }).map((epic) => ({
      iid: Number(epic.iid),
      group_id: epic.group?.id ? gidNumber(epic.group.id) : group,
      title: epic.title,
      state: normalizeState(epic.state),
      web_url: epic.webUrl,
      labels: (epic.labels?.nodes || []).map((label) => label.title),
      parent_iid: epic.parent?.iid ? Number(epic.parent.iid) : null,
      start_date: epic.startDate || null,
      due_date: epic.dueDate || null,
      updated_at: epic.updatedAt || null,
    }));
  }

  const variants = [[true, labels.length > 0], [false, labels.length > 0], [false, false]];
  for (const [withLabels, withFilter] of variants) {
    const vars = { fullPath: String(group), state, search: params.search || null, ...(withFilter ? { labelName: labels } : {}) };
    const body = await attempt('work items', workItemList(withLabels, withFilter), vars);
    const items = body?.data?.group?.workItems?.nodes;
    if (!items) continue;
    return items
      .filter((item) => withFilter || !labels.length || labels.every((label) => workItemLabels(item).includes(label)))
      .map((item) => ({
        iid: Number(item.iid),
        group_id: group,
        title: item.title,
        state: normalizeState(item.state),
        web_url: item.webUrl || '',
        labels: workItemLabels(item),
        parent_iid: null,
        start_date: null,
        due_date: null,
        updated_at: item.updatedAt || null,
      }));
  }

  try {
    await missingEpic(settings, group, null, segment);
  } catch (err) {
    if (err instanceof HttpError) throw new HttpError(err.status, `${err.message} What GitLab said to each way of listing epics: ${tried.join(' | ')}`);
    throw err;
  }
  throw new HttpError(502, `Could not list epics. ${tried.join(' | ')}`);
}

function workItemLabels(item) {
  const widget = (item.widgets || []).find((w) => w && w.labels);
  return widget ? (widget.labels.nodes || []).map((label) => label.title) : [];
}

module.exports = { lookupEpic, lookupEpics, groupSegment };
