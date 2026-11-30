// LeafNote's editable source is held in text nodes, including delimiter spans.
// A structural block or cell sets the boundary for inline caret calculations.
export const blockSelector = 'p,div,blockquote,h1,h2,h3,h4,h5,h6,li,td,th,caption,pre';
export const markSelector = '[data-leafnote-md-kind]';
export const syntaxSelector = '[data-leafnote-md-token]';

export function elementAt(node) {
  return node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
}
