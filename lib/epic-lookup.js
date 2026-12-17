// The epics REST API 404s for two different reasons: the token cannot see the
// group (GitLab hides that as 404), and current GitLab serves the epic as a work
// item. Try the older API, then the work item API, and say which one it was.
const { HttpError } = require('./http-error');
const { gl, apiUrl, callGitlab, tryJson, jsonMessage } = require('./gitlab');
const { loadSettings } = require('./settings');

const LEGACY_EPIC = `query ($fullPath: ID!, $iid: ID!) {
  group(fullPath: $fullPath) {
    id
    epic(iid: $iid) {
      id iid title state webUrl description startDate dueDate createdAt updatedAt
      author { name username }
      parent { iid }
      group { id fullPath }
      labels { nodes { title } }
      notes { nodes { id body createdAt system author { name username } } }
      children { nodes { iid title state webUrl group { fullPath } } }
    }
  }
}`;

const WORK_ITEM = `query ($fullPath: ID!, $iid: String!) {
  namespace(fullPath: $fullPath) {
    id
    workItem(iid: $iid) {
      id iid title state webUrl
      author { name username }
      features {
        description { description }
        startAndDueDate { startDate dueDate }
        labels { nodes { title } }
        hierarchy {
          parent { iid }
          children { nodes { iid title state webUrl } }
        }
        notes { discussions { nodes { notes { edges { node { id body createdAt author { name username } } } } } } }
      }
    }
  }
}`;

const WORK_ITEM_PLAIN = `query ($fullPath: ID!, $iid: String!) {
  namespace(fullPath: $fullPath) {
    id
    workItem(iid: $iid) { id iid title state webUrl author { name username } }
  }
}`;

const EPIC_LIST = `query ($fullPath: ID!, $state: EpicState) {
  group(fullPath: $fullPath) {
    epics(state: $state, first: 100) {
      nodes { iid title state webUrl updatedAt startDate dueDate parent { iid } labels { nodes { title } } group { id } }
    }
  }
}`;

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

function mapNotes(nodes) {
  return (nodes || []).filter(Boolean).map((note) => ({
    id: note.id,
    author: note.author ? { name: note.author.name, username: note.author.username } : null,
    created_at: note.createdAt,
    updated_at: note.createdAt,
    system: !!note.system,
    body: note.body || '',
  }));
}

function notesFromFeatures(features) {
  const discussions = features?.notes?.discussions?.nodes || [];
  const notes = [];
  for (const discussion of discussions) {
    const edges = discussion?.notes?.edges || [];
    for (const edge of edges) if (edge?.node?.body) notes.push(edge.node);
  }
  return mapNotes(notes);
}

function childRecord(child, fallbackGroup) {
  const iid = Number(child?.iid);
  if (!iid) return null;
  return {
    iid,
    groupRef: child.group?.fullPath || child.namespace?.fullPath || fallbackGroup,
    title: child.title || '',
    state: normalizeState(child.state),
    web_url: child.webUrl || '',
    group_id: child.group?.fullPath || fallbackGroup,
    labels: [],
    author: null,
    description: '',
  };
}

async function graphql(settings, query, variables) {
  const href = apiUrl(settings.url, '/graphql');
  const res = await callGitlab(settings, href, { auth: true, method: 'POST', body: JSON.stringify({ query, variables }) });
  if (res.status === 404) return { unsupported: true };
  if (res.status < 200 || res.status >= 300) {
    throw new HttpError(res.status || 502, `GitLab GraphQL returned HTTP ${res.status}${jsonMessage(tryJson(res.body)) ? `: ${jsonMessage(tryJson(res.body))}` : ''}`);
  }
  const body = tryJson(res.body) || {};
  if (body.errors && !body.data) {
    if (isSchemaError(body.errors)) return { schema: true };
    throw new HttpError(502, body.errors.map((error) => error.message).filter(Boolean).join(' ') || 'GitLab GraphQL rejected the epic query.');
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
  const groupRef = epic.group?.fullPath || String(group);
  return {
    via: 'graphql',
    epic: {
      id: gidNumber(epic.id),
      iid: Number(epic.iid),
      group_id: epic.group?.id ? gidNumber(epic.group.id) : groupRef,
      title: epic.title,
      state: normalizeState(epic.state),
      web_url: epic.webUrl,
      labels: (epic.labels?.nodes || []).map((label) => label.title),
      author: epic.author,
      start_date: epic.startDate || null,
      due_date: epic.dueDate || null,
      created_at: epic.createdAt,
      updated_at: epic.updatedAt,
      description: epic.description || '',
      parent_iid: epic.parent?.iid ? Number(epic.parent.iid) : null,
    },
    notes: mapNotes(epic.notes?.nodes),
    children: (epic.children?.nodes || []).map((child) => childRecord(child, groupRef)).filter(Boolean),
  };
}

function fromWorkItem(item, group) {
  const features = item.features || {};
  const labels = features.labels?.nodes || features.labels || [];
  return {
    via: 'work-item',
    epic: {
      id: gidNumber(item.id),
      iid: Number(item.iid),
      group_id: group,
      title: item.title,
      state: normalizeState(item.state),
      web_url: item.webUrl || '',
      labels: labels.map((label) => label.title || label).filter(Boolean),
      author: item.author,
      start_date: features.startAndDueDate?.startDate || null,
      due_date: features.startAndDueDate?.dueDate || null,
      created_at: item.createdAt || null,
      updated_at: item.updatedAt || null,
      description: features.description?.description || item.description || '',
      parent_iid: features.hierarchy?.parent?.iid ? Number(features.hierarchy.parent.iid) : null,
    },
    notes: notesFromFeatures(features),
    children: (features.hierarchy?.children?.nodes || []).map((child) => childRecord(child, group)).filter(Boolean),
  };
}

async function tryWorkItem(settings, group, iid) {
  for (const query of [WORK_ITEM, WORK_ITEM_PLAIN]) {
    let result;
    try {
      result = await graphql(settings, query, { fullPath: String(group), iid: String(iid) });
    } catch (err) {
      if (err instanceof HttpError && (err.status === 404 || err.status === 502)) return null;
      throw err;
    }
    if (!result || result.unsupported) return null;
    if (result.schema) continue;
    const item = result.body?.data?.namespace?.workItem;
    if (item?.title) return fromWorkItem(item, String(group));
    return null;
  }
  return null;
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
  try {
    return await gl(`/groups/${segment}/epics`, params, { all: true, maxPages: 3, settings });
  } catch (err) {
    if (!(err instanceof HttpError) || err.status !== 404) throw err;
  }
  let result;
  try {
    result = await graphql(settings, EPIC_LIST, { fullPath: String(group), state: params.state || 'opened' });
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
  }
  const nodes = result?.body?.data?.group?.epics?.nodes;
  if (nodes) {
    const search = String(params.search || '').toLowerCase();
    const labels = String(params.labels || '').split(',').map((label) => label.trim()).filter(Boolean);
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
  throw await missingEpic(settings, group, null, segment);
}

module.exports = { lookupEpic, lookupEpics, groupSegment };
