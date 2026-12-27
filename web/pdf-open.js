import {uiText} from './ui-language.js';

const stages = {
  waiting:'等待加载', starting:'启动加载进程', reading:'读取 PDF', hash:'校验文件',
  parse:'解析 PDF', pages:'读取页面', notes:'读取批注', outline:'读取目录',
  drafts:'检查草稿', transfer:'接收文档', preparing:'准备标签页'
};

// Keep connections free for the active document, the two native bridges and
// cancellation. Queued opens have a card, but no HTTP request or child process.
export function createPdfOpens(api) {
  const stack = document.createElement('section');
  stack.id = 'pdf-open-progress';
  document.body.append(stack);
  const jobs = new Map();
  let running = 0, anonymous = true, serial = 0;

  function draw(job, status = job.status) {
    job.status = status;
    job.label.textContent = anonymous || !job.name ? 'PDF ' + job.number : job.name;
    job.cancel.textContent = uiText('取消');
    const {stage, current, total} = status;
    let text = uiText(stages[stage] || stages.reading);
    job.bar.hidden=!(total>0);
    if (total > 0) {
      job.bar.max = total;
      job.bar.value = current;
      text += stage === 'pages' ? ' · ' + current + ' / ' + total :
        ' · ' + (current / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MiB';
      text += ' · ' + Math.floor(100 * current / total) + '%';
    } else job.bar.value=0;
    job.detail.textContent = text;
    job.bar.setAttribute('aria-label', text);
  }

  const refresh = () => { for (const job of jobs.values()) draw(job); };
  document.addEventListener('pdf-noter-language', refresh);
  const post = (url, body, options) => api(url, {method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify(body), ...options});
  async function read(job, fields) {
    const {signal} = job.controller;
    signal.throwIfAborted();
    const loadId = crypto.randomUUID().replaceAll('-', '');
    const url = '/api/open/' + loadId;
    const stop = () => { void post(url + '/cancel', {}, {timeoutMs:3000}).catch(()=>{}); };
    signal.addEventListener('abort', stop, {once:true});
    draw(job, {stage:'starting'});
    let done = false, timer;
    async function poll() {
      try {
        const status = await api(url, {signal, timeoutMs:2000, retries:0});
        if (!done && !signal.aborted && status.stage !== 'waiting') draw(job, status);
      } catch { /* Only the open request determines success. */ }
      if (!done && !signal.aborted) timer = setTimeout(poll, 220);
    }
    timer = setTimeout(poll, 180);
    try {
      return await post('/api/open', {...fields, loadId}, {signal, timeoutMs:3600000});
    } finally {
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      draw(job, {stage:'preparing'});
    }
  }

  function pump() {
    for (const job of jobs.values()) {
      if (running >= 2) break;
      if (job.started) continue;
      job.started = true;
      running++;
      execute(job);
    }
  }
  async function execute(job) {
    const {signal} = job.controller;
    try {
      const result = await job.work(signal, fields => read(job, fields));
      job.resolve(signal.aborted ? null : result);
    } catch (error) {
      if (signal.aborted) job.resolve(null);
      else job.reject(error);
    } finally {
      running--;
      if (jobs.get(job.key) === job) jobs.delete(job.key);
      job.row.remove();
      pump();
    }
  }

  function add(key, name, work) {
    if (jobs.has(key)) return jobs.get(key).promise;
    const row = document.createElement('div');
    row.className = 'pdf-open-card';
    row.innerHTML = '<strong dir="auto"></strong><span role="status"></span><progress></progress><button type="button" class="quiet-button"></button>';
    const [label, detail, bar, cancel] = row.children;
    const job = {key, name, work, row, label, detail, bar, cancel, number:++serial,
      controller:new AbortController(), status:{stage:'waiting'}};
    job.promise = new Promise((resolve, reject) => Object.assign(job, {resolve, reject}));
    cancel.addEventListener('click', () => stop(job));
    draw(job);
    jobs.set(key, job);
    stack.append(row);
    pump();
    return job.promise;
  }
  function stop(job) {
    jobs.delete(job.key);
    job.row.remove();
    job.controller.abort();
    job.resolve(null);
  }
  return {add, cancelAll(){ for (const job of jobs.values()) stop(job); },
    setAnonymousMode(value){ anonymous = value; refresh(); }};
}
