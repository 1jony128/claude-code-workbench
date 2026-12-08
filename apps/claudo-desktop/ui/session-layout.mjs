export const maxNesting = 3;

function childIndex(sessions) {
  const children = new Map();
  for (const entry of sessions) {
    if (!entry.parentId) continue;
    if (!children.has(entry.parentId)) children.set(entry.parentId, []);
    children.get(entry.parentId).push(entry);
  }
  return children;
}

export function possibleParents(sessions, entry) {
  const children = childIndex(sessions);
  const excluded = new Set([entry.id]);
  const stack = [{ id: entry.id, depth: 0 }];
  let height = 0;
  while (stack.length) {
    const { id, depth } = stack.pop();
    height = Math.max(height, depth);
    for (const child of children.get(id) ?? []) {
      if (excluded.has(child.id)) continue;
      excluded.add(child.id);
      stack.push({ id: child.id, depth: depth + 1 });
    }
  }
  const byId = new Map(sessions.map((candidate) => [candidate.id, candidate]));
  return sessions.filter((candidate) => {
    if (candidate.cwd !== entry.cwd || candidate.archived || excluded.has(candidate.id)) return false;
    let depth = 0;
    let current = candidate;
    while (current.parentId && byId.has(current.parentId)) {
      current = byId.get(current.parentId);
      if (++depth + 1 + height > maxNesting) return false;
    }
    return depth + 1 + height <= maxNesting;
  });
}

export function projectSections(sessions, cwd) {
  return [...new Set(sessions.filter((entry) => entry.cwd === cwd && entry.section).map((entry) => entry.section))]
    .sort((a, b) => a.localeCompare(b, 'ru'));
}

function ranked(items, order, id) {
  const rank = new Map(order?.map((key, index) => [key, index]));
  return [...items].sort((a, b) => (rank.get(id(a)) ?? rank.size) - (rank.get(id(b)) ?? rank.size));
}

export function sidebarPreferences(value) {
  const list = (key) => Array.isArray(value?.[key]) ? [...new Set(value[key].filter((item) => typeof item === 'string'))] : [];
  return { chats: list('chats'), projects: list('projects'), collapsed: list('collapsed'), registered: list('registered'),
    archivedProjects: list('archivedProjects') };
}

export function layoutSessions(sessions, preferences = {}, cwd = null) {
  const archived = new Set(preferences.archivedProjects);
  const visible = sessions.filter((entry) => !entry.archived && !archived.has(entry.cwd));
  const byId = new Map(visible.map((entry) => [entry.id, entry]));
  const nested = visible.filter((entry) => !entry.pinned && byId.get(entry.parentId)?.cwd === entry.cwd);
  const nestedIds = new Set(nested.map((entry) => entry.id));
  const children = childIndex(ranked(nested, preferences.chats, (entry) => entry.id));
  const placed = new Set();
  const pinned = [];
  const scopes = new Map();
  const paths = [...new Set([...visible.map((entry) => entry.cwd), ...(preferences.registered ?? [])])].filter((path) => !archived.has(path));
  if (cwd && !archived.has(cwd) && !paths.includes(cwd)) paths.push(cwd);
  const projects = new Map(ranked(paths, preferences.projects, (path) => path).map((path) => [path, new Map()]));
  for (const entry of visible) {
    if (entry.pinned || nestedIds.has(entry.id)) continue;
    const sections = projects.get(entry.cwd);
    const name = entry.section ?? '';
    if (!sections.has(name)) sections.set(name, []);
  }

  function place(root) {
    if (placed.has(root.id)) return;
    let target = pinned;
    if (!root.pinned) {
      const sections = projects.get(root.cwd);
      const name = root.section ?? '';
      if (!sections.has(name)) sections.set(name, []);
      target = sections.get(name);
    }
    const stack = [{ entry: root, depth: 0 }];
    while (stack.length) {
      const item = stack.pop();
      if (placed.has(item.entry.id)) continue;
      placed.add(item.entry.id);
      target.push(item);
      scopes.set(item.entry.id, JSON.stringify(item.depth ? ['parent', item.entry.parentId]
        : item.entry.pinned ? ['pinned'] : ['project', item.entry.cwd, item.entry.section ?? '']));
      const branch = children.get(item.entry.id) ?? [];
      for (let i = branch.length - 1; i >= 0; i--) stack.push({ entry: branch[i], depth: item.depth + 1 });
    }
  }
  const ordered = ranked(visible, preferences.chats, (entry) => entry.id);
  for (const entry of ordered) if (!nestedIds.has(entry.id)) place(entry);
  // Keep a chat reachable even if a manually edited index contains a parent cycle.
  for (const entry of ordered) place(entry);
  return { pinned, projects, scopes };
}

export function moveSidebarItem(sessions, preferences, cwd, { kind, from, to, edge }) {
  if (from === to || !['before', 'after'].includes(edge)) return null;
  const { projects, pinned, scopes } = layoutSessions(sessions, preferences, cwd);
  let key;
  let ids;
  if (kind === 'project') {
    key = 'projects';
    ids = [...projects.keys()];
  } else if (kind === 'chat') {
    key = 'chats';
    const scope = scopes.get(from);
    if (!scope || scopes.get(to) !== scope) return null;
    const rows = [...pinned, ...[...projects.values()].flatMap((sections) => [...sections.values()].flat())];
    ids = rows.map(({ entry }) => entry.id).filter((id) => scopes.get(id) === scope);
  } else return null;
  if (!ids.includes(from) || !ids.includes(to)) return null;
  const next = ids.filter((id) => id !== from);
  next.splice(next.indexOf(to) + Number(edge === 'after'), 0, from);
  if (next.every((id, index) => id === ids[index])) return null;
  const moved = new Set(ids);
  return { ...preferences, [key]: [...preferences[key].filter((id) => !moved.has(id)), ...next] };
}
