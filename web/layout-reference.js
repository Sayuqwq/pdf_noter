import {minimapDefaults, panelWidth} from './minimap-layout.js';

// The original maximized 2560 px reading surface at 150%, less its scrollbar.
// Persist the two column measures in the private reading view, in layout pixels.
const referenceWidth = 1697;
export const displayCompensation = dpr => 1.5 / (Number(dpr) || 1);

export function layoutReference(view, outlineWidth = 0) {
  const saved = view?.layoutReference;
  if (saved && [saved.paperWidth, saved.minimapPageWidth].every(n => Number.isFinite(n) && n >= 64 && n <= 4096)) return saved;
  const available = referenceWidth - Math.min(referenceWidth * .4, Math.max(0, outlineWidth));
  const map = {...minimapDefaults, ...view?.minimap};
  const dock = map.visible && map.pinned ? panelWidth(available, map.widthRatio) : 0;
  return {paperWidth: Math.round(available - dock) / 2, minimapPageWidth: available / 2};
}
