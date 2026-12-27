// Columns belong to registered devices, not to the moving tips of Git branches.
const colors = ['#187059', '#3168b5', '#b95a14', '#8747a1', '#ae345b', '#087981', '#836611', '#5057ae'];
const numbered = n => Number.isSafeInteger(n) && n > 0;
const colorFor = n => colors[n - 1] || 'hsl(' + ((n * 137.508) % 360) + ' 60% 37%)';

export function commitBranches(commit) {
  const branches = [];
  for (const ref of new Set(commit.refs || [])) {
    if (ref === 'refs/heads/main' || ref === 'refs/remotes/peer/main') {
      branches.push({kind:ref === 'refs/heads/main' ? 'local' : 'remote', label:'main'});
    } else if (ref.startsWith('devices/')) {
      const number = commit.refNumbers?.[ref];
      const id = ref.slice('devices/'.length);
      const short = numbered(number) ? String(number).padStart(3,'0')
        : id.length > 8 ? id.slice(0,8)+'…' : id;
      branches.push({kind:'device', label:'devices/'+short, number,
        color:numbered(number) ? colorFor(number) : '#73777d'});
    } else {
      branches.push({kind:'other',label:ref});
    }
  }
  const order = {local:0,remote:1,device:2,other:3};
  return branches.sort((a,b)=>order[a.kind]-order[b.kind] ||
    (a.number ?? Infinity)-(b.number ?? Infinity) || a.label.localeCompare(b.label));
}

export function commitGraph(history, numbers = []) {
  const authors = history.map(c => numbered(c.deviceNumber) ? c.deviceNumber : null);
  const ids = [...new Set([...numbers, ...authors].filter(numbered))].sort((a,b) => a - b);
  if (authors.includes(null)) ids.push(null);
  let width = 0;
  const columns = ids.map(number => {
    const label = number === null ? '未编号' : String(number).padStart(3, '0');
    const size = number === null ? 48 : Math.max(32, label.length * 8 + 8);
    const x = width + size / 2;
    width += size;
    return {number, label, size, x, color: number === null ? '#73777d' : colorFor(number)};
  });
  const byNumber = new Map(columns.map(c => [c.number, c]));
  const nodes = authors.map(n => byNumber.get(n));
  const rows = new Map(history.map((commit, i) => [commit.oid, i]));
  const edges = [];
  const occupied = new Map();
  for (const [from, commit] of history.entries()) {
    for (const parent of new Set(commit.parents || [])) {
      const to = rows.get(parent);
      // Git's topo-order puts parents below children. A truncated history can omit a parent.
      if (to === undefined || to <= from) continue;
      const x = nodes[from].x, endX = nodes[to].x;
      let via = null;
      if (to > from + 1) {
        // A long edge passing through another dot would imply a false parent.
        // Prefer a free endpoint column, then a narrow track beside it.
        const between = nodes.slice(from + 1, to);
        const candidates = [endX, x, endX - 10, endX + 10, x - 10, x + 10];
        via = candidates.find(t => (occupied.get(t) ?? 0) <= from && !between.some(n => n.x === t))
          ?? endX + 10;
        occupied.set(via, to);
      }
      edges.push({from, to, x, endX, via});
    }
  }
  return {columns, width, nodes, edges};
}

// Only row centers change on reflow. Preserve the topology and column positions.
export function commitPath({from, to, x, endX, via}, centers) {
  const y = centers[from], endY = centers[to];
  const start = `M${x} ${y}`;
  if (x === endX && (via === null || via === x)) return `${start} V${endY}`;
  if (via === null) {
    const mid = (y + endY) / 2;
    return `${start} C${x} ${mid} ${endX} ${mid} ${endX} ${endY}`;
  }
  const leave = (centers[from + 1] - y) / 2;
  const enter = (endY - centers[to - 1]) / 2;
  let d = start;
  if (via !== x) d += ` C${x} ${y+leave} ${via} ${y+leave} ${via} ${y+1.6*leave}`;
  if (via !== endX) {
    d += ` V${endY-1.6*enter} C${via} ${endY-enter} ${endX} ${endY-enter} ${endX} ${endY}`;
  } else d += ` V${endY}`;
  return d;
}
