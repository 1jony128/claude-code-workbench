import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assistantResponse, changedFiles, formatChatExport, responseParts, listArtifacts, listWorkspace, reviewHunks, reviewPrompt, reviewWrittenText, saveChatExport, saveWorkspaceFile, searchHistory, searchPromptHistory, workspacePreview } from '../workspace-data.mjs';

test('copy picks a saved reply by turn or by the reply selected before another turn finished', () => {
  const assistant = (id, text) => ({ id, type: 'assistant', text });
  const user = { type: 'user' };
  const records = [user, assistant('first', 'Earlier'), user, assistant('start', 'Checking'),
    { type: 'tool', output: 'Private tool data' }, assistant('finish', 'Result'), user, { type: 'error', text: 'Not an answer' }];
  assert.deepEqual(assistantResponse(records, 1), { recordId: 'finish', text: 'Checking\n\nResult' });
  assert.deepEqual(assistantResponse(records, 2), { recordId: 'first', text: 'Earlier' });
  assert.equal(assistantResponse(records, 3), undefined);
  const updated = [...records, assistant('new', 'New response')];
  assert.deepEqual(assistantResponse(updated, 1, 'finish'), assistantResponse(records, 1));
  assert.equal(assistantResponse(updated, 1, 'removed'), undefined);
});

test('copy excerpts preserve indentation, handle fence lengths and keep quotes separate from code', () => {
  const text = ['A line with inline `code`', '> Quoted', '>', '>   Indented quote', '', '````md',
    '  ```', '> Not a quote', '````', '~~~text', '  A line', '~~~', '```unfinished', '  Last line'].join('\n');
  assert.deepEqual(responseParts(text), [
    { kind: 'quote', text: 'Quoted\n\n  Indented quote' },
    { kind: 'code', text: '  ```\n> Not a quote' },
    { kind: 'code', text: '  A line' },
    { kind: 'code', text: '  Last line' },
  ]);
  assert.deepEqual(responseParts('Plain answer\n\nMissing inline `fence'), []);
  assert.deepEqual(responseParts('> Open paragraph\nContinuation\n\nNot part of the quote.'), [
    { kind: 'quote', text: 'Open paragraph\nContinuation' },
  ]);
  assert.deepEqual(responseParts('> Quoted\n<em>Still quoted</em>\n<div>Outside the quote</div>'), [
    { kind: 'quote', text: 'Quoted\n<em>Still quoted</em>' },
  ]);
});

test('chat export preserves message text and attachment names but omits tool and diagnostic payloads', () => {
  const records = [
    { type: 'user', text: 'Проверь код', attachments: [{ name: 'пример.ts', path: '/private/fixture/пример.ts' }] },
    { type: 'tool', text: 'Read', output: 'Contents are not exported' },
    { type: 'assistant', text: '  Пробелы важны.\n\n```ts\n  const value = 2;\n```' },
    { type: 'error', text: 'Internal details' },
    { type: 'user', attachments: [{ name: 'Снимок.png' }] },
  ];
  assert.equal(formatChatExport(records), 'Вы:\nПроверь код\nВложение: пример.ts\n\nClaude:\n  Пробелы важны.\n\n' +
    '```ts\n  const value = 2;\n```\n\nВы:\nВложение: Снимок.png\n');
  assert.equal(formatChatExport([null, { type: 'tool', output: 'private' }, { type: 'user', text: '  ' }]), '');
});

test('chat export publishes one complete file without replacing an earlier export', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'claude-chat-export-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'conversation.txt');
  await saveChatExport(path, 'Первая копия\n');
  await assert.rejects(saveChatExport(path, 'Do not replace'), { code: 'EEXIST' });
  assert.equal(await readFile(path, 'utf8'), 'Первая копия\n');
  assert.deepEqual(await readdir(folder), ['conversation.txt']);
});

test('search locates text in past chats and identifies the matching message', async () => {
  const entries = [{ id: 'old', title: 'Архив', cwd: '/projects/old' }, { id: 'broken', title: 'Ошибка', cwd: '/projects/broken' }];
  const load = async (id) => {
    if (id === 'broken') throw new Error('unreadable');
    return [{ id: 'message', type: 'assistant', text: 'Использовали лавандовый компас.' }];
  };
  const result = await searchHistory(entries, load, 'ЛАВАНДОВЫЙ');
  assert.equal(result.results[0].recordId, 'message');
  assert.match(result.results[0].snippet, /лавандовый компас/);
  assert.equal(result.unreadable, 1);
});

test('only completed writes appear as artifacts and edits include actual patch text', async () => {
  const edit = {
    id: 'edit-1', type: 'tool', outcome: 'success', text: 'Edit',
    detail: JSON.stringify({ file_path: '/projects/notes.md', old_string: '# Before', new_string: '# After' }),
  };
  const denied = { ...edit, id: 'denied', outcome: 'error', detail: '{"file_path":"/projects/denied.md"}' };
  assert.deepEqual(changedFiles([edit, denied]), [{ path: '/projects/notes.md', recordId: 'edit-1', action: 'Edit', patch: ['- # Before', '+ # After'] }]);
  const library = await listArtifacts([{ id: 'chat', title: 'Notes', cwd: '/projects' }], async () => [edit, denied]);
  assert.equal(library.results.length, 1);
  assert.equal(library.results[0].id, 'chat');
});

test('review lines keep separate old and new numbers across hunks', () => {
  const rows = reviewHunks([
    { oldStart: 10, newStart: 12, lines: [' before', '-old', '+one', '+two', '\\ No newline at end of file', ' after'] },
    { oldStart: 32, newStart: 35, lines: ['-tail', '+changed'] },
  ]);
  assert.deepEqual(rows, [
    { kind: 'context', text: 'before', before: 10, after: 12 },
    { kind: 'removed', text: 'old', before: 11 },
    { kind: 'added', text: 'one', after: 13 },
    { kind: 'added', text: 'two', after: 14 },
    { kind: 'context', text: 'after', before: 12, after: 15 },
    { kind: 'removed', text: 'tail', before: 32 },
    { kind: 'added', text: 'changed', after: 35 },
  ]);
  assert.deepEqual(reviewWrittenText('one\r\n\r\n'), [{ kind: 'context', text: 'one' }, { kind: 'context', text: '' }]);
});

test('review submission uses the referenced successful edit, not a later edit to that file', () => {
  const entry = { type: 'tool', outcome: 'success', text: 'Edit', file: '/workspace/note.md' };
  const old = { ...entry, id: 'old', patch: ['- quoted old'] };
  const next = { ...entry, id: 'new', diffLines: [{ kind: 'added', after: 23, text: 'new code' }] };
  const prompt = reviewPrompt('/workspace', [old, next], [
    { recordId: 'old', line: 0, text: 'Restore this fragment.' },
    { recordId: 'new', line: 0, text: 'Please revise this line.', excerpt: 'Not an authoritative excerpt' },
  ]);
  assert.deepEqual(JSON.parse(prompt.slice(prompt.indexOf('\n\n') + 2)), [
    { file: 'note.md', kind: 'removed', excerpt: ' quoted old', comment: 'Restore this fragment.' },
    { file: 'note.md', newLine: 23, kind: 'added', excerpt: 'new code', comment: 'Please revise this line.' },
  ]);
  const draft = [{ recordId: 'old', line: 0, text: 'Restore this.' }];
  assert.throws(() => reviewPrompt('/workspace', [next], draft), /недоступна/);
  assert.throws(() => reviewPrompt('/workspace', [{ ...old, outcome: 'error' }], draft), /недоступна/);
  const legacy = { ...old, patch: ['- return old;', '+ return value;'],
    detail: JSON.stringify({ file_path: old.file, old_string: 'return old;', new_string: 'return value;' }) };
  assert.equal(changedFiles([legacy], { withLines: true })[0].lines[1].text, 'return value;');
});

test('workspace preview handles text and refuses both lexical and symlink escapes', async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'claudo-workspace-test-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const project = join(folder, 'project');
  await mkdir(project);
  await writeFile(join(project, 'notes.txt'), 'visible text');
  await writeFile(join(folder, 'private.txt'), 'outside project');
  await symlink(join(folder, 'private.txt'), join(project, 'escape'));
  assert.deepEqual((await listWorkspace(project, '')).entries.map((entry) => entry.name), ['notes.txt']);
  assert.equal((await workspacePreview(project, 'notes.txt')).text, 'visible text');
  await assert.rejects(workspacePreview(project, '../private.txt'), /вне рабочей папки/);
  await assert.rejects(workspacePreview(project, 'escape'), /за пределы рабочей папки/);
});

test('workspace edits preserve UTF-8 BOM, CRLF and executable mode', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-editor-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'fixture.sh');
  await writeFile(path, '\ufeff#!/bin/sh\r\nprintf old\r\n');
  await chmod(path, 0o755);
  const preview = await workspacePreview(root, 'fixture.sh', true);
  assert.equal(preview.text, '#!/bin/sh\nprintf old\n');
  const result = await saveWorkspaceFile(root, 'fixture.sh', preview.revision, '#!/bin/sh\nprintf new\n');
  assert.equal(await readFile(path, 'utf8'), '\ufeff#!/bin/sh\r\nprintf new\r\n');
  assert.equal((await stat(path)).mode & 0o777, 0o755);
  assert.equal(result.revision, (await workspacePreview(root, 'fixture.sh', true)).revision);
  assert.deepEqual(await readdir(root), ['fixture.sh']);
});

test('workspace edits preserve macOS ACL and extended attributes', { skip: process.platform !== 'darwin' }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-editor-metadata-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'notes.txt');
  await writeFile(path, 'old');
  execFileSync('/usr/bin/xattr', ['-w', 'com.claude.workbench.fixture', 'metadata', path]);
  execFileSync('/bin/chmod', ['+a', 'everyone deny execute', path]);
  const { revision } = await workspacePreview(root, 'notes.txt', true);
  await saveWorkspaceFile(root, 'notes.txt', revision, 'new');
  assert.equal(await readFile(path, 'utf8'), 'new');
  assert.equal(execFileSync('/usr/bin/xattr', ['-p', 'com.claude.workbench.fixture', path], { encoding: 'utf8' }).trim(), 'metadata');
  assert.match(execFileSync('/bin/ls', ['-le', path], { encoding: 'utf8' }), /everyone deny execute/);
});

test('workspace edits compare the exact current revision, including when overwriting a conflict', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-editor-conflict-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'note.txt');
  await writeFile(path, 'initial');
  const { revision } = await workspacePreview(root, 'note.txt', true);
  await writeFile(path, 'outside');
  const conflict = await saveWorkspaceFile(root, 'note.txt', revision, 'draft');
  assert.equal(conflict.conflict, true);
  await writeFile(path, 'outside again');
  const second = await saveWorkspaceFile(root, 'note.txt', conflict.revision, 'draft');
  assert.equal(second.conflict, true);
  assert.equal(await readFile(path, 'utf8'), 'outside again');
  const contenders = await Promise.all(['one', 'two'].map((value) => saveWorkspaceFile(root, 'note.txt', second.revision, value)));
  assert.equal(contenders.filter((result) => result.conflict).length, 1);
  assert.equal(await readFile(path, 'utf8'), contenders[0].conflict ? 'two' : 'one');
  const fresh = await workspacePreview(root, 'note.txt', true);
  await assert.rejects(saveWorkspaceFile(root, 'note.txt', fresh.revision, 'rejected', () => false), /недоступна/);
  assert.notEqual(await readFile(path, 'utf8'), 'rejected');
  assert.deepEqual(await readdir(root), ['note.txt']);
});

test('protected settings, links and non-UTF-8 files have no writable revision', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-editor-readonly-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'normal.txt'), 'regular text');
  const { revision } = await workspacePreview(root, 'normal.txt', true);
  await writeFile(join(root, '.mcp.json'), '{}');
  await writeFile(join(root, 'legacy.txt'), Buffer.from([0xff, 0xfe, 0x61, 0]));
  await writeFile(join(root, 'mixed.txt'), 'one\r\ntwo\n');
  await symlink(join(root, 'normal.txt'), join(root, 'alias.txt'));
  for (const path of ['.mcp.json', 'legacy.txt', 'mixed.txt', 'alias.txt']) {
    assert.equal((await workspacePreview(root, path, true)).revision, undefined);
    await assert.rejects(saveWorkspaceFile(root, path, revision, 'draft'), /только для чтения/);
  }
  assert.equal(await readFile(join(root, 'normal.txt'), 'utf8'), 'regular text');
});

test('prompt recall searches user requests only, newest first per chat, past unreadable chats', async () => {
  const chats = [
    { id: 'one', title: 'Recent', cwd: '/recent' },
    { id: 'broken', title: 'Broken', cwd: '/broken' },
    { id: 'older', title: 'Older', cwd: '/older' },
  ];
  const user = (id, text) => ({ id, type: 'user', text });
  const result = await searchPromptHistory(chats, async (id) => {
    if (id === 'broken') throw new Error('Invalid local history');
    if (id === 'one') return [user('first', 'LOOK for the first mention'), { type: 'assistant', text: 'Look' },
      { type: 'tool', output: 'Look' }, user('second', 'Look at the second mention'), user('repeat', 'Look at the second mention')];
    return [user('older', 'Look at an older mention')];
  }, ' LOOK ', new AbortController().signal);
  assert.equal(result.unreadable, 1);
  assert.deepEqual(result.results.map(({ recordId }) => recordId), ['repeat', 'first', 'older']);
  assert.match(result.results[0].preview, /second mention/);
});

test('superseding prompt recall aborts the scan instead of showing an empty or unreadable result', async () => {
  const controller = new AbortController();
  const read = [];
  await assert.rejects(searchPromptHistory([{ id: 'first' }, { id: 'second' }], async (id) => {
    read.push(id);
    controller.abort();
    throw new Error('Cancelled read');
  }, '', controller.signal), { name: 'AbortError' });
  assert.deepEqual(read, ['first']);
});

test('session Changes group relative and absolute paths and list every successful revision newest first', () => {
  const write = (id, file, text, outcome = 'success') => ({ id, type: 'tool', text: 'Write', file, outcome,
    diffLines: [{ kind: 'added', after: 2, text }] });
  const cwd = '/projects/example';
  const revisions = [
    write('first', cwd + '/src/report.md', 'First draft'),
    write('denied', './src/report.md', 'Ignored attempt', 'error'),
    write('second', './src/report.md', 'Complete draft'),
    write('external', '/another/report.md', 'Separate file'),
  ];
  const [file, external] = changedFiles(revisions, { withLines: true, historyCwd: cwd });
  assert.equal(file.path, 'src/report.md');
  assert.equal(file.recordId, 'second');
  assert.deepEqual(file.versions, [
    { recordId: 'second', action: 'Write' }, { recordId: 'first', action: 'Write' },
  ]);
  assert.equal(file.lines[0].text, 'Complete draft');
  assert.equal(external.path, '/another/report.md');
  const prompt = reviewPrompt(cwd, revisions, [{ recordId: 'first', line: 0, text: 'Revisit the opening.' }]);
  assert.match(prompt, /"excerpt": "First draft"/);
  assert.doesNotMatch(prompt, /Complete draft/);
});

test('historical parent segments are never collapsed across an unknown symlink', () => {
  const cwd = '/projects/example';
  const write = (id, file) => ({ id, type: 'tool', text: 'Write', file, outcome: 'success',
    diffLines: [{ kind: 'added', after: 1, text: id }] });
  const historical = cwd + '/symlink/../file.txt';
  const records = [write('historical', historical), write('current', './file.txt')];
  const [unresolved, current] = changedFiles(records, { withLines: true, historyCwd: cwd });
  assert.equal(unresolved.path, historical);
  assert.equal(unresolved.openable, false);
  assert.equal(unresolved.versions.length, 1);
  assert.equal(current.path, 'file.txt');
  assert.equal(current.versions.length, 1);
  const review = reviewPrompt(cwd, records, [{ recordId: 'historical', line: 0, text: 'Review the recorded file.' }]);
  assert.ok(review.includes(JSON.stringify(historical)));
});
