import { action, el, icon } from './view.mjs';
import { maxWorkbenchTabs } from './workbench-policy.mjs';

export function tabStrip(label, newLabel, onAdd) {
  const bar = el('div', 'workbench-tabs');
  const items = el('div', 'workbench-tab-items');
  items.setAttribute('role', 'group');
  items.ariaLabel = label;
  const add = action('', onAdd);
  add.classList.add('icon');
  add.title = add.ariaLabel = newLabel;
  add.append(icon('plus'));
  bar.append(items, add);
  return {
    bar,
    render(tabs, selected, select, close) {
      const active = items.contains(document.activeElement) ? document.activeElement : null;
      const focused = active?.dataset.workbenchTab;
      const kind = active?.dataset.tabAction;
      const previous = [...items.children].findIndex((group) => group.firstElementChild?.dataset.workbenchTab === focused);
      const adjacent = tabs[Math.min(previous, tabs.length - 1)]?.id;
      let restore;
      let neighbor;
      items.replaceChildren(...tabs.map(({ id, label: title, name = title }) => {
        const group = el('div', 'workbench-tab');
        const toggle = action(title, () => select(id));
        toggle.title = title;
        toggle.setAttribute('aria-pressed', String(id === selected));
        if (id === adjacent) neighbor = toggle;
        const remove = action('', () => close(id));
        remove.classList.add('icon', 'small-icon');
        remove.title = remove.ariaLabel = 'Закрыть: ' + name;
        remove.append(icon('close'));
        for (const [button, action] of [[toggle, 'select'], [remove, 'close']]) {
          button.dataset.workbenchTab = id;
          button.dataset.tabAction = action;
          if (focused === id && kind === action) restore = button;
        }
        group.append(toggle, remove);
        return group;
      }));
      add.disabled = tabs.length >= maxWorkbenchTabs;
      if (focused) (restore ?? neighbor ?? add).focus({ preventScroll: true });
    },
  };
}
