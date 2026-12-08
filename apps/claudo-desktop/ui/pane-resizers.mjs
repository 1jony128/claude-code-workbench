const preferenceKey = 'claudo.panel-widths.v1';
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

function readPreferences() {
  try { return JSON.parse(localStorage.getItem(preferenceKey)) ?? {}; }
  catch { return {}; }
}

export function createPaneResizers(app, { sidebar, workbench, context }) {
  const saved = readPreferences();
  const style = getComputedStyle(app);
  const length = (key) => Number.parseInt(style.getPropertyValue(key), 10);
  const centerMin = length('--chat-min');
  const panes = Object.entries({ sidebar, workbench }).map(([key, pane]) => ({
    key, pane, handle: document.getElementById(key + '-resizer'),
    min: length('--' + key + '-min'), max: length('--' + key + '-max'),
    sign: key === 'sidebar' ? 1 : -1,
  }));
  const widths = {};
  let drag;
  let frame = 0;

  function render({ key, min, max }, width) {
    const property = '--' + key + '-width';
    if (Number.isFinite(width)) app.style.setProperty(property, clamp(width, min, max) + 'px');
    else app.style.removeProperty(property);
  }

  function store(pane, width) {
    if (width === undefined) delete widths[pane.key];
    else widths[pane.key] = width;
    render(pane, width);
    try { localStorage.setItem(preferenceKey, JSON.stringify(widths)); } catch { /* Sizing also works without storage. */ }
  }

  function currentMax(pane) {
    const other = panes.find((candidate) => candidate !== pane);
    const docked = pane.key === 'sidebar' && context.offsetWidth && getComputedStyle(context).position !== 'absolute';
    return clamp(app.clientWidth - other.pane.offsetWidth - (docked ? context.offsetWidth : 0) - centerMin, pane.min, pane.max);
  }

  function updateAccessibility() {
    for (const pane of panes) {
      const size = pane.pane.offsetWidth;
      if (!size) continue;
      pane.handle.setAttribute('aria-valuemax', String(Math.max(size, currentMax(pane))));
      pane.handle.setAttribute('aria-valuenow', String(size));
    }
  }

  function direction(pane) { return pane.sign * (getComputedStyle(app).direction === 'rtl' ? -1 : 1); }

  function desiredSize(state) {
    return clamp(Math.round(state.width + (state.x - state.startX) * state.direction), state.pane.min, state.max);
  }

  function endDrag(commit) {
    if (!drag) return;
    const state = drag;
    drag = undefined;
    cancelAnimationFrame(frame);
    frame = 0;
    app.classList.remove('panel-resizing');
    delete state.pane.handle.dataset.dragging;
    if (state.pane.handle.hasPointerCapture(state.pointer)) state.pane.handle.releasePointerCapture(state.pointer);
    const size = desiredSize(state);
    if (commit && size !== state.width) store(state.pane, size);
    else render(state.pane, widths[state.pane.key]);
  }

  for (const pane of panes) {
    if (Number.isFinite(saved[pane.key])) widths[pane.key] = clamp(saved[pane.key], pane.min, pane.max);
    render(pane, widths[pane.key]);
    const { handle } = pane;
    handle.setAttribute('aria-valuemin', String(pane.min));
    handle.addEventListener('pointerdown', (event) => {
      if (drag || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      drag = { pane, pointer: event.pointerId, startX: event.clientX, x: event.clientX,
        width: pane.pane.offsetWidth, max: currentMax(pane), direction: direction(pane) };
      handle.dataset.dragging = '';
      app.classList.add('panel-resizing');
    });
    handle.addEventListener('pointermove', (event) => {
      if (drag?.pointer !== event.pointerId || drag?.pane !== pane) return;
      drag.x = event.clientX;
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        if (drag) render(drag.pane, desiredSize(drag));
      });
    });
    handle.addEventListener('pointerup', (event) => {
      if (drag?.pointer !== event.pointerId || drag?.pane !== pane) return;
      drag.x = event.clientX;
      endDrag(true);
    });
    const cancel = (event) => { if (drag?.pointer === event.pointerId) endDrag(false); };
    handle.addEventListener('pointercancel', cancel);
    handle.addEventListener('lostpointercapture', cancel);
    handle.addEventListener('dblclick', () => store(pane));
    handle.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && drag) {
        event.preventDefault();
        event.stopPropagation();
        endDrag(false);
        return;
      }
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const max = currentMax(pane);
      const delta = (event.key === 'ArrowRight' ? 1 : -1) * direction(pane) * 16;
      const next = event.key === 'Home' ? pane.min : event.key === 'End' ? max : pane.pane.offsetWidth + delta;
      store(pane, clamp(next, pane.min, max));
    });
  }

  const observer = new ResizeObserver(updateAccessibility);
  observer.observe(app);
  observer.observe(context);
  for (const { pane } of panes) observer.observe(pane);
  window.addEventListener('resize', () => endDrag(false));
}
