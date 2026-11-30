// Outline coordinates are normalized against the rotated, cropped PDF page.
export const OUTLINE_INSET = 24;
const unit = value => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null;

export function outlinePosition(item) {
  if (item?.precision !== 'position') return null;
  const y = unit(item.target?.y);
  return y === null ? null : {x:unit(item.target?.x), y};
}

export function currentOutlineSection(items, pageIndex, y = 0, tolerance = 1e-7) {
  let current = null, currentY = -1;
  for (const item of items) {
    if (!Number.isInteger(item.pageIndex) || item.pageIndex < 0 || item.pageIndex > pageIndex) continue;
    const targetY = outlinePosition(item)?.y ?? 0;
    if (item.pageIndex === pageIndex && targetY > y + tolerance) continue;
    if (!current || item.pageIndex > current.pageIndex || (item.pageIndex === current.pageIndex && targetY >= currentY)) {
      current = item; currentY = targetY;
    }
  }
  return current;
}

export function outlineScrollTarget(item, page, view, scroll, ratio) {
  const position = outlinePosition(item), inset = OUTLINE_INSET * ratio;
  let horizontal;
  const destinationX = unit(item?.target?.x);
  if (destinationX !== null) {
    const x = page.left + destinationX * page.width;
    // Move only as far as needed to expose the destination, with breathing room.
    horizontal = x < view.left + inset ? x - view.left - inset : x > view.right - inset ? x - view.right + inset : 0;
  } else {
    horizontal = page.width > view.width ? page.left - view.left : page.left < view.left ? page.left - view.left : page.right > view.right ? page.right - view.right : 0;
  }
  return {left:scroll.left + horizontal / ratio,
    top:scroll.top + (page.top + (position?.y ?? 0) * page.height - view.top - (position ? inset : 0)) / ratio};
}
