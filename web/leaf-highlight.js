// Extracted from html_noter/extension/content.js highlightRule and shared.js
// STYLES. Keep these source rules separate from the PDF bitmap/geometry adapter.
export const LEAF_HIGHLIGHT_STYLES = {light:'背景高亮', bold:'下划线', marker:'马克笔', double:'双下划线', dotted:'点状下划线', dashed:'虚线', wave:'波浪线', textColor:'文字颜色', del:'删除线', outline:'描边', handDrawnCircle:'手绘圈选', mosaic:'遮盖'};
export const PDF_HIGHLIGHT_STYLES = Object.fromEntries(Object.entries(LEAF_HIGHLIGHT_STYLES).map(([id,label])=>[id==='bold'?'underline':id,label]));

export function highlightRule(style,color,foreground) {
  const underline=`text-decoration-line:underline;text-decoration-color:${color};text-decoration-thickness:2px;text-decoration-skip-ink:none;`;
  switch(style) {
    case 'bold':return underline+'text-decoration-style:solid;';
    case 'double':return underline+'text-decoration-style:double;';
    case 'dotted':return underline+'text-decoration-style:dotted;';
    case 'dashed':return underline+'text-decoration-style:dashed;';
    case 'wave':return underline+'text-decoration-style:wavy;';
    case 'del':return `text-decoration:line-through solid ${color};`;
    case 'textColor':return `color:${color};`;
    case 'marker':return `background-color:${color}a6;color:${foreground};`;
    case 'outline':case 'handDrawnCircle':case 'mosaic':return '';
    default:return `background-color:${color};color:${foreground};`;
  }
}
