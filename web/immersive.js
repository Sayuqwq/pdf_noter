/** Window-owned fullscreen, distinct from browser DOM fullscreen and Escape. */
export function createImmersive({api,button,isBlocked,beforeChange,apply,onError}) {
  // A regular tab may visit the portable service's URL. It gets page-only
  // immersion; only Chromium's launcher-created app window uses native sizing.
  // This is a UI capability check, not a replacement for server ownership checks.
  const nativeWindow=document.documentElement.dataset.readerAccess==='desktop' && (window.pdfNoterLinux || window.matchMedia('(display-mode: standalone)').matches);
  let enabled=false,supported=null,busy=false,uncertain=false;
  function display() {
    button.setAttribute('aria-pressed',String(enabled));
    button.title=enabled?'退出全屏 (F11)':'全屏阅读 (F11)';
    const label=button.querySelector('[data-fullscreen-label]');
    if(label)label.textContent=enabled?'退出全屏':'全屏阅读';
    button.disabled=busy;
  }
  async function query() {
    const result=window.pdfNoterLinux ? await window.pdfNoterLinux.fullscreen() : await api('/api/window/fullscreen');
    if(typeof result.supported!=='boolean'||typeof result.enabled!=='boolean')throw Error('全屏状态响应不完整。');
    supported=nativeWindow&&result.supported;return supported&&result.enabled;
  }
  async function initialize() {
    const actual=await query();
    if(actual){const snapshot=beforeChange();enabled=true;await apply(true,snapshot);}
    display();
  }
  async function toggle() {
    if(busy||isBlocked())return;
    busy=true;display();
    let snapshot;
    try {
      if(supported===null||uncertain){
        const actual=await query();uncertain=false;
        if(supported&&actual!==enabled){snapshot=beforeChange();enabled=actual;await apply(enabled,snapshot);snapshot=null;}
      }
      const wanted=!enabled;
      snapshot=beforeChange(supported ? wanted : undefined);
      if(supported){
        try {
          const result=window.pdfNoterLinux ? await window.pdfNoterLinux.fullscreen(wanted) :
            await api('/api/window/fullscreen',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:wanted}),timeoutMs:5000});
          if(result.supported!==true||typeof result.enabled!=='boolean')throw Error('全屏状态响应不完整。');
          enabled=result.enabled;
        } catch(error) {
          // A request can have succeeded even if its response is lost. Never
          // replay a toggle or compensate with a blind opposite write.
          try{enabled=await query();}catch{uncertain=true;}
          await apply(enabled,snapshot);snapshot=null;throw error;
        }
      } else enabled=wanted;
      await apply(enabled,snapshot);snapshot=null;
    } catch(error) {onError(error);}
    finally {
      try {if(snapshot)await apply(enabled,snapshot);}
      catch(error) {onError(error);}
      finally {busy=false;display();}
    }
  }
  button.addEventListener('click',toggle);
  window.addEventListener('keydown',event=>{
    if(event.key!=='F11')return;
    // Stop Chromium's own fullscreen accelerator; it has different state and
    // would steal Escape from editors and the relink mode.
    event.preventDefault();event.stopImmediatePropagation();
    if(!event.repeat&&!event.isComposing)toggle();
  },true);
  return {initialize,toggle,get enabled(){return enabled;},get busy(){return busy;}};
}
