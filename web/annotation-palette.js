// LeafNote shared.js COLORS, shared by every PDF annotation color control.
export const LEAF_COLORS = Object.freeze(['#c0ffb8', '#ffccea', '#adfff1', '#b8eeff', '#ffd0ef', '#d9c3ff', '#a64db4', '#195772']);
export function normalizePalette(input = {}) {
  const colors = Array.isArray(input.colors) && input.colors.length >= 1 && input.colors.length <= 8 && input.colors.every(c => typeof c === 'string' && /^#[\da-f]{6}$/i.test(c))
    ? input.colors.map(c => c.toLowerCase()) : [...LEAF_COLORS];
  const preferred = typeof input.defaultColor === 'string' ? input.defaultColor.toLowerCase() : '';
  return {colors, defaultColor: colors.includes(preferred) ? preferred : colors[0]};
}
