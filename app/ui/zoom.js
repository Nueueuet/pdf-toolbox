/** The stops a page can be shown at: 10, 25, 50, 75, 100, then every 50 up to 2000 %. */
export const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, ...Array.from({ length: 39 }, (_, i) => 1 + i / 2)];

export function nextZoom(current, direction, max = 20) {
  const steps = ZOOM_STEPS.filter(z => z <= max);
  return direction > 0
    ? steps.find(z => z > current + 0.000001) ?? max
    : steps.reverse().find(z => z < current - 0.000001) ?? ZOOM_STEPS[0];
}

export const zoomLabel = zoom => `${Number((zoom * 100).toFixed(2))}%`;

/** Commit on Enter or focus loss; leave a partially typed value alone. */
export function wireZoomInput(input, { getZoom, setZoom, max = 20 }) {
  input.type = 'text';
  input.inputMode = 'decimal';
  input.spellcheck = false;
  input.classList.add('zoom-input');
  input.title = `Zoom: 10–${max * 100}%. Enter to apply, Escape to cancel.`;
  let dirty = false;
  const sync = (zoom = getZoom(), force = false) => {
    if (force || document.activeElement !== input) input.value = zoomLabel(zoom);
  };
  const commit = (onBlur = false) => {
    if (!dirty) { sync(getZoom(), true); return true; }
    const raw = input.value.trim().replace(/%$/, '').trim().replace(',', '.');
    const percent = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isFinite(percent) || percent < 10 || percent > max * 100) {
      if (onBlur) { dirty = false; input.setCustomValidity(''); sync(getZoom(), true); }
      else { input.setCustomValidity(`Enter a zoom from 10 to ${max * 100}%.`); input.reportValidity(); }
      return false;
    }
    dirty = false;
    input.setCustomValidity('');
    setZoom(percent / 100);
    sync(getZoom(), true);
    return true;
  };
  input.addEventListener('focus', () => input.select());
  input.addEventListener('input', () => { dirty = true; input.setCustomValidity(''); });
  input.addEventListener('blur', () => commit(true));
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault(); event.stopPropagation();
      if (commit()) input.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      dirty = false; input.setCustomValidity(''); sync(getZoom(), true); input.blur();
    }
  });
  sync();
  return sync;
}
