// Build-time inventory. The pinned Playwright dev dependency supplies Babel.
const fs = require('node:fs');
const path = require('node:path');
const {babelParse} = require(path.join(path.dirname(require.resolve('playwright/package.json')), 'lib/transform/babelBundle.js'));

const data = [];
function concatenatedParts(node) {
  const parts = [];
  function hasLiteral(part) {
    return part.type === 'StringLiteral' || (part.type === 'BinaryExpression' &&
      part.operator === '+' && (hasLiteral(part.left) || hasLiteral(part.right)));
  }
  function flatten(part) {
    if (part.type === 'BinaryExpression' && part.operator === '+' && hasLiteral(part)) {
      flatten(part.left);
      flatten(part.right);
    } else parts.push(part);
  }
  flatten(node);
  return parts;
}
function walk(node, file, scope) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'FunctionDeclaration') scope = node.id?.name || scope;
  if (scope === 'translationPrompt') return;
  if (file === 'web/version-history.js' && node.type === 'VariableDeclarator' && node.id?.name === 'releases') {
    for (const release of node.init.elements) {
      const fields = Object.fromEntries(release.properties.map(p => [p.key.name,p.value]));
      const key = 'release.' + fields.version.value;
      data.push([fields.title.value,file,'title',key+'.title']);
      fields.changes.elements.forEach((v,i) => data.push([v.value,file,'change',key+'.change.'+i]));
    }
    return;
  }
  if (node.type === 'StringLiteral') data.push([node.value,file,scope]);
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const parts = concatenatedParts(node);
    if (parts.length > 1) {
      let slot = 0;
      const message = parts.map(part => part.type === 'StringLiteral' ? part.value : '{' + slot++ + '}').join('');
      data.push([message,file,scope]);
      for (const part of parts) if (part.type !== 'StringLiteral') walk(part,file,scope);
      return;
    }
  }
  if (node.type === 'TemplateLiteral') {
    const text = node.quasis.map((q,i) => (i ? '{'+(i-1)+'}' : '') + (q.value.cooked ?? q.value.raw)).join('');
    data.push([text,file,scope]);
  }
  for (const [k,v] of Object.entries(node)) {
    if (['loc','extra','leadingComments','trailingComments','innerComments','comments','tokens'].includes(k)) continue;
    if (Array.isArray(v)) v.forEach(child => walk(child,file,scope));
    else if (v && typeof v === 'object') walk(v,file,scope);
  }
}
for (const file of process.argv.slice(2)) {
  walk(babelParse(fs.readFileSync(file,'utf8'),file,true).program,file,'ui');
}
process.stdout.write(JSON.stringify(data.filter(row=>/[\u3400-\u9fff]/u.test(row[0]))));
