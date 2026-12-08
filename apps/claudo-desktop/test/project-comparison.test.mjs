import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseUnifiedPatch, ProjectComparison, treeEntries } from '../project-comparison.mjs';

const commit = 'a'.repeat(40);
const oid = (body) => createHash('sha1').update('blob ' + Buffer.byteLength(body) + '\0').update(body).digest('hex');
const row = (path, body, mode = '100644') => mode + ' blob ' + oid(body) + '     ' + Buffer.byteLength(body) + '\t' + path + '\0';

test('reads tree entries with literal whitespace and refuses paths outside the project', () => {
  const valid = row('src/notes\n\t2026.md', 'a', '100755');
  const invalid = row('../out.txt', 'x') + row('src/.git/config', 'y');
  const module = '160000 commit ' + 'c'.repeat(40) + '       -\tvendor/module\0';
  const { values, skipped } = treeEntries(Buffer.from(valid + invalid + module));
  assert.deepEqual([...values], [['src/notes\n\t2026.md', { mode: '100755', size: 1, object: oid('a') }]]);
  assert.equal(skipped, 3);
  assert.throws(() => treeEntries(Buffer.from('not a complete tree row')), /прочитать данные Git/);
});

test('parses numbered patch lines without treating no-newline markers as changes', () => {
  const patch = parseUnifiedPatch('--- HEAD\n+++ Workspace\n@@ -3,2 +3,3 @@\n one\n-old\n+new\n+other\n\\ No newline at end of file\n');
  assert.deepEqual(patch.lines, [
    { kind: 'context', text: 'one', before: 3, after: 3 },
    { kind: 'removed', text: 'old', before: 4 },
    { kind: 'added', text: 'new', after: 4 },
    { kind: 'added', text: 'other', after: 5 },
  ]);
  assert.equal(patch.truncated, false);
  assert.equal(parseUnifiedPatch('@@ -0,0 +1 @@\n+' + 'a'.repeat(501)).longLines, true);
  assert.equal(parseUnifiedPatch('@@ -0,0 +1,301 @@\n' + '+line\n'.repeat(301)).truncated, true);
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-compare-qa-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.git', 'objects'), { recursive: true });
  return root;
}

test('compares disk bytes and executable modes against recorded Git objects with no Git executable in the test', async (t) => {
  const root = await fixture(t);
  const external = await fixture(t);
  const original = new Map([
    ['src/main.txt', 'one\nolder\n'], ['removed.txt', 'gone\n'], ['mode.sh', 'echo same\n'],
    ['unchanged.txt', 'same\n'], ['binary.dat', Buffer.from([0, 5, 6])],
  ]);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/main.txt'), 'one\nnewer\n');
  await writeFile(join(root, 'mode.sh'), 'echo same\n');
  await chmod(join(root, 'mode.sh'), 0o755);
  await writeFile(join(root, 'unchanged.txt'), 'same\n');
  await writeFile(join(root, 'new.txt'), 'hello\n');
  await writeFile(join(root, 'binary.dat'), Buffer.from([0, 7, 9]));
  await writeFile(join(external, 'out.txt'), 'other project');
  await symlink(external, join(root, 'escape'));
  await symlink(join(external, 'out.txt'), join(root, 'pointer'));
  const commands = [];
  const comparison = new ProjectComparison(async (cwd, args) => {
    assert.equal(cwd, root);
    commands.push(args[0]);
    if (args[0] === 'rev-parse') return Buffer.from(commit + '\n');
    if (args[0] === 'ls-tree') return Buffer.from([...original.entries()].map(([path, body]) => row(path, body)).join(''));
    if (args[0] === 'ls-files') return Buffer.from(['src/main.txt', 'mode.sh', 'unchanged.txt', 'new.txt',
      'escape/out.txt', 'pointer', '../out.txt'].join('\0') + '\0');
    if (args[0] === 'cat-file') {
      const match = [...original.values()].find((body) => oid(body) === args[2]);
      assert.notEqual(match, undefined);
      return Buffer.from(match);
    }
    assert.fail('Unexpected Git operation: ' + args[0]);
  });
  const result = await comparison.list(root);
  assert.equal(result.base, 'aaaaaaaaa');
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.changes.map(({ path, status }) => [path, status]), [
    ['src/main.txt', 'modified'], ['removed.txt', 'deleted'], ['mode.sh', 'modified'],
    ['binary.dat', 'modified'], ['new.txt', 'added'], ['pointer', 'added'],
  ]);
  assert.equal(result.changes.at(-1).openable, false);
  assert.deepEqual(commands, ['rev-parse', 'ls-tree', 'ls-files', 'rev-parse']);
  const changed = await comparison.diff(root, result.id, 'src/main.txt');
  assert.deepEqual(changed.lines.slice(-2), [
    { kind: 'removed', before: 2, text: 'older' }, { kind: 'added', after: 2, text: 'newer' },
  ]);
  assert.deepEqual(await comparison.diff(root, result.id, 'mode.sh'), { lines: [], modeChanged: true });
  assert.equal((await comparison.diff(root, result.id, 'binary.dat')).binary, true);
  await assert.rejects(comparison.diff(root, result.id, 'escape/out.txt'), /Обновите список/);
  await assert.rejects(comparison.diff(external, result.id, 'src/main.txt'), /Обновите список/);
  await writeFile(join(root, 'src/main.txt'), 'replacement\n');
  await assert.rejects(comparison.diff(root, result.id, 'src/main.txt'), /Обновите список/);
  const later = await comparison.list(root);
  await assert.rejects(comparison.diff(root, result.id, 'src/main.txt'), /Обновите список/);
  assert.ok((await comparison.diff(root, later.id, 'src/main.txt')).lines.some((line) => line.text === 'replacement'));
});

test('a missing or changing HEAD is reported rather than shown as a clean workspace', async (t) => {
  const root = await fixture(t);
  const missing = new ProjectComparison(async () => { throw new Error('test Git command failed'); });
  await assert.rejects(missing.list(root), /Не удалось прочитать HEAD/);
  let current = commit;
  const changing = new ProjectComparison(async (_root, [name]) => {
    if (name === 'rev-parse') { const previous = current; current = 'b'.repeat(40); return Buffer.from(previous); }
    return Buffer.alloc(0);
  });
  await assert.rejects(changing.list(root), /Обновите список/);
});

test('lists a large addition and size change without hashing their contents; file-to-directory is deleted', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'large.bin'), '');
  await truncate(join(root, 'large.bin'), 32 * 1024 ** 2);
  await writeFile(join(root, 'grown.bin'), '');
  await truncate(join(root, 'grown.bin'), 32 * 1024 ** 2);
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'index.txt'), 'child');
  const comparison = new ProjectComparison(async (_root, [name]) => {
    if (name === 'rev-parse') return Buffer.from(commit);
    if (name === 'ls-tree') return Buffer.from(row('grown.bin', 'x') + row('docs', 'former file'));
    if (name === 'ls-files') return Buffer.from(['large.bin', 'grown.bin', 'docs/index.txt'].join('\0') + '\0');
    if (name === 'cat-file') return Buffer.from('former file');
    assert.fail(name);
  });
  const result = await comparison.list(root);
  assert.deepEqual(result.changes.map(({ path, status }) => [path, status]),
    [['grown.bin', 'modified'], ['docs', 'deleted'], ['large.bin', 'added'], ['docs/index.txt', 'added']]);
  assert.equal(result.skipped, 0);
  assert.deepEqual(await comparison.diff(root, result.id, 'large.bin'), { tooLarge: true });
  assert.equal((await comparison.diff(root, result.id, 'docs')).lines[0].text, 'former file');
});

test('rejects imported or external Git metadata before using the Git reader', async (t) => {
  const root = await fixture(t);
  const outside = await fixture(t);
  const comparison = new ProjectComparison(async () => assert.fail('Out-of-project metadata must not be read'));
  const directory = join(root, '.git');
  const reject = () => assert.rejects(comparison.list(root), /локальным каталогом/);
  await rm(directory, { recursive: true });
  await writeFile(directory, 'gitdir: ' + join(outside, '.git'));
  await reject();
  await rm(directory);
  await symlink(join(outside, '.git'), directory);
  await reject();
  await rm(directory);
  await mkdir(join(directory, 'objects', 'info'), { recursive: true });
  await writeFile(join(directory, 'objects', 'info', 'alternates'), join(outside, '.git', 'objects'));
  await reject();
  await rm(join(directory, 'objects', 'info', 'alternates'));
  const pack = join(directory, 'objects', 'pack');
  await symlink(join(outside, '.git', 'objects'), pack);
  await reject();
  await rm(pack);
  await mkdir(pack);
  await writeFile(join(outside, '.git', 'objects', 'fixture.idx'), 'outside metadata');
  await symlink(join(outside, '.git', 'objects', 'fixture.idx'), join(pack, 'fixture.idx'));
  await reject();
});

test('review materializes line excerpts from the scoped snapshot and refuses changed Git HEAD or worktree', async (t) => {
  const root = await fixture(t);
  const old = 'before\n';
  const after = 'after\n';
  const path = 'file.txt';
  await writeFile(join(root, path), after);
  let head = commit;
  const reader = async (_root, [name]) => {
    if (name === 'rev-parse') return Buffer.from(head);
    if (name === 'ls-tree') return Buffer.from(row(path, old));
    if (name === 'ls-files') return Buffer.from(path + '\0');
    if (name === 'cat-file') return Buffer.from(old);
    assert.fail(name);
  };
  const comparison = new ProjectComparison(reader);
  const snapshot = await comparison.list(root);
  assert.equal((await comparison.list(root)).id, snapshot.id, 'refreshing an identical snapshot preserves drafts');
  const comment = { anchor: snapshot.changes[0].anchor, path, line: 1, text: 'Check the replacement.', excerpt: 'Not a verified excerpt.' };
  const result = await comparison.review(root, [comment]);
  assert.match(result, /Git HEAD aaaaaaaaa/);
  assert.deepEqual(JSON.parse(result.slice(result.indexOf('\n\n') + 2)), [{
    file: path, newLine: 1, kind: 'added', excerpt: 'after', comment: 'Check the replacement.',
  }]);
  await assert.rejects(comparison.review(root, [{ ...comment, line: 299 }]), /строк больше недоступна/);
  await assert.rejects(comparison.review(root, [{ ...comment, path: '../file.txt' }]), /Проверьте строки/);
  head = 'b'.repeat(40);
  await assert.rejects(comparison.review(root, [comment]), /Обновите список изменений/);
  head = commit;
  await writeFile(join(root, path), 'latest content\n');
  await assert.rejects(comparison.review(root, [comment]), /Обновите список изменений/);
});

test('checks selected files after the final HEAD read and uses one whole-repo validation pair per review', async (t) => {
  const root = await fixture(t);
  const path = 'file.txt';
  const after = 'after\n';
  const before = 'before\n';
  await writeFile(join(root, path), after);
  let reviewing = false;
  let checks = 0;
  let changeFile = false;
  const comparison = new ProjectComparison(async (_root, [name]) => {
    if (name === 'rev-parse') {
      if (reviewing && ++checks === 2 && changeFile) await writeFile(join(root, path), 'changed during HEAD read');
      return Buffer.from(commit);
    }
    if (name === 'ls-tree') return Buffer.from(row(path, before));
    if (name === 'ls-files') return Buffer.from(path + '\0');
    if (name === 'cat-file') return Buffer.from(before);
    assert.fail(name);
  });
  const result = await comparison.list(root);
  const notes = [{ anchor: result.changes[0].anchor, path, line: 1, text: 'Comment.' }];
  reviewing = true;
  await comparison.review(root, notes);
  assert.equal(checks, 2);
  checks = 0;
  changeFile = true;
  await assert.rejects(comparison.review(root, notes), /Обновите список изменений/);
});

test('unrelated refreshes preserve the reviewed file anchor, including during preparation', async (t) => {
  const root = await fixture(t);
  const old = 'before\n';
  const review = 'review this\n';
  const other = 'other\n';
  await writeFile(join(root, 'review.txt'), review);
  await writeFile(join(root, 'other.txt'), other);
  let refreshWhilePreparing = false;
  let latest;
  const comparison = new ProjectComparison(async (_root, [name]) => {
    if (name === 'rev-parse') return Buffer.from(commit);
    if (name === 'ls-tree') return Buffer.from(row('review.txt', old) + row('other.txt', old));
    if (name === 'ls-files') return Buffer.from('review.txt\0other.txt\0');
    if (name === 'cat-file') {
      if (refreshWhilePreparing) {
        refreshWhilePreparing = false;
        await writeFile(join(root, 'other.txt'), 'unrelated change during review\n');
        latest = await comparison.list(root);
      }
      return Buffer.from(old);
    }
    assert.fail(name);
  });
  const result = await comparison.list(root);
  const note = { anchor: result.changes[0].anchor, path: 'review.txt', line: 1, text: 'Keep my comment.' };
  const sibling = { anchor: result.changes[1].anchor, path: 'other.txt', line: 1, text: 'Must not move to a new line.' };
  refreshWhilePreparing = true;
  const body = await comparison.review(root, [note]);
  assert.match(body, /Keep my comment/);
  assert.notEqual(latest.id, result.id);
  assert.equal(latest.changes[0].anchor, note.anchor);
  assert.notEqual(latest.changes[1].anchor, sibling.anchor);
  await assert.rejects(comparison.review(root, [{ ...note, path: 'other.txt' }]), /Обновите список/);
  await assert.rejects(comparison.review(root, [note, sibling]), /Обновите список/);
  await writeFile(join(root, 'review.txt'), 'a different reviewed revision\n');
  const another = await comparison.list(root);
  assert.notEqual(another.changes[0].anchor, note.anchor);
  await assert.rejects(comparison.review(root, [note]), /Обновите список/);
});
