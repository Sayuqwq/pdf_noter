export const localeNames = Object.freeze({'zh-CN':'简体中文', en:'English', ja:'日本語', ko:'한국어'});
const holes = /\{([0-9]+)\}/g;
const placeholders = text => [...text.matchAll(holes)].map(hit=>hit[1]).sort().join(',');

export function validatedMessages(base, pack) {
  if (base?.locale !== 'zh-CN' || !base.entries || !pack?.entries ||
      !Object.hasOwn(localeNames, pack.locale) || !Number.isSafeInteger(pack.revision) || pack.revision < 0)
    throw Error('Invalid language pack');
  const messages = [];
  for (const [key,entry] of Object.entries(base.entries)) {
    const item = pack.entries[key];
    if (typeof entry.source !== 'string' || !entry.hash || item?.hash !== entry.hash ||
        typeof item.text !== 'string' || !item.text.trim() || placeholders(entry.source)!==placeholders(item.text)) continue;
    messages.push([key,entry.source,item.text]);
  }
  return messages;
}

export function formatMessage(text, args) {
  return text.replace(holes,(whole,n)=>args[n] === undefined ? whole : String(args[n]));
}

export function createCatalog(messages=[]) {
  const keyed = new Map(), exact = new Map(), patterns = [];
  for (const [key,source,target] of messages) {
    keyed.set(key,{source,target});
    if (exact.has(source)) continue;
    exact.set(source,target);
    if (!/\{\d+\}/.test(source)) continue;
    const literals=source.split(/\{\d+\}/), anchor=literals.reduce((a,b)=>a.length>b.length?a:b);
    // No wildcard-only templates. Allow ordinary multiline UI messages but keep
    // backtracking bounded by matching literal chunks in a single forward pass.
    if (!anchor.trim() || literals.slice(1,-1).some(x=>!x)) continue;
    const indexes = [...source.matchAll(holes)].map(hit=>+hit[1]);
    patterns.push({literals, indexes, target, anchor});
  }
  patterns.sort((a,b)=>b.anchor.length-a.anchor.length);
  const match = raw => {
    if(exact.has(raw)) return exact.get(raw);
    if(raw.length > 8192 || !/[a-zA-Z\u3400-\u9fff]/.test(raw))return raw;
    for(const {literals,indexes,target,anchor} of patterns){
      if(!raw.includes(anchor)||!raw.startsWith(literals[0])||!raw.endsWith(literals.at(-1)))continue;
      let pos=literals[0].length, ok=true;
      const args=[];
      for(let i=0;i<indexes.length;i++){
        const literal=literals[i+1], at=i===indexes.length-1?raw.length-literal.length:raw.indexOf(literal,pos);
        if(at<pos){ok=false;break;}
        const slot=indexes[i], value=raw.slice(pos,at);
        if(args[slot]!==undefined&&args[slot]!==value){ok=false;break;}
        args[slot]=value;pos=at+literal.length;
      }
      if(ok&&pos===raw.length)return formatMessage(target,args);
    }
    return raw;
  };
  return {render:match, byKey:(key,source,args)=>{
    const entry=keyed.get(key);
    return formatMessage(entry?.source===source?entry.target:source,args);
  },
    bySource:(source,args)=>formatMessage(exact.get(source)??source,args)};
}

