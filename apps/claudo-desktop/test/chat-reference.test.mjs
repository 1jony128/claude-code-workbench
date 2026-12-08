import assert from 'node:assert/strict';
import test from 'node:test';
import { fileLine, parseChatReference, parseWebReference } from '../ui/chat-reference.mjs';

test('chat recognizes project paths and precise file locations', () => {
  assert.deepEqual(parseChatReference('src/index.ts#L18C4'), { kind: 'file', path: 'src/index.ts', line: 18, column: 4 });
  assert.deepEqual(parseChatReference('README.md:4:2', { inlineCode: true }), { kind: 'file', path: 'README.md', line: 4, column: 2 });
  assert.deepEqual(parseChatReference('file:///project/My%20file.txt#L1'), { kind: 'file', path: '/project/My file.txt', line: 1, column: 1 });
  assert.deepEqual(parseChatReference('./My notes/file.txt', { inlineCode: true }), { kind: 'file', path: './My notes/file.txt' });
  assert.deepEqual(parseChatReference('folder/100%25.txt'), { kind: 'file', path: 'folder/100%.txt' });
  for (const value of ['npm run check', 'const value = a/b', 'file:///project/a.ts', 'https://example.test/a']) {
    assert.equal(parseChatReference(value, { inlineCode: true }), null, value);
  }
  for (const value of ['//host/share/file.txt', 'file://host/share/file.txt', 'file:///a/../b', 'src/%2e%2e/file.txt',
    '%2f%2fhost/file.txt', 'src/file.txt#L0', 'src/file.txt#L1C0', 'src/file.txt:99999999999999999', 'src/file.txt#other', 'src/%00.txt']) {
    assert.equal(parseChatReference(value), null, value);
  }
});

test('the external browser accepts only explicit credential-free HTTP or HTTPS addresses', () => {
  assert.deepEqual(parseWebReference('HTTPS://example.test/page#anchor'), { kind: 'web', url: 'https://example.test/page#anchor' });
  assert.deepEqual(parseChatReference('http://127.0.0.1:8080/a'), { kind: 'web', url: 'http://127.0.0.1:8080/a' });
  for (const value of ['file:///tmp/file.txt', 'mailto:a@b.example', 'https://user:pass@example.test', 'https:///example.test',
    'https://example.test\n', 'https://ex\\ample.test', 'https://exam ple.test', 'https://example.test/\u202e', 'https://']) {
    assert.equal(parseWebReference(value), null, value);
  }
});

test('line coordinates preserve displayed characters with LF and CRLF', () => {
  const text = 'first\nsecond\r\n\n';
  assert.deepEqual(fileLine(text, 1), { start: 0, end: 5 });
  assert.deepEqual(fileLine(text, 2), { start: 6, end: 12 });
  assert.deepEqual(fileLine(text, 3), { start: 14, end: 14 });
  assert.deepEqual(fileLine(text, 4), { start: 15, end: 15 });
  assert.equal(fileLine(text, 5), null);
});
