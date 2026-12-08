import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandShortcutKey, shortcutCaption, workbenchShortcut } from '../ui/workbench-keys.mjs';

test('Windows shortcuts use the displayed physical key even with a Russian keyboard layout', () => {
  for (const [code, key, expected] of [['KeyN', 'т', 'n'], ['KeyK', 'л', 'k'],
    ['KeyU', 'г', 'u'], ['Comma', 'б', ','], ['Slash', '.', '/']]) {
    assert.equal(commandShortcutKey({ code, key }, true), expected);
  }
  assert.equal(commandShortcutKey({ code: 'KeyN', key: 'n' }, false), 'n');
  assert.equal(commandShortcutKey({ code: 'KeyN', key: 'z' }, false), 'z');
  assert.equal(shortcutCaption('⇧⌘ B', true), 'Ctrl+Shift+B');
  assert.equal(workbenchShortcut('KeyB', true), 'browser');
  assert.equal(shortcutCaption('⌘ J', true), 'Ctrl+J');
  assert.equal(shortcutCaption('⌘ J', false), '⌘ J');
});
