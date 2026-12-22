// Adapt external clipboard fragments before LeafNote stores their editable Markdown.
const spaceReference = /&(?:#(?:0*32|x0*20|0*160|x0*a0)|nbsp);/i;
const allSpaceReferences = new RegExp(spaceReference.source, 'gi');
const nbspReference = /^(?:&nbsp;|&#(?:0*160|x0*a0);)$/i;
function decodeTextSpaces(root) {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement.closest('pre,code,[data-leafnote-md-kind="code"],[data-leafnote-md-token]')) continue;
    node.data = node.data.replace(allSpaceReferences, (ref, offset, value) => {
      let start = offset;
      while (start > 0 && value[start - 1] === '\\') start--;
      if ((offset - start) % 2) return ref;
      return nbspReference.test(ref) ? '\u00a0' : ' ';
    });
  }
}

export function semanticPasteSource(content, markdown, decodeSpaces = false) {
  if (decodeSpaces) decodeTextSpaces(content);
  return markdown.inlineSource(content, true);
}

export function externalPasteHtml(html, text, plain, doc, markdown, richText) {
  if (plain) return markdown.fromClipboard(html, text, true, doc);
  const holder = doc.createElement('div');
  if (html) {
    markdown.validate({comment: text, commentHtml: html});
    holder.innerHTML = richText.clipboardHtml(html, doc);
    // Code editors often expand tabs to spaces in their presentation-only HTML.
    if (text.includes('\t') && !holder.querySelector(':not(div,p,br)'))
      return markdown.fromClipboard('', text, true, doc);
    return richText.html(semanticPasteSource(holder, markdown));
  }
  const source = markdown.fromClipboard('', text, false, doc);
  if (!spaceReference.test(text)) return source;
  // Parse *before* decoding references. This identifies the original strong spans,
  // literal code and link destinations without guessing which way a delimiter faces.
  holder.innerHTML = source;
  markdown.decorate(holder);
  decodeTextSpaces(holder);
  return richText.html(markdown.strip(holder));
}
