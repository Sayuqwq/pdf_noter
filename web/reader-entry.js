import {setWindowAccess} from './window-access.js';

const root = document.documentElement;
const notice = document.getElementById('browser-access-notice');
let opening = null;

function protectVisibleAutomation() {
  // CDP and physical input both arrive as trusted events in a visible browser.
  // Visible scripts use DOM events or the API. Only authenticated headless
  // sessions have no physical input surface and can use native input dispatch.
  if (navigator.webdriver && /HeadlessChrome\//.test(navigator.userAgent)) return;
  const block = event => {
    if (event.isTrusted) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  for (const type of ('pointerdown pointerup pointermove mousedown mouseup mousemove click auxclick dblclick '+
    'contextmenu wheel touchstart touchmove touchend keydown keypress keyup beforeinput compositionstart '+
    'input change compositionupdate compositionend paste cut copy dragstart dragenter dragover drop selectstart submit').split(' ')) {
    window.addEventListener(type, block, {capture:true, passive:false});
  }
  root.dataset.automationInput = 'script';
}

async function enter(token, required) {
  const headers = token ? {'X-Pdf-Noter-Access':token} : {};
  const response = await fetch('/api/window/access', {headers, cache:'no-store'});
  if (!response.ok) throw Error('无法核对本地服务的窗口身份。');
  const {role} = await response.json();
  if (required && role !== required) throw Error('自动化凭据无效，请读取当前服务的运行信息。');
  if (role === 'external') {
    if (!opening) {
      root.dataset.readerAccess='external';
      // The access notice is visible before the main reader can run.
      fetch('/api/preferences',{cache:'no-store'}).then(r=>r.ok?r.json():{}).then(async p=>{
        if(!opening && p.uiLanguage && p.uiLanguage!=='zh-CN'){
          const {switchLanguage}=await import('./ui-language.js');
          if(!opening)await switchLanguage(p.uiLanguage);
        }
      }).catch(()=>{});
    }
    return;
  }
  if (role !== 'desktop' && role !== 'automation') throw Error('本地服务未能识别此窗口。');
  if (!opening) {
    if (role === 'automation') protectVisibleAutomation();
    setWindowAccess(token);
    document.body.inert=true;
    root.dataset.readerAccess=role;
    opening=import('./app.js').finally(()=>{ document.body.inert=false; });
  }
  await opening;
}

// Native credentials are injected only into the launcher's own top-level target.
// An external program can authenticate its own page, without joining the desktop
// MCP receive channel or acquiring the native window's close / picker privileges.
Object.defineProperty(window,'pdfNoterAutomation',{value:Object.freeze({
  connect: token => enter(token,'automation'),
})});
enter(window.__pdfNoterWindowAccess || window.__pdfNoterAutomationAccess || '').catch(error=>{
  root.dataset.readerAccess='external';
  notice.querySelector('p').textContent=error.message;
});
