const itemSelector = '[data-sort-kind]';
const depth = (element) => Number(element.dataset.depth ?? 0);
const chatSibling = (row, direction) => row.closest('.session-slot')?.[direction]?.querySelector('.session-row');

export function createSidebarReorder(list, { move, onEnd, onStart }) {
  let gesture;
  let target;
  let indicator;
  let targetEdge;
  let frame = 0;
  let suppressClick = false;

  function compatible(source, candidate) {
    return candidate && source !== candidate && source.dataset.sortKind === candidate.dataset.sortKind
      && source.dataset.sortScope === candidate.dataset.sortScope;
  }

  function mark(next, edge, line = next) {
    if (indicator && indicator !== line) delete indicator.dataset.dropEdge;
    target = next;
    targetEdge = edge;
    indicator = line;
    if (indicator && indicator.dataset.dropEdge !== edge) indicator.dataset.dropEdge = edge;
  }

  function paint(allowScroll) {
    if (!gesture?.dragging) return;
    const { x, y, source } = gesture;
    const box = list.getBoundingClientRect();
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) { mark(null); return; }
    if (allowScroll) {
      const edge = 36;
      const speed = y < box.top + edge ? -8 : y > box.bottom - edge ? 8 : 0;
      if (speed) {
        const previous = list.scrollTop;
        list.scrollTop += speed;
        if (list.scrollTop !== previous) schedule();
      }
    }
    const under = document.elementFromPoint(x, y);
    const project = source.dataset.sortKind === 'project';
    const group = project ? under?.closest('[data-project-group]') : null;
    const hovered = project ? group?.firstElementChild : under?.closest(itemSelector) ?? under?.closest('.session-slot')?.querySelector('.session-row');
    let candidate = hovered;
    if (!project && candidate?.dataset.sortKind === 'chat') {
      while (candidate && !compatible(source, candidate) && depth(candidate) > 0) {
        const level = depth(candidate);
        candidate = chatSibling(candidate, 'previousElementSibling');
        while (candidate && depth(candidate) >= level) candidate = chatSibling(candidate, 'previousElementSibling');
      }
    }
    if (!candidate || !list.contains(candidate) || !compatible(source, candidate)) { mark(null); return; }
    const rect = (group ?? candidate).getBoundingClientRect();
    const edge = candidate === hovered && y < rect.top + rect.height / 2 ? 'before' : 'after';
    let line = candidate;
    if (!project && edge === 'after') {
      let next = chatSibling(line, 'nextElementSibling');
      while (next && depth(next) > depth(candidate)) {
        line = next;
        next = chatSibling(line, 'nextElementSibling');
      }
    }
    mark(candidate, edge, line);
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; paint(true); });
  }

  function perform(source, candidate, edge) {
    move({ kind: source.dataset.sortKind, from: source.dataset.sortId, to: candidate.dataset.sortId, edge });
  }

  function finish(commit) {
    const state = gesture;
    if (!state) return;
    if (commit && state.dragging) paint(false);
    const destination = target;
    const edge = targetEdge;
    gesture = undefined;
    cancelAnimationFrame(frame);
    frame = 0;
    mark(null);
    if (!state.dragging) return;
    delete state.source.dataset.sortDragging;
    list.classList.remove('is-sorting');
    if (list.hasPointerCapture(state.pointer)) list.releasePointerCapture(state.pointer);
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    if (commit && destination) perform(state.source, destination, edge);
    onEnd();
  }

  list.addEventListener('pointerdown', (event) => {
    const source = event.target.closest(itemSelector);
    if (gesture || !source || !event.isPrimary || event.button !== 0 ||
        (event.pointerType === 'touch' && !event.target.closest('.sort-grip'))) return;
    gesture = { source, pointer: event.pointerId, startX: event.clientX, startY: event.clientY, dragging: false };
  });
  window.addEventListener('pointermove', (event) => {
    if (gesture?.pointer !== event.pointerId) return;
    gesture.x = event.clientX;
    gesture.y = event.clientY;
    if (!gesture.dragging) {
      if (Math.hypot(gesture.x - gesture.startX, gesture.y - gesture.startY) < 7) return;
      if (!gesture.source.isConnected) { finish(false); return; }
      gesture.dragging = true;
      list.setPointerCapture(event.pointerId);
      gesture.source.dataset.sortDragging = '';
      list.classList.add('is-sorting');
      onStart();
    }
    schedule();
  });
  window.addEventListener('pointerup', (event) => {
    if (gesture?.pointer !== event.pointerId) return;
    gesture.x = event.clientX;
    gesture.y = event.clientY;
    finish(true);
  });
  for (const name of ['pointercancel', 'lostpointercapture']) {
    window.addEventListener(name, (event) => {
      if (gesture?.pointer === event.pointerId && (name !== 'lostpointercapture' || event.target === list)) finish(false);
    });
  }
  window.addEventListener('blur', () => finish(false));
  list.addEventListener('scroll', () => { if (gesture?.dragging) schedule(); });
  list.addEventListener('click', (event) => {
    if (suppressClick) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !gesture?.dragging) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    finish(false);
  }, true);
  list.addEventListener('keydown', (event) => {
    const source = event.target.closest(itemSelector);
    if (!source || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const up = event.key === 'ArrowUp';
    const siblings = [...list.querySelectorAll(itemSelector)].filter((item) => item === source || compatible(source, item));
    const candidate = siblings[siblings.indexOf(source) + (up ? -1 : 1)];
    if (candidate) perform(source, candidate, up ? 'before' : 'after');
  });
  return { get active() { return Boolean(gesture?.dragging); } };
}
