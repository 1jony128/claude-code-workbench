import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { documentBudget, importProjectMp3, snapshotAttachment, snapshotBlock, sshFileAttachments, textBudget } from '../attachment-snapshot.mjs';

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'ssh-attachment-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  await mkdir(root);
  const item = async (filename, data, roots) => {
    await writeFile(filename, data);
    return { filename, descriptor: { name: basename(filename) }, snapshot: await snapshotAttachment(filename, statSync(filename, { bigint: true }), roots) };
  };
  return { base, root, item };
}

test('SSH copies only the chosen external bytes while keeping workspace paths for local tools', async (t) => {
  const { base, root, item } = await fixture(t);
  const external = await item(join(base, 'chosen.txt'), 'Пример оригинала.');
  const internal = await item(join(root, 'reference.txt'), 'Use Read on the workspace path.', [root]);
  const pdf = await item(join(base, 'chosen.pdf'), '%PDF-1.4\nfixture bytes');
  await writeFile(external.filename, 'Unapproved replacement.');
  const { paths, copies } = sshFileAttachments([internal, external, pdf], [root]);
  assert.deepEqual(paths, [internal.filename]);
  const [text, document] = copies.map(snapshotBlock);
  assert.match(text.text, /Пример оригинала/);
  assert.doesNotMatch(text.text, /Unapproved replacement/);
  assert.ok(!text.text.includes(base));
  assert.deepEqual(document, { type: 'document', title: 'chosen.pdf',
    source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from('%PDF-1.4\nfixture bytes').toString('base64') } });
  assert.throws(() => sshFileAttachments([internal], []), /вне рабочих папок/);
  assert.equal(sshFileAttachments([external], [base]).copies.length, 1);
});

test('SSH refuses unsupported external files and over-budget attachments instead of sending inaccessible paths', async (t) => {
  const { base, root, item } = await fixture(t);
  const blob = await item(join(base, 'blob.bin'), Buffer.from([0, 255, 0]));
  const huge = await item(join(base, 'huge.txt'), Buffer.alloc(textBudget + 1, 65));
  const har = await item(join(base, 'headers.har'), '{"authorization":"private fixture"}');
  const invalidPdf = await item(join(base, 'fake.pdf'), 'not a PDF');
  for (const file of [blob, huge, har, invalidPdf]) {
    assert.equal(file.snapshot, undefined);
    assert.throws(() => sshFileAttachments([file], [root]), /вне рабочих папок/);
  }
  const text = await item(join(base, 'large.txt'), Buffer.alloc(textBudget, 65));
  assert.throws(() => sshFileAttachments([text, text], [root]), /размер текстовых вложений/);
  const document = await item(join(base, 'large.pdf'), Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(documentBudget - 5, 65)]));
  assert.throws(() => sshFileAttachments([document, { buffer: Buffer.from('image') }], [root]), /размер PDF и изображений/);
});

test('SSH does not read a different file substituted after selection', { skip: process.platform === 'win32' }, async (t) => {
  const { base, root, item } = await fixture(t);
  const file = await item(join(root, 'selected.txt'), 'selected only');
  const expected = statSync(file.filename, { bigint: true });
  const other = await item(join(base, 'private.txt'), 'not selected');
  await rename(file.filename, join(base, 'old.txt'));
  await symlink(other.filename, file.filename);
  await assert.rejects(snapshotAttachment(file.filename, expected));
  await rm(file.filename);
  await writeFile(file.filename, 'another replacement');
  await assert.rejects(snapshotAttachment(file.filename, expected), /Файл изменился/);
});

test('an MP3 copy cancelled before registration leaves no file in the project', { skip: process.platform === 'win32' }, async (t) => {
  const { base, root } = await fixture(t);
  const project = await realpath(root);
  const source = join(base, 'recording.mp3');
  await writeFile(source, Buffer.from([255, 251, 144, 100]));
  const expected = statSync(source, { bigint: true });
  const projectEntry = statSync(project, { bigint: true });
  let checks = 0;
  await assert.rejects(importProjectMp3(source, expected, project, projectEntry, () => ++checks < 3), /папка изменилась/);
  assert.deepEqual(await readdir(project), []);
  const file = await importProjectMp3(source, expected, project, projectEntry, () => true);
  const item = { filename: file, descriptor: { name: basename(file) } };
  assert.deepEqual(sshFileAttachments([item], [project]), { paths: [file], copies: [] });
});
