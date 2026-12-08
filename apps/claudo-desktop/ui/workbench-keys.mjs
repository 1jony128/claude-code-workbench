const shifted = new Map([['KeyD', 'changes'], ['KeyB', 'browser'], ['KeyF', 'files']]);
const unshifted = new Map([['KeyJ', 'terminal'], ['Semicolon', 'side']]);

export function workbenchShortcut(code, shift) {
  return (shift ? shifted : unshifted).get(code);
}

export function shortcutCaption(label, windows) {
  if (!windows) return label;
  return label.replace(/^⇧⌘ /, 'Ctrl+Shift+').replace(/^⌘ /, 'Ctrl+');
}

const windowsCommandKeys = new Map([
  ['KeyN', 'n'], ['KeyK', 'k'], ['KeyU', 'u'], ['Comma', ','], ['Slash', '/'],
]);

export function commandShortcutKey(event, windows) {
  return windows ? windowsCommandKeys.get(event.code) : event.key.toLowerCase();
}
