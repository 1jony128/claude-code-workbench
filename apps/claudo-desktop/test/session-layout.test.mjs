import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutSessions, moveSidebarItem, possibleParents, sidebarPreferences } from '../ui/session-layout.mjs';

test('pinning keeps a nested chat visible without duplicating it in its section', () => {
  const child = { id: 'child', cwd: '/project', parentId: 'parent', pinned: true };
  const parent = { id: 'parent', cwd: '/project', section: 'Работа' };
  const pinned = layoutSessions([child, parent]);
  assert.deepEqual(pinned.pinned, [{ entry: child, depth: 0 }]);
  assert.deepEqual(pinned.projects.get('/project').get('Работа'), [{ entry: parent, depth: 0 }]);
  const nested = layoutSessions([{ ...child, pinned: false }, parent]);
  assert.deepEqual(nested.projects.get('/project').get('Работа').map(({ entry, depth }) => [entry.id, depth]), [
    ['parent', 0], ['child', 1],
  ]);
});

test('a chat stays reachable after archiving its parent; descendant and foreign targets are excluded', () => {
  const parent = { id: 'parent', cwd: '/project' };
  const child = { id: 'child', cwd: '/project', parentId: 'parent', section: 'Разбор' };
  const grandchild = { id: 'grandchild', cwd: '/project', parentId: 'child' };
  const foreign = { id: 'foreign', cwd: '/elsewhere' };
  const other = { id: 'other', cwd: '/project' };
  assert.deepEqual(possibleParents([parent, child, grandchild, other, foreign], parent), [other]);
  assert.deepEqual(possibleParents([parent, child, grandchild, other], other), [parent, child, grandchild]);
  const deepest = { id: 'deepest', cwd: '/project', parentId: 'grandchild' };
  assert.deepEqual(possibleParents([parent, child, grandchild, deepest, other], other), [parent, child, grandchild]);
  assert.deepEqual(possibleParents([parent, child, grandchild, deepest, other], parent), []);
  const layout = layoutSessions([{ ...parent, archived: true }, child, grandchild, foreign]);
  assert.deepEqual(layout.projects.get('/project').get('Разбор').map(({ entry, depth }) => [entry.id, depth]), [
    ['child', 0], ['grandchild', 1],
  ]);
});

test('chat order stays within pinned chats or sibling groups; project order is independent', () => {
  const entry = (id, cwd, extra = {}) => ({ id, cwd, ...extra });
  const sessions = [
    entry('a', '/alpha'), entry('b', '/alpha'), entry('c', '/beta'),
    entry('p1', '/alpha', { pinned: true }), entry('p2', '/beta', { pinned: true }),
    entry('child', '/alpha', { parentId: 'a' }), entry('section', '/alpha', { section: 'Work' }),
  ];
  const move = (prefs, kind, from, to, edge) => moveSidebarItem(sessions, prefs, null, { kind, from, to, edge });
  const empty = sidebarPreferences();
  assert.equal(move(empty, 'chat', 'b', 'c', 'before'), null);
  assert.equal(move(empty, 'chat', 'b', 'section', 'before'), null);
  assert.equal(move(empty, 'chat', 'b', 'child', 'before'), null);
  const rootOrder = move(empty, 'chat', 'b', 'a', 'before');
  const pinnedOrder = move(rootOrder, 'chat', 'p2', 'p1', 'before');
  const prefs = move(pinnedOrder, 'project', '/beta', '/alpha', 'before');
  const layout = layoutSessions([...sessions].reverse(), prefs);
  assert.deepEqual([...layout.projects.keys()], ['/beta', '/alpha']);
  assert.deepEqual(layout.pinned.map(({ entry }) => entry.id), ['p2', 'p1']);
  assert.deepEqual(layout.projects.get('/alpha').get('').map(({ entry }) => entry.id), ['b', 'a', 'child']);
});

test('registered projects can be reordered before the first chat', () => {
  const prefs = sidebarPreferences({ registered: ['/alpha', '/beta'] });
  const moved = moveSidebarItem([], prefs, null, { kind: 'project', from: '/beta', to: '/alpha', edge: 'before' });
  assert.deepEqual([...layoutSessions([], moved).projects.keys()], ['/beta', '/alpha']);
});

test('a project archive hides its pinned chats without changing chat flags or project order', () => {
  const pinned = { id: 'pinned', cwd: '/alpha', pinned: true };
  const archived = { id: 'archived', cwd: '/alpha', archived: true };
  const other = { id: 'other', cwd: '/beta' };
  const prefs = sidebarPreferences({ registered: ['/alpha', '/beta'], archivedProjects: ['/alpha', '/alpha', false] });
  const hidden = layoutSessions([pinned, archived, other], prefs, '/alpha');
  assert.deepEqual([...hidden.projects.keys()], ['/beta']);
  assert.deepEqual(hidden.pinned, []);
  const recovered = layoutSessions([pinned, archived, other], { ...prefs, archivedProjects: [] });
  assert.deepEqual([...recovered.projects.keys()], ['/alpha', '/beta']);
  assert.deepEqual(recovered.pinned, [{ entry: pinned, depth: 0 }]);
  assert.equal(recovered.scopes.has(archived.id), false);
});
