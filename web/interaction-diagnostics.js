import {readerFetch} from './window-access.js';
import {createPanDiagnostics} from './pan-diagnostics.js';

export function createInteractionDiagnostics(context) {
  if(document.documentElement.dataset.readerAccess!=='desktop')return {action(){}};
  const queue=[],stream=crypto.randomUUID();
  let unconfirmed=null,sequence=0;
  let pending=false,drops=0,gesture=null,last=performance.now(),beat=last;
  let hidden=document.hidden;
  const recent=[{at:performance.now(),a:'idle'}];
  function started(a){
    if(recent.at(-1).a===a)return;
    if(recent.length===32)recent.shift();recent.push({at:performance.now(),a});
  }
  function actionAt(time){return recent.findLast(entry=>entry.at<=time)?.a||'idle';}
  function record(k,details={}) {
    if(queue.length===192){queue.shift();drops++;}
    queue.push({k,at:Date.now(),...details});
  }
  const pan=createPanDiagnostics(record,context);
  const inputPanel=el=> {
    if(el?.closest?.('#home-button,#home-tab'))return 'home';
    if(el?.closest?.('#restore-window-tabs'))return 'restore';
    if(el?.closest?.('.recent-row-open'))return 'recent';
    const id=el?.closest?.('dialog')?.id;
    return id==='version-history-dialog'?'releases':id==='ai-version-dialog'?'aiVersions':undefined;
  };
  // At most one pending frame per burst of real input. A responsive timer
  // during this wait distinguishes a missing render opportunity from blocked JS.
  let frameRequest=0,frameTicks=0,frameStart=0,signaledFrame=false,lastRecovery=-Infinity,lastStart=Infinity;
  function signalBrowser(start,end){
    if(document.hidden||!document.hasFocus()||!window.__pdfNoterNativeExitReady||window.pdfNoterLinux)return;
    const sameRecovery=end!==undefined&&Math.abs(end-lastRecovery)<=100;
    if(end!==undefined){
      // Event Timing, long frames and rAF can report the same input in any order.
      if(end<lastRecovery-100||sameRecovery&&start>=lastStart)return;
      lastRecovery=end;lastStart=start;
    }
    const marker='pdfnoter-frame-'+wall(start)+'-'+(end===undefined?0:wall(end))+'-'+wall(performance.now());
    performance.mark(marker);performance.clearMarks(marker);
    if(sameRecovery)return;
    readerFetch('/api/diagnostics/frame-stall',{method:'POST',headers:{'Content-Type':'application/json','X-Pdf-Noter':'1'},
      signal:AbortSignal.timeout(3000),body:end===undefined?'{}':'{"recovered":true}'}).catch(()=>{});
  }
  function watchFrame(e){
    if(frameRequest||hidden||!e.isTrusted)return;
    const start=performance.now(),panel=inputPanel(e.target);
    frameTicks=0;frameStart=start;signaledFrame=false;
    frameRequest=requestAnimationFrame(()=>{
      frameRequest=0;
      const ms=performance.now()-start;
      if(ms>=500&&!hidden)record('frameWait',{at:wall(start),ms,ticks:frameTicks,panel,bg:0});
      if(ms>=1500)signalBrowser(start,start+ms);
    });
  }
  function resetFrame(){
    cancelAnimationFrame(frameRequest);frameRequest=0;
  }
  // The native sampler still sees a held button when Chromium fails to
  // deliver a press, or another reader gesture takes it. Count both paths.
  let right=null;
  function reportUnrouted(now) {
    if(!right)return;
    if(right.missed>1 && right.distance>6 && now-right.start>=250)
      record('unroutedPan',{...context(),t:right.t,ms:now-right.start,moves:right.missed,
        inputTravel:right.distance,chord:+right.chord,bg:+document.hidden});
    right.start=now;right.missed=0;right.distance=0;
  }
  function rightInput(e) {
    const now=performance.now();
    if(!(e.buttons&2)||e.type==='pointercancel'){
      if(right?.id===e.pointerId){reportUnrouted(now);right=null;}
      return;
    }
    if(!right){
      if(!e.target.closest?.('#canvas-viewport,#selection-popover,#annotation-popover,.highlight-picker,.card-meta-float,#minimap-panel'))return;
      right={id:e.pointerId,start:now,t:target(e.target),x:e.clientX,y:e.clientY,missed:0,distance:0,chord:false};
    }
    if(right.id!==e.pointerId)return;
    right.chord ||= !!(e.buttons&1);
    if(e.type==='pointermove'&&!pan.tracking){
      right.missed++;right.distance+=Math.hypot(e.clientX-right.x,e.clientY-right.y);
    }
    right.x=e.clientX;right.y=e.clientY;
  }
  const wall=time=>Math.round(performance.timeOrigin+time);
  function action(a,t,ms=0,details) {started(a);record('action',{a,t,ms:Math.round(ms),...context(),...details});}
  async function flush(){
    if(pending||!unconfirmed&&!queue.length&&!drops)return;
    if(!unconfirmed){
      if(drops){const n=drops;drops=0;record('drops',{n});}
      unconfirmed={stream,seq:++sequence,events:queue.splice(0,64)};
    }
    pending=true;
    try{
      const response=await readerFetch('/api/diagnostics/events',{method:'POST',headers:{'Content-Type':'application/json','X-Pdf-Noter':'1'},
        signal:AbortSignal.timeout(3000),keepalive:true,body:JSON.stringify(unconfirmed)});
      if(response.ok)unconfirmed=null;
      else if(response.status===400 || response.status===413){drops+=unconfirmed.events.length;unconfirmed=null;}
    }catch{/* Keep this bounded batch for the next flush after a disconnect. */}
    finally{pending=false;}
  }
  function target(el){
    if(!el?.closest)return 'pdf';
    if(el.closest('#annotation-composer'))return 'editor';
    if(el.closest('.position-link'))return 'link';
    if(el.closest('.image-object'))return 'image';
    if(el.closest('.note-card'))return 'card';
    if(el.closest('.region-control-box'))return 'region';
    if(el.closest('.pdf-mark'))return 'source';
    if(el.closest('.pdf-tab,#home-tab,.recent-row-open'))return 'tab';
    return el.closest('#canvas-viewport')?'pdf':'toolbar';
  }
  window.addEventListener('pointerdown',e=>{
    watchFrame(e);
    rightInput(e);
    const t=target(e.target),a=e.button===3||e.button===4?'navigate':e.button===2?'pan':e.target.closest?.('[data-direction],.region-handle,[data-corner]')?'resize':t==='tab'?'tab':t==='toolbar'?'tool':t==='editor'?'edit':'select';
    started(a);gesture={a,t,x:e.clientX,y:e.clientY,at:performance.now(),id:e.pointerId,panel:inputPanel(e.target)};
  },true);
  window.addEventListener('pointermove',e=>{
    if(right || (e.buttons&2))rightInput(e);
    if(gesture?.a==='select'&&e.pointerId===gesture.id&&Math.hypot(e.clientX-gesture.x,e.clientY-gesture.y)>3){gesture.a='drag';started('drag');}
  },{capture:true,passive:true});
  function end(e){
    if(right)rightInput(e);
    if(!gesture||e.pointerId!==gesture.id)return;
    const g=gesture;gesture=null;
    const moved=Math.hypot(e.clientX-g.x,e.clientY-g.y)>3;
    action(g.a==='select'&&moved?'drag':g.a,g.t,performance.now()-g.at,{panel:g.panel});
  }
  window.addEventListener('pointerup',e=>{watchFrame(e);end(e);},true);window.addEventListener('pointercancel',end,true);
  let wheelStart=0,wheelTimer=0,wheelAction,wheelPanel;
  window.addEventListener('wheel',e=>{
    watchFrame(e);wheelPanel=inputPanel(e.target);
    if(!wheelTimer)wheelStart=performance.now();
    wheelAction=e.ctrlKey?'zoom':'scroll';started(wheelAction);
    clearTimeout(wheelTimer);wheelTimer=setTimeout(()=>{wheelTimer=0;action(wheelAction,wheelPanel?'toolbar':'pdf',performance.now()-wheelStart,{panel:wheelPanel});},180);
  },{capture:true,passive:true});
  window.addEventListener('keydown',e=>{
    if(e.repeat)return;
    watchFrame(e);
    const cmd=e.ctrlKey||e.metaKey,key=e.key.toLowerCase();
    const a=cmd?({s:'save',z:e.shiftKey?'redo':'undo',y:'redo',g:'navigate'})[key]:key==='delete'?'delete':null;
    if(a)action(a,target(e.target));
  },true);
  if(window.PerformanceObserver?.supportedEntryTypes?.includes('longtask')){
    new PerformanceObserver(entries=>{for(const entry of entries.getEntries())if(entry.duration>250)
      record('longtask',{at:wall(entry.startTime),a:actionAt(entry.startTime),ms:entry.duration,bg:+hidden});}).observe({type:'longtask'});
  }
  if(window.PerformanceObserver?.supportedEntryTypes?.includes('long-animation-frame')){
    new PerformanceObserver(list=>{
      for(const entry of list.getEntries()){
        const paint=entry.paintTime,present=entry.presentationTime;
        const paintToPresent=paint>0&&present>=paint?present-paint:undefined;
        if(entry.duration<250&&!(paintToPresent>=250))continue;
        const end=present>0?present:entry.startTime+entry.duration;
        if(entry.firstUIEventTimestamp>0&&end-entry.firstUIEventTimestamp>=1500)signalBrowser(entry.firstUIEventTimestamp,end);
        const top=entry.scripts.reduce((a,b)=>!a||b.duration>a.duration?b:a,null);
        const file=top?.sourceURL?.startsWith(location.origin+'/')?top.sourceURL.slice(location.origin.length+1):'';
        record('slowFrame',{at:wall(entry.startTime),ms:entry.duration,a:actionAt(entry.startTime),bg:+hidden,
          blocking:entry.blockingDuration,layout:entry.styleAndLayoutStart?entry.startTime+entry.duration-entry.styleAndLayoutStart:0,
          ...(entry.renderStart?{beforeRender:entry.renderStart-entry.startTime}:{}),
          renderToPaint:entry.renderStart>0&&paint>=entry.renderStart?paint-entry.renderStart:undefined,
          paintToPresent,
          ...(entry.firstUIEventTimestamp?{hasInput:1}: {hasInput:0}),
          script:top?.duration||0,forcedLayout:top?.forcedStyleAndLayoutDuration||0,
          ...(file.match(/^[a-z][a-z0-9-]{0,48}\.js$/)?{module:file}:{}),
          ...(file && /^[A-Za-z_$][\w.$]{0,47}$/.test(top?.sourceFunctionName||'')?{fn:top.sourceFunctionName}:{})});
      }
    }).observe({type:'long-animation-frame'});
  }
  if(window.PerformanceObserver?.supportedEntryTypes?.includes('event')){
    const types=new Set(['pointerdown','pointerup','click','keydown','wheel']);
    new PerformanceObserver(list=>{
      for(const e of list.getEntries()){
        if(!types.has(e.name)||e.duration<250)continue;
        if(e.duration>=1500)signalBrowser(e.startTime,e.startTime+e.duration);
        record('slowInput',{at:wall(e.startTime),op:e.name,ms:e.duration,bg:+hidden,
          panel:inputPanel(e.target),
          handlerToPaint:e.paintTime>=e.processingEnd&&e.paintTime>0?e.paintTime-e.processingEnd:undefined,
          paintToPresent:e.paintTime>0&&e.presentationTime>=e.paintTime?e.presentationTime-e.paintTime:undefined,
          wait:e.processingStart-e.startTime,handler:e.processingEnd-e.processingStart,
          afterHandler:Math.max(0,e.startTime+e.duration-e.processingEnd)});
      }
    }).observe({type:'event',durationThreshold:248});
  }
  if(window.PerformanceObserver?.supportedEntryTypes?.includes('resource')){
    new PerformanceObserver(list=>{
      for(const e of list.getEntries()){
        if(e.duration<500 || !e.name.startsWith(location.origin+'/api/documents/'))continue;
        const route=new URL(e.name).pathname;
        const match=/^\/api\/documents\/([\da-f]{64})\/(?:translations\/[\da-f]+\/)?(?:page\/\d+\/)?(text|tile|layout|view|draft|annotations)$/.exec(route);
        if(match)record('resource',{at:wall(e.startTime),ms:e.duration,d:match[1].slice(0,12),op:match[2],
          wait:e.responseStart?e.responseStart-e.startTime:0,bg:+hidden});
      }
    }).observe({type:'resource'});
  }
  setInterval(()=>{
    if(frameRequest)frameTicks++;
    const now=performance.now(),due=last+500,extra=now-due;last=now;
    if(frameRequest&&frameTicks>=3&&now-frameStart>=1500&&!signaledFrame){
      signaledFrame=true;
      signalBrowser(frameStart);
    }
    if(!hidden && extra>250)record(extra>60000?'resume':'gap',{at:wall(due),a:actionAt(due),ms:extra,bg:0});
    pan.sample(now);
    if(right && now-right.start>=1000)reportUnrouted(now);
    if(now-beat>=(hidden?30000:5000)){beat=now;record('beat',{bg:+hidden});}
  },500);
  setInterval(flush,4000);
  document.addEventListener('visibilitychange',()=>{
    hidden=document.hidden;last=performance.now();record(hidden?'visibility':'resume',{bg:+hidden});
    if(hidden){resetFrame();reportUnrouted(last);right=null;flush();}
  });
  window.addEventListener('blur',()=>{resetFrame();reportUnrouted(performance.now());right=null;});
  window.addEventListener('pagehide',flush);
  record('beat',{bg:+hidden});return {action,pan};
}
