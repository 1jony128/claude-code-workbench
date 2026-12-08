import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { htmlPreviewResponse, previewAddress, previewRoute, resolveHtmlPreview } from '../html-preview.mjs';

const token = '4eecd418-c9b4-4d7b-b1b5-706dae62dfe4';
const address = (path) => previewAddress(token, path);

test('the preview scheme round-trips encoded paths but rejects disguised path separators and protected files', () => {
  const local = 'docs/Отчёт 100% #1.html';
  assert.deepEqual(previewRoute(address(local)), { token, path: local });
  assert.equal(previewRoute('https://' + token + '/report.html'), null);
  for (const suffix of ['docs/%2Foutside.html', 'docs/%5coutside.html', 'docs/%00.html',
    '.claude/launch.html', '.git/config.html', 'docs/.hidden.png', '/docs/report.html', 'docs/%']) {
    assert.equal(previewRoute('claude-local-preview://' + token + '/' + suffix), null, suffix);
  }
  assert.equal(previewRoute('claude-local-preview://name@' + token + '/report.html'), null);
});

test('preview serves only the chosen HTML and approved asset types; scripts require an explicit tab option', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'claude-local-html-qa-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'project');
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(root, 'docs'));
  const document = 'docs/report.html';
  await writeFile(join(root, document), '<title>Selected report</title>');
  await writeFile(join(root, 'docs', 'another.html'), '<title>Other report</title>');
  await writeFile(join(root, 'assets', 'main.js'), 'window.local = true');
  await writeFile(join(root, 'assets', 'config.json'), '{"test":true}');
  await writeFile(join(scratch, 'outside.svg'), '<svg/>');
  await symlink(join(scratch, 'outside.svg'), join(root, 'assets', 'escaped.svg'));
  await link(join(scratch, 'outside.svg'), join(root, 'assets', 'hardlink.svg'));
  await writeFile(join(root, 'assets', 'stylesheet.css'), 'body { color: red }');
  const disabled = { root, document, token, scripts: false };
  const enabled = { ...disabled, scripts: true };
  for (const entry of ['docs/another.html', 'assets/config.json', 'assets/escaped.svg', 'assets/hardlink.svg']) {
    assert.equal((await htmlPreviewResponse(enabled, address(entry))).status, 404, entry);
  }
  assert.equal((await htmlPreviewResponse(disabled, address('assets/main.js'))).status, 404);
  assert.equal((await htmlPreviewResponse(enabled, address('assets/main.js'))).headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal((await htmlPreviewResponse(enabled, address(document), 'POST')).status, 404);
  assert.equal((await htmlPreviewResponse(disabled, address(document), 'HEAD')).body, null);
  const css = await htmlPreviewResponse(disabled, address('assets/stylesheet.css'));
  assert.equal(await css.text(), 'body { color: red }');
  const noScripts = await htmlPreviewResponse(disabled, address(document));
  assert.match(noScripts.headers.get('content-security-policy'), /script-src 'none'/);
  const yesScripts = await htmlPreviewResponse(enabled, address(document));
  assert.match(yesScripts.headers.get('content-security-policy'), /sandbox allow-scripts/);
  assert.match(yesScripts.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(await yesScripts.text(), '<title>Selected report</title>');
  assert.equal(await resolveHtmlPreview(root, join(root, document)), document);
  await assert.rejects(resolveHtmlPreview(root, join(scratch, 'outside.svg')), /вне рабочей папки/);
});
